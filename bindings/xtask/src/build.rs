use crate::{codec, generate, inputs, support::*, tools};
use serde_json::{json, Value};
use std::{env, fs, path::Path};
use tempfile::TempDir;

fn occupied(output: &Path, reason: &dyn std::fmt::Display) -> String {
    format!(
        "output {} {reason}; another build may own it: wait for that build, or remove the directory or choose a new --output",
        output.display()
    )
}

fn validate_paths(output: &Path, cache: &Path) -> Result<()> {
    if output.try_exists()? || output.is_symlink() {
        return Err(occupied(output, &"already exists").into());
    }
    if output.starts_with(cache) || cache.starts_with(output) {
        return Err("output and cache must be separate directories".into());
    }
    Ok(())
}

/// A private directory beside `output` (same filesystem) that the build fills; dropping it
/// removes a failed build, so `output` never holds a partial one.
fn stage(output: &Path) -> Result<TempDir> {
    let parent = output.parent().ok_or("output has no parent")?;
    fs::create_dir_all(parent)?;
    let name = output
        .file_name()
        .ok_or("output has no name")?
        .to_string_lossy();
    let staging = tempfile::Builder::new()
        .prefix(&format!(".{name}.partial-"))
        .tempdir_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o755))?;
    }
    Ok(staging)
}

/// Moves a finished build into place with one rename. A concurrent build that finished
/// first keeps its output; this one fails naming the path.
fn publish(staging: TempDir, output: &Path) -> Result<()> {
    if output.try_exists()? || output.is_symlink() {
        return Err(occupied(output, &"appeared during this build").into());
    }
    fs::rename(staging.path(), output)
        .map_err(|error| occupied(output, &format_args!("could not be replaced ({error})")))?;
    Ok(()) // Dropping `staging` finds nothing left to remove.
}

pub fn build(root: &Path, output: &Path, cache: &Path) -> Result<()> {
    let output = absolute(output)?;
    let cache = absolute(cache)?;
    validate_paths(&output, &cache)?;
    tools::archives(env::consts::OS, env::consts::ARCH)?;
    let mut run = Runner::new();
    let Source { revision, commit } = source(root)?;
    let toolchain: toml::Value = fs::read_to_string(root.join("rust-toolchain.toml"))?.parse()?;
    let channel = toolchain["toolchain"]["channel"]
        .as_str()
        .ok_or("missing Rust toolchain channel")?;
    let cargo = cache.join("cargo");
    run.set("CARGO_HOME", &cargo);
    run.set("CARGO_TARGET_DIR", cache.join("target/wallet"));
    run.set("CARGO_BUILD_JOBS", "2");
    run.set("RUSTUP_TOOLCHAIN", channel);
    run.run(
        root,
        "rustup",
        &[
            "toolchain",
            "install",
            channel,
            "--profile",
            "minimal",
            "--target",
            "wasm32-unknown-unknown",
            "--no-self-update",
        ],
    )?;
    if run
        .capture(root, "node", &["-p", "process.versions.node.split('.')[0]"])?
        .trim()
        .parse::<u32>()?
        < 22
    {
        return Err("Node 22 or newer is required".into());
    }
    // Fail before downloads if the host compilation tools are missing.
    for tool in ["cc", "ar", "curl"] {
        let found = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .any(|path| path.join(tool).is_file());
        if !found {
            return Err(format!("missing prerequisite: {tool}; see BUILDING.md").into());
        }
    }
    // The checkout, crate sources, toolchain and cache by fixed names (#390).
    let maps = path_maps(&run, root, &cargo, &[(cache.as_path(), "/cache")])?;
    let (sdk, bindgen) = tools::install(&run, root, &cache)?;
    run.run(root, "cargo", &["fetch", "--locked"])?;
    let final_output = output;
    let staging = stage(&final_output)?;
    let output = staging.path();
    let metadata: Value = serde_json::from_str(&run.capture(
        root,
        "cargo",
        &[
            "metadata",
            "--locked",
            "--offline",
            "--features",
            "zcashjs-bindings-wasm/wallet-storage",
            "--format-version",
            "1",
        ],
    )?)?;
    // The receipt covers the WASM build: every locked package outside its closure
    // (the native front-end's, the voting engine's, and optional dependencies no
    // build enables) belongs elsewhere and is excluded here.
    let tree = |args: &[&str]| -> Result<std::collections::BTreeSet<String>> {
        let mut all = vec![
            "tree",
            "--locked",
            "--offline",
            "-e",
            "normal,build,dev",
            "--target",
            "all",
            "--prefix",
            "none",
            "-f",
            "{p}",
        ];
        all.extend_from_slice(args);
        Ok(run
            .capture(root, "cargo", &all)?
            .lines()
            .filter_map(|line| {
                let line = line.split(" (").next()?.trim();
                let (name, version) = line.split_once(" v")?;
                Some(format!("{name}@{version}"))
            })
            .collect())
    };
    let wasm_closure = tree(&[
        "-p",
        "zcashjs-bindings-wasm",
        "-p",
        "zcashjs-bindings-core",
        "--features",
        "zcashjs-bindings-wasm/wallet-storage",
    ])?;
    let locked: std::collections::BTreeSet<String> = metadata["packages"]
        .as_array()
        .ok_or("missing packages")?
        .iter()
        .filter_map(|p| {
            Some(format!(
                "{}@{}",
                p["name"].as_str()?,
                p["version"].as_str()?
            ))
        })
        .collect();
    let native_only: std::collections::BTreeSet<String> =
        locked.difference(&wasm_closure).cloned().collect();
    let packages = inputs::verify(root, &cargo, &metadata, &native_only)?;
    configure_wallet(&mut run, &maps, &sdk, &metadata)?;
    run.run(
        root,
        "cargo",
        &[
            "test",
            "--locked",
            "--offline",
            "-p",
            "zcashjs-bindings-core",
            "--lib",
        ],
    )?;
    for name in ["primitive", "bundle"] {
        let mut args = vec![
            "build",
            "--locked",
            "--offline",
            "--release",
            "--target",
            "wasm32-unknown-unknown",
            "-p",
            "zcashjs-bindings-wasm",
            "--lib",
        ];
        if name == "bundle" {
            args.extend(["--features", "wallet-storage"]);
        }
        run.run(root, "cargo", &args)?;
        let destination = output.join(name);
        run.run(
            root,
            text(&bindgen),
            &[
                "--target",
                "web",
                "--keep-lld-exports",
                "--out-dir",
                text(&destination),
                "--out-name",
                "bindings",
                text(&cache.join(
                    "target/wallet/wasm32-unknown-unknown/release/zcashjs_bindings_wasm.wasm",
                )),
            ],
        )?;
        let mut modules = vec!["bytes.mjs", "network.mjs", "transaction.mjs"];
        if name == "bundle" {
            modules.extend(["wallet.mjs", "views.mjs"]);
        }
        for module in modules {
            fs::copy(root.join(module), destination.join(module))?;
        }
    }
    copy_tree(
        &root.join("wallet-host"),
        &output.join("bundle/wallet-host"),
    )?;
    run.run(
        root,
        "node",
        &["tests/node.mjs", text(&output.join("primitive"))],
    )?;
    run.run(
        root,
        "node",
        &["tests/transaction.mjs", text(&output.join("primitive"))],
    )?;
    let inspection: Value = serde_json::from_str(&run.capture(
        root,
        "node",
        &["tests/wallet-inspect.mjs", text(&output.join("bundle"))],
    )?)?;
    if inspection["pass"] != true {
        return Err("native wallet inspection failed".into());
    }
    generate::generate(root, true)?;
    let mut codecs = json!({});
    for name in ["lightwire", "transparent-address"] {
        let source = root.join(name);
        run.set("CARGO_TARGET_DIR", cache.join("target").join(name));
        run.run(&source, "cargo", &["fetch", "--locked"])?;
        codec::build(
            &run,
            &source,
            &output.join(name),
            &cargo,
            &cache.join("target").join(name),
            &bindgen,
        )?;
        codecs[name] = sha(&output.join(name).join("receipt.json"))?.into();
    }
    // Nothing the SDK ships names the builder's directories (#390); the build logs,
    // which stay in the cache, may.
    for name in inventory(output)?
        .keys()
        .filter(|name| !name.ends_with(".log"))
    {
        check_no_build_paths(&output.join(name), name, &maps)?;
    }
    if source(root)
        .map(|after| after.revision != revision)
        .unwrap_or(true)
    {
        return Err("tracked sources changed during the build".into());
    }
    let (system, machine) = match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => ("Darwin", "arm64"),
        ("macos", arch) => ("Darwin", arch),
        (_, arch) => ("Linux", arch),
    };
    write_json(
        &output.join("build.json"),
        &json!({
            "format": "zcash-js-native-build/1",
            "complete": true,
            "revision": revision,
            "commit": commit,
            "host": {"system": system, "machine": machine},
            "tree": revision,
            "lockSha256": sha(&root.join("Cargo.lock"))?,
            "nativePolicy": {}, // No upstream crate is patched (#46); kept for receipt readers.
            "packages": packages,
            "rustc": run.capture(root, "rustc", &["-Vv"])?,
            "producerSha256": digest(&serde_json::to_vec(&inventory(&root.join("xtask/src"))?)?),
            "bindgenSha256": sha(&bindgen)?,
            "sdkClangSha256": sha(&sdk.join("bin/clang"))?,
            "inspection": inspection,
            "artifacts": inventory(&output.join("bundle"))?,
            "primitiveArtifacts": inventory(&output.join("primitive"))?,
            "codecs": codecs
        }),
    )?;
    publish(staging, &final_output)?;
    println!("Native SDK build complete: {}", final_output.display());
    Ok(())
}

fn configure_wallet(
    run: &mut Runner,
    maps: &[PathMap],
    sdk: &Path,
    metadata: &Value,
) -> Result<()> {
    let sqlite = metadata["packages"]
        .as_array()
        .ok_or("missing packages")?
        .iter()
        .find(|p| p["name"] == "libsqlite3-sys")
        .ok_or("missing sqlite")?;
    let sqlite = Path::new(
        sqlite["manifest_path"]
            .as_str()
            .ok_or("missing sqlite manifest")?,
    )
    .parent()
    .unwrap()
    .join("sqlite3");
    run.set("WALLET_SDK", sdk);
    run.set("WALLET_SQLITE", sqlite);
    run.set("CC_wasm32_unknown_unknown", sdk.join("bin/clang"));
    run.set("AR_wasm32_unknown_unknown", sdk.join("bin/llvm-ar"));
    run.set(
        "CFLAGS_wasm32_unknown_unknown",
        format!(
            concat!(
                "--target=wasm32-wasi --sysroot={}/share/wasi-sysroot ",
                "-DSQLITE_OS_OTHER=1 -USQLITE_THREADSAFE -DSQLITE_THREADSAFE=0 ",
                "-DSQLITE_TEMP_STORE=3 -DSQLITE_OMIT_LOAD_EXTENSION=1 {}"
            ),
            sdk.display(),
            c_path_maps(maps)
        ),
    );
    run.set(
        "LIBSQLITE3_FLAGS",
        "-DSQLITE_ENABLE_MEMSYS5 -DSQLITE_ZERO_MALLOC -DLONGDOUBLE_TYPE=double -DSQLITE_OMIT_WAL",
    );
    run.set(
        "CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS",
        format!(
            "{} -C link-arg=--max-memory=268435456",
            rust_path_maps(maps)
        ),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_existing_or_overlapping_output_without_mutating_it() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let cache = temp.path().join("cache");
        let output = temp.path().join("output");
        fs::create_dir(&output)?;
        fs::write(output.join("keep"), "keep")?;
        assert!(validate_paths(&output, &cache).is_err());
        assert_eq!(fs::read_to_string(output.join("keep"))?, "keep");
        assert!(validate_paths(&cache.join("inside"), &cache).is_err());
        assert!(validate_paths(&cache, &cache.join("inside")).is_err());
        assert!(validate_paths(&temp.path().join("fresh"), &cache).is_ok());
        let error = validate_paths(&output, &cache).unwrap_err().to_string();
        assert!(error.contains(&output.display().to_string()) && error.contains("another build"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path(), temp.path().join("alias"))?;
            // The temp dir may itself sit behind a symlink (macOS: /var -> /private/var, #364).
            assert_eq!(
                absolute(&temp.path().join("alias/cache"))?,
                temp.path().canonicalize()?.join("cache")
            );
        }
        Ok(())
    }

    #[test]
    fn publishes_a_finished_build_once_and_removes_a_losing_one() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let output = temp.path().join("rev/sdk");
        let first = stage(&output)?;
        let second = stage(&output)?;
        assert_eq!(first.path().parent(), output.parent());
        assert!(!output.exists());
        fs::write(first.path().join("build.json"), "first")?;
        fs::write(second.path().join("build.json"), "second")?;
        let losing = second.path().to_owned();
        publish(first, &output)?;
        assert_eq!(fs::read_to_string(output.join("build.json"))?, "first");
        let error = publish(second, &output).unwrap_err().to_string();
        assert!(error.contains(&output.display().to_string()) && error.contains("another build"));
        assert_eq!(fs::read_to_string(output.join("build.json"))?, "first");
        assert!(!losing.exists());
        assert_eq!(fs::read_dir(output.parent().unwrap())?.count(), 1);
        Ok(())
    }

    #[test]
    fn a_failed_build_leaves_no_output() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let output = temp.path().join("sdk");
        let staging = stage(&output)?;
        fs::write(staging.path().join("partial"), "")?;
        drop(staging);
        assert_eq!(fs::read_dir(temp.path())?.count(), 0);
        Ok(())
    }
}
