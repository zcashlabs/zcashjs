//! `cargo xtask build-mobile`: zcashjs-bindings-native for React Native.
//!
//! - android: arm64-v8a and x86_64 shared libraries (jniLibs layout), via the NDK in
//!   ANDROID_NDK_HOME (API level 24).
//! - ios (macOS only): static libraries for device and simulator, packaged as
//!   ZakuraNative.xcframework with the C header.
//! - host: the host shared library and test bridge (pipeline check, parity tests).
//!
//! Every library is stamped with the source revision and the dependency-graph digest
//! (reported by `identity()`), and `native-build.json` records artifact hashes,
//! toolchains and targets.
use crate::support::*;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const ANDROID_API: u32 = 24;
const ANDROID: &[(&str, &str, &str)] = &[
    (
        "aarch64-linux-android",
        "arm64-v8a",
        "aarch64-linux-android",
    ),
    ("x86_64-linux-android", "x86_64", "x86_64-linux-android"),
];
const IOS_DEVICE: &str = "aarch64-apple-ios";
const IOS_SIMULATOR: &[&str] = &["aarch64-apple-ios-sim", "x86_64-apple-ios"];

/// Which engine to build: the wallet, or the wallet with shielded voting
/// (`crates/voting`). The voting build is a drop-in replacement library with
/// the same name and the voting calls added.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Variant {
    Wallet,
    Voting,
}

impl std::str::FromStr for Variant {
    type Err = String;
    fn from_str(value: &str) -> std::result::Result<Self, String> {
        match value {
            "wallet" => Ok(Self::Wallet),
            "voting" => Ok(Self::Voting),
            _ => Err(format!("unknown build-mobile variant: {value}")),
        }
    }
}

impl Variant {
    fn name(self) -> &'static str {
        match self {
            Self::Wallet => "wallet",
            Self::Voting => "voting",
        }
    }
    fn features(self) -> &'static [&'static str] {
        match self {
            Self::Wallet => &[],
            Self::Voting => &["--features", "voting"],
        }
    }
    /// Separate target directories keep one variant from reusing the other's build.
    fn target_dir(self) -> &'static str {
        match self {
            Self::Wallet => "target/native",
            Self::Voting => "target/native-voting",
        }
    }
}

pub fn build(
    root: &Path,
    output: &Path,
    cache: &Path,
    targets: &[String],
    variant: Variant,
) -> Result<()> {
    let final_output = absolute(output)?;
    let cache = absolute(cache)?;
    if final_output.try_exists()? || final_output.is_symlink() {
        return Err(format!(
            "output already exists: {}; choose a new --output directory",
            final_output.display()
        )
        .into());
    }
    let ndk = prerequisites(targets)?;
    let Source { revision, commit } = source(root)?;
    let toolchain: toml::Value = fs::read_to_string(root.join("rust-toolchain.toml"))?.parse()?;
    let channel = toolchain["toolchain"]["channel"]
        .as_str()
        .ok_or("missing Rust toolchain channel")?;
    let mut run = Runner::new();
    run.set("RUSTUP_TOOLCHAIN", channel);
    run.set("CARGO_TARGET_DIR", cache.join(variant.target_dir()));
    run.set("ZAKURA_NATIVE_REVISION", &revision);
    // The graph digest covers exactly what the native library links.
    let mut tree = vec![
        "tree",
        "--locked",
        "-p",
        "zcashjs-bindings-native",
        "-e",
        "normal,build",
        "--target",
        "all",
        "--prefix",
        "none",
        "-f",
        "{p}",
    ];
    tree.extend_from_slice(variant.features());
    let graph = run.capture(root, "cargo", &tree)?;
    let mut lines: Vec<&str> = graph.lines().map(|l| l.trim_end_matches(" (*)")).collect();
    lines.sort_unstable();
    lines.dedup();
    let graph_sha = digest(lines.join("\n").as_bytes());
    run.set("ZAKURA_NATIVE_GRAPH_SHA256", &graph_sha);
    // Build next to the output and rename it into place only on success, so a failed
    // run leaves nothing behind to block the retry (#163).
    let parent = final_output
        .parent()
        .ok_or("output has no parent directory")?;
    fs::create_dir_all(parent)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".build-mobile-");
    #[cfg(unix)] // The umask's usual directory mode, not tempfile's private 0700.
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o777));
    let temp = builder.tempdir_in(parent)?;
    let output = temp.path();
    let mut artifacts = json!({});
    fn record(artifacts: &mut Value, name: String, path: &Path) -> Result<()> {
        artifacts[name] = sha(path)?.into();
        Ok(())
    }
    // The mobile libraries are built with `cargo rustc --crate-type`, one crate type at a
    // time: the crate also declares `rlib` (for its tests and the bridge binary), and Cargo
    // silently skips the profile's LTO for a library with `rlib` among its crate types, which
    // also leaves LLVM bitcode in every object of the static library (#290). The host
    // build, for tests only, keeps `cargo build` of the library and the bridge binary.
    let cargo = |run: &Runner, target: Option<&str>, crate_type: Option<&str>| -> Result<()> {
        let mut args = vec![
            if crate_type.is_some() {
                "rustc"
            } else {
                "build"
            },
            "--locked",
            "--profile",
            "mobile",
            "-p",
            "zcashjs-bindings-native",
        ];
        args.extend_from_slice(variant.features());
        match crate_type {
            Some(crate_type) => args.extend(["--lib", "--crate-type", crate_type]),
            None => args.extend(["--lib", "--bin", "zcashjs-native-bridge"]),
        }
        if let Some(target) = target {
            args.extend(["--target", target]);
        }
        run.run(root, "cargo", &args)
    };
    let built = |target: Option<&str>, file: &str| {
        let mut path = cache.join(variant.target_dir());
        if let Some(target) = target {
            path = path.join(target);
        }
        path.join("mobile").join(file)
    };
    for target in targets {
        match target.as_str() {
            "host" => {
                cargo(&run, None, None)?;
                let dir = output.join("host");
                fs::create_dir_all(&dir)?;
                let library = format!(
                    "{}zcashjs_bindings_native{}",
                    env::consts::DLL_PREFIX,
                    env::consts::DLL_SUFFIX
                );
                for file in [library.as_str(), "zcashjs-native-bridge"] {
                    fs::copy(built(None, file), dir.join(file))?;
                    record(&mut artifacts, format!("host/{file}"), &dir.join(file))?;
                }
            }
            "android" => {
                let bin = ndk.as_deref().expect("checked by prerequisites()");
                for (triple, abi, clang) in ANDROID {
                    run.run(
                        root,
                        "rustup",
                        &["target", "add", triple, "--toolchain", channel],
                    )?;
                    let mut android = Runner::new();
                    android.set("RUSTUP_TOOLCHAIN", channel);
                    // The variant's own target directory, as built() reads it (#106).
                    android.set("CARGO_TARGET_DIR", cache.join(variant.target_dir()));
                    android.set("ZAKURA_NATIVE_REVISION", &revision);
                    android.set("ZAKURA_NATIVE_GRAPH_SHA256", &graph_sha);
                    let cc = bin.join(format!("{clang}{ANDROID_API}-clang"));
                    let env_triple = triple.replace('-', "_");
                    android.set(&format!("CC_{env_triple}"), &cc);
                    android.set(&format!("AR_{env_triple}"), bin.join("llvm-ar"));
                    android.set(
                        &format!("CARGO_TARGET_{}_LINKER", env_triple.to_uppercase()),
                        &cc,
                    );
                    // 16 KB page alignment is required for new Android apps (API 35+ devices).
                    android.set(
                        &format!("CARGO_TARGET_{}_RUSTFLAGS", env_triple.to_uppercase()),
                        "-C link-arg=-Wl,-z,max-page-size=16384",
                    );
                    cargo(&android, Some(triple), Some("cdylib"))?;
                    let dir = output.join("android/jniLibs").join(abi);
                    fs::create_dir_all(&dir)?;
                    fs::copy(
                        built(Some(triple), "libzcashjs_bindings_native.so"),
                        dir.join("libzcashjs_bindings_native.so"),
                    )?;
                    record(
                        &mut artifacts,
                        format!("android/jniLibs/{abi}/libzcashjs_bindings_native.so"),
                        &dir.join("libzcashjs_bindings_native.so"),
                    )?;
                }
            }
            "ios" => {
                let mut libraries = Vec::new();
                for triple in std::iter::once(IOS_DEVICE).chain(IOS_SIMULATOR.iter().copied()) {
                    run.run(
                        root,
                        "rustup",
                        &["target", "add", triple, "--toolchain", channel],
                    )?;
                    cargo(&run, Some(triple), Some("staticlib"))?;
                }
                // Each target's library as one object that exports only the C ABI (#282).
                let staging = output.join("ios-staging");
                fs::create_dir_all(staging.join("simulator"))?;
                for triple in std::iter::once(IOS_DEVICE).chain(IOS_SIMULATOR.iter().copied()) {
                    let library = staging.join(triple).join("libzcashjs_bindings_native.a");
                    fs::create_dir_all(library.parent().unwrap())?;
                    prelink_apple(
                        &run,
                        root,
                        triple,
                        &built(Some(triple), "libzcashjs_bindings_native.a"),
                        &library,
                    )?;
                    libraries.push((triple, library));
                }
                // One fat simulator library (arm64 + x86_64), then the XCFramework.
                let simulator = staging.join("simulator/libzcashjs_bindings_native.a");
                let mut lipo = vec![
                    "-create".to_string(),
                    "-output".into(),
                    text(&simulator).into(),
                ];
                lipo.extend(
                    libraries
                        .iter()
                        .filter(|(t, _)| *t != IOS_DEVICE)
                        .map(|(_, p)| text(p).to_string()),
                );
                run.run(
                    root,
                    "lipo",
                    &lipo.iter().map(String::as_str).collect::<Vec<_>>(),
                )?;
                let device = &libraries.iter().find(|(t, _)| *t == IOS_DEVICE).unwrap().1;
                let headers = root.join("crates/native/include");
                let framework = output.join("ios/ZakuraNative.xcframework");
                run.run(
                    root,
                    "xcodebuild",
                    &[
                        "-create-xcframework",
                        "-library",
                        text(device),
                        "-headers",
                        text(&headers),
                        "-library",
                        text(&simulator),
                        "-headers",
                        text(&headers),
                        "-output",
                        text(&framework),
                    ],
                )?;
                fs::remove_dir_all(&staging)?;
                for (name, hash) in inventory(&framework)? {
                    artifacts[format!("ios/ZakuraNative.xcframework/{name}")] = hash.into();
                }
            }
            "wasi" => {
                // Browsers and Node: the same engine as WASM with threads (wasm32-wasip1-threads),
                // hosted by @zcashlabs/zcash.js-voting/engine. Stable rustc compiles this target
                // with atomics but reports cfg(target_feature = "atomics") only on nightly, and
                // maybe-rayon (behind zakura-pasta-curves' multicore feature) keys its thread
                // pool off that cfg; RUSTC_BOOTSTRAP lets the pinned compiler report it.
                const TRIPLE: &str = "wasm32-wasip1-threads";
                let (sdk, _) = crate::tools::install(&run, root, &cache)?;
                run.run(
                    root,
                    "rustup",
                    &["target", "add", TRIPLE, "--toolchain", channel],
                )?;
                let mut wasi = Runner::new();
                wasi.set("RUSTUP_TOOLCHAIN", channel);
                wasi.set("RUSTC_BOOTSTRAP", "1");
                wasi.set("CARGO_TARGET_DIR", cache.join(variant.target_dir()));
                wasi.set("ZAKURA_NATIVE_REVISION", &revision);
                wasi.set("ZAKURA_NATIVE_GRAPH_SHA256", &graph_sha);
                wasi.set("CC_wasm32_wasip1_threads", sdk.join("bin/clang"));
                wasi.set("AR_wasm32_wasip1_threads", sdk.join("bin/llvm-ar"));
                wasi.set(
                    "CFLAGS_wasm32_wasip1_threads",
                    format!(
                        "--target={TRIPLE} --sysroot={}/share/wasi-sysroot -pthread",
                        sdk.display()
                    ),
                );
                wasi.set(
                    "CARGO_TARGET_WASM32_WASIP1_THREADS_RUSTFLAGS",
                    format!(
                        "--cfg tokio_unstable --remap-path-prefix={}=/source",
                        root.display()
                    ),
                );
                // The release profile (thin LTO): the same profile as the SDK's WASM builds.
                let mut args = vec![
                    "build",
                    "--locked",
                    "--release",
                    "-p",
                    "zcashjs-bindings-native",
                    "--lib",
                    "--target",
                    TRIPLE,
                ];
                args.extend_from_slice(variant.features());
                wasi.run(root, "cargo", &args)?;
                let dir = output.join("wasi");
                fs::create_dir_all(&dir)?;
                let module = cache
                    .join(variant.target_dir())
                    .join(TRIPLE)
                    .join("release/zcashjs_bindings_native.wasm");
                fs::copy(module, dir.join("engine.wasm"))?;
                record(
                    &mut artifacts,
                    "wasi/engine.wasm".into(),
                    &dir.join("engine.wasm"),
                )?;
            }
            _ => unreachable!("checked by prerequisites()"),
        }
    }
    fs::create_dir_all(output.join("include"))?;
    fs::copy(
        root.join("crates/native/include/zakura_native.h"),
        output.join("include/zakura_native.h"),
    )?;
    copy_tree(&root.join("crates/native/js"), &output.join("js"))?;
    let tools: Value = json!({
        "rustc": run.capture(root, "rustc", &["-Vv"])?,
        "ndk": env::var("ANDROID_NDK_HOME").ok().and_then(|ndk| fs::read_to_string(Path::new(&ndk).join("source.properties")).ok()),
        "xcode": if env::consts::OS == "macos" { run.capture(root, "xcodebuild", &["-version"]).ok() } else { None },
    });
    write_json(
        &output.join("native-build.json"),
        &json!({
            "format": "zakura-native-build/1",
            "variant": variant.name(),
            "revision": revision,
            "commit": commit,
            "tree": revision,
            "lockSha256": sha(&root.join("Cargo.lock"))?,
            "dependencyGraphSha256": graph_sha,
            "abiVersion": 1,
            "targets": targets,
            "androidApi": ANDROID_API,
            "tools": tools,
            "artifacts": artifacts,
            "js": inventory(&output.join("js"))?,
        }),
    )?;
    if final_output.try_exists()? || final_output.is_symlink() {
        return Err(format!(
            "output appeared during the build: {}; choose a new --output directory",
            final_output.display()
        )
        .into());
    }
    fs::rename(temp.path(), &final_output)?; // On failure, dropping `temp` removes it.
    let _ = temp.keep();
    println!("Native mobile build complete: {}", final_output.display());
    Ok(())
}

/// What the Apple archives export: the C ABI in include/zakura_native.h, as a Mach-O
/// symbol pattern. Everything else stays inside the library.
pub const APPLE_EXPORTS: &str = "_zb_*";

/// Prelinks a Rust static library for an Apple target into one relocatable object
/// that exports only the C ABI (`ld -r -exported_symbols_list`), and wraps it as the
/// static archive at `output` (#282). The staticlib exports everything it links:
/// rusqlite's bundled SQLite (`sqlite3_*`), secp256k1, ring and compiler-builtins.
/// An app that links its own SQLite (expo-sqlite, op-sqlite, `-lsqlite3`) would then
/// either fail to link (duplicate symbols, under `-all_load`) or silently bind one
/// library's SQLite calls to the other's copy. After the prelink these symbols are
/// local to the object: they can neither clash nor be interposed.
pub fn prelink_apple(
    run: &Runner,
    root: &Path,
    triple: &str,
    library: &Path,
    output: &Path,
) -> Result<()> {
    let (arch, platform) = apple_target(triple)?;
    // The deployment target rustc built the Rust objects for (honours
    // IPHONEOS_DEPLOYMENT_TARGET and friends).
    let printed = run.capture(
        root,
        "rustc",
        &["--print", "deployment-target", "--target", triple],
    )?;
    let version = printed
        .trim()
        .split_once('=')
        .map(|(_, version)| version.to_string())
        .ok_or_else(|| format!("unexpected rustc --print deployment-target: {printed}"))?;
    let work = tempfile::tempdir()?;
    let exports = work.path().join("exports.txt");
    fs::write(&exports, format!("{APPLE_EXPORTS}\n"))?;
    let object = work.path().join("libzcashjs_bindings_native.o");
    // Xcode's tools, through xcrun: never another ld, libtool or nm on PATH.
    run.run(
        root,
        "xcrun",
        &[
            "ld",
            "-r",
            "-arch",
            arch,
            "-platform_version",
            platform,
            &version,
            &version,
            "-exported_symbols_list",
            text(&exports),
            "-force_load",
            text(library),
            "-o",
            text(&object),
        ],
    )?;
    if output.exists() {
        fs::remove_file(output)?;
    }
    run.run(
        root,
        "xcrun",
        &["libtool", "-static", "-o", text(output), text(&object)],
    )?;
    let symbols = run.capture(root, "xcrun", &["nm", "-g", "-U", "-j", text(output)])?;
    check_apple_exports(&symbols).map_err(|error| format!("{}: {error}", output.display()).into())
}

/// The `ld -arch` and `-platform_version` names of an Apple target.
fn apple_target(triple: &str) -> Result<(&'static str, &'static str)> {
    let arch = match triple.split('-').next() {
        Some("aarch64") => "arm64",
        Some("x86_64") => "x86_64",
        _ => return Err(format!("unsupported Apple target: {triple}").into()),
    };
    let platform = match triple.split_once("-apple-").map(|(_, os)| os) {
        Some("ios") if arch == "x86_64" => "ios-simulator",
        Some("ios") => "ios",
        Some("ios-sim") => "ios-simulator",
        Some("darwin") => "macos",
        _ => return Err(format!("unsupported Apple target: {triple}").into()),
    };
    Ok((arch, platform))
}

/// Checks `nm -g -U -j` output: the archive defines the C ABI and no other external
/// symbol.
pub fn check_apple_exports(nm: &str) -> std::result::Result<(), String> {
    let prefix = APPLE_EXPORTS.trim_end_matches('*');
    let symbols: Vec<&str> = nm
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.ends_with(':'))
        .collect();
    let unexpected: Vec<&str> = symbols
        .iter()
        .copied()
        .filter(|symbol| !symbol.starts_with(prefix))
        .collect();
    if !unexpected.is_empty() {
        return Err(format!(
            "exports {} symbols outside the C ABI ({APPLE_EXPORTS}), such as {}",
            unexpected.len(),
            unexpected[..unexpected.len().min(5)].join(", ")
        ));
    }
    if !symbols.contains(&"_zb_abi_version") {
        return Err("does not export the C ABI (_zb_abi_version)".into());
    }
    Ok(())
}

/// Checks the targets and the host tools they need before anything is built or
/// written. Returns the NDK's LLVM `bin` directory when android is a target.
fn prerequisites(targets: &[String]) -> Result<Option<PathBuf>> {
    let mut ndk_bin = None;
    for target in targets {
        match target.as_str() {
            "host" | "wasi" => {}
            "android" => {
                let ndk = ["ANDROID_NDK_HOME", "ANDROID_NDK_ROOT"]
                    .iter()
                    .filter_map(env::var_os)
                    .find(|value| !value.is_empty())
                    .ok_or("android builds need ANDROID_NDK_HOME (Android NDK r26 or newer)")?;
                let ndk = PathBuf::from(ndk);
                if !ndk.is_dir() {
                    return Err(
                        format!("ANDROID_NDK_HOME is not a directory: {}", ndk.display()).into(),
                    );
                }
                let host = match (env::consts::OS, env::consts::ARCH) {
                    ("linux", "x86_64") => "linux-x86_64",
                    ("macos", _) => "darwin-x86_64", // The NDK ships universal macOS binaries here.
                    other => return Err(format!("unsupported NDK host: {other:?}").into()),
                };
                let bin = ndk.join("toolchains/llvm/prebuilt").join(host).join("bin");
                for (_, _, clang) in ANDROID {
                    let cc = bin.join(format!("{clang}{ANDROID_API}-clang"));
                    if !cc.is_file() {
                        return Err(format!(
                            "ANDROID_NDK_HOME has no API {ANDROID_API} clang ({}); install Android NDK r26 or newer",
                            cc.display()
                        )
                        .into());
                    }
                }
                ndk_bin = Some(bin);
            }
            "ios" => {
                if env::consts::OS != "macos" {
                    return Err("ios builds need a macOS host with Xcode".into());
                }
                Runner::new()
                    .capture(Path::new("."), "xcodebuild", &["-version"])
                    .map_err(|error| {
                        format!("ios builds need Xcode (xcodebuild -version: {error})")
                    })?;
            }
            other => {
                return Err(
                    format!("unknown mobile target: {other} (android, ios, host, wasi)").into(),
                )
            }
        }
    }
    Ok(ndk_bin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_targets_map_to_ld_names() {
        assert_eq!(apple_target("aarch64-apple-ios").unwrap(), ("arm64", "ios"));
        assert_eq!(
            apple_target("aarch64-apple-ios-sim").unwrap(),
            ("arm64", "ios-simulator")
        );
        assert_eq!(
            apple_target("x86_64-apple-ios").unwrap(),
            ("x86_64", "ios-simulator")
        );
        assert_eq!(
            apple_target("aarch64-apple-darwin").unwrap(),
            ("arm64", "macos")
        );
        assert!(apple_target("aarch64-linux-android").is_err());
    }

    #[test]
    fn apple_archives_export_only_the_c_abi() {
        let hidden = "\nlib.a(libzcashjs_bindings_native.o):\n_zb_abi_version\n_zb_call\n";
        assert_eq!(check_apple_exports(hidden), Ok(()));
        // The staticlib as cargo builds it: bundled SQLite and the rest are global.
        let error = check_apple_exports(
            "lib.a(sqlite3.o):\n_sqlite3_open_v2\n_sqlite3_close\n\nlib.a(x.o):\n_zb_abi_version\n",
        )
        .unwrap_err();
        assert!(error.contains("exports 2 symbols"), "{error}");
        assert!(error.contains("_sqlite3_open_v2"), "{error}");
        assert!(check_apple_exports("lib.a(x.o):\n")
            .unwrap_err()
            .contains("_zb_abi_version"));
    }
}
