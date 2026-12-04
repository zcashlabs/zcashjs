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
//! toolchains and targets. `symbols/` keeps the unstripped Android libraries (with their
//! GNU build-ids) and the iOS device library with its line tables, for symbolicating
//! native crashes; the native packages never ship them (the symbols packages do). The
//! libraries name the checkout, crate and toolchain sources, NDK and cache by fixed
//! names (`path_maps`), so a build from another path is byte-identical, and the build
//! fails if a shipped file still names the builder's directories (#390).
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

/// The bundled SQLite of every mobile library keeps temporary data in memory whatever
/// a connection asks (#427): temporary files bypass the encryption VFS, so an encrypted
/// wallet or voting database must never spill to them. The connections also set
/// `temp_store=MEMORY`; this covers any that runs SQL before that (zcash_voting's
/// migrations). Android's SQLite already defaults to it, as the WASM SDK's does.
const SQLITE_FLAGS: &str = "-DSQLITE_TEMP_STORE=3";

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
    run.set("LIBSQLITE3_FLAGS", SQLITE_FLAGS);
    // Cargo's default home, as the Runner drops CARGO_HOME.
    let cargo_home = PathBuf::from(env::var_os("HOME").ok_or("HOME is not set")?).join(".cargo");
    let mut extra = vec![(cache.as_path(), "/cache")];
    let ndk_root = ndk.as_deref().and_then(Path::parent);
    extra.extend(ndk_root.map(|ndk| (ndk, "/ndk")));
    let maps = path_maps(&run, root, &cargo_home, &extra)?;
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
    let graph_sha = graph_digest(&graph, root);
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
    // Symbol files: the unstripped libraries, for symbolicating native crashes. They are
    // never packed into the npm packages (#291).
    let mut symbols = json!({});
    fn record(artifacts: &mut Value, name: String, path: &Path) -> Result<()> {
        artifacts[name] = sha(path)?.into();
        Ok(())
    }
    // The mobile libraries are built with `cargo rustc --crate-type`, one crate type at a
    // time: the crate also declares `rlib` (for its tests and the bridge binary), and Cargo
    // silently skips the profile's LTO for a library with `rlib` among its crate types, which
    // also leaves LLVM bitcode in every object of the static library (#290). The host
    // build, for tests only, keeps `cargo build` of the library and the bridge binary.
    // `link_args` go to the linker of this crate's library only (`cargo rustc -- -C
    // link-arg`), not to the other cdylibs of the graph.
    let cargo = |run: &Runner,
                 target: Option<&str>,
                 crate_type: Option<&str>,
                 link_args: &[String]|
     -> Result<()> {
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
        let link_args: Vec<String> = link_args
            .iter()
            .map(|arg| format!("link-arg={arg}"))
            .collect();
        if !link_args.is_empty() {
            args.push("--");
            for arg in &link_args {
                args.extend(["-C", arg]);
            }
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
                cargo(&run, None, None, &[])?;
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
                let exports = android_version_script(&cache)?;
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
                    android.set("LIBSQLITE3_FLAGS", SQLITE_FLAGS);
                    android.set("ZAKURA_NATIVE_GRAPH_SHA256", &graph_sha);
                    let cc = bin.join(format!("{clang}{ANDROID_API}-clang"));
                    let env_triple = triple.replace('-', "_");
                    android.set(&format!("CC_{env_triple}"), &cc);
                    android.set(&format!("CFLAGS_{env_triple}"), c_path_maps(&maps));
                    android.set(&format!("AR_{env_triple}"), bin.join("llvm-ar"));
                    android.set(
                        &format!("CARGO_TARGET_{}_LINKER", env_triple.to_uppercase()),
                        &cc,
                    );
                    // 16 KB page alignment is required for new Android apps (API 35+ devices).
                    // A GNU build-id lets Play Console, Crashlytics and Sentry match a crash
                    // to the library's symbols (#291).
                    android.set(
                        &format!("CARGO_TARGET_{}_RUSTFLAGS", env_triple.to_uppercase()),
                        format!(
                            "-C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,--build-id=sha1 {}",
                            rust_path_maps(&maps)
                        ),
                    );
                    // The version script keeps the dynamic symbol table to the C ABI (#345).
                    // Only for this library: the other cdylibs of the graph (such as
                    // zakura-lightwire's) do not define the names it hides, and rustc links
                    // with --no-undefined-version.
                    let version_script = format!("-Wl,--version-script={}", text(&exports));
                    cargo(&android, Some(triple), Some("cdylib"), &[version_script])?;
                    let linked = built(Some(triple), "libzcashjs_bindings_native.so");
                    let dynamic = run.capture(
                        root,
                        text(&bin.join("llvm-nm")),
                        &[
                            "-D",
                            "--defined-only",
                            "--format=just-symbols",
                            text(&linked),
                        ],
                    )?;
                    check_android_exports(&dynamic)
                        .map_err(|error| format!("{triple}: {error}"))?;
                    // The library as built, with its symbol table and line tables, goes to
                    // symbols/; jniLibs gets a copy without the debug sections (#291).
                    let name = "libzcashjs_bindings_native.so";
                    let unstripped = format!("symbols/android/{abi}/{name}");
                    fs::create_dir_all(output.join(&unstripped).parent().unwrap())?;
                    fs::copy(built(Some(triple), name), output.join(&unstripped))?;
                    let shipped = format!("android/jniLibs/{abi}/{name}");
                    fs::create_dir_all(output.join(&shipped).parent().unwrap())?;
                    run.run(
                        root,
                        text(&bin.join("llvm-strip")),
                        &[
                            "--strip-debug",
                            "-o",
                            text(&output.join(&shipped)),
                            text(&output.join(&unstripped)),
                        ],
                    )?;
                    let build_id = elf_build_id(&fs::read(output.join(&unstripped))?)
                        .ok_or_else(|| format!("{unstripped} has no GNU build-id"))?;
                    if elf_build_id(&fs::read(output.join(&shipped))?).as_ref() != Some(&build_id) {
                        return Err(format!("{shipped} lost the build-id of {unstripped}").into());
                    }
                    check_wiping_free(
                        &run,
                        root,
                        &bin.join("llvm-objdump"),
                        &output.join(&shipped),
                        "zb_buffer_free",
                    )
                    .map_err(|error| format!("{shipped}: {error}"))?;
                    record(&mut artifacts, shipped.clone(), &output.join(&shipped))?;
                    symbols[&unstripped] = json!({
                        "sha256": sha(&output.join(&unstripped))?,
                        "buildId": build_id,
                    });
                }
            }
            "ios" => {
                let mut libraries = Vec::new();
                // llvm-objcopy for prelink_apple.
                run.run(
                    root,
                    "rustup",
                    &["component", "add", "llvm-tools", "--toolchain", channel],
                )?;
                for triple in std::iter::once(IOS_DEVICE).chain(IOS_SIMULATOR.iter().copied()) {
                    run.run(
                        root,
                        "rustup",
                        &["target", "add", triple, "--toolchain", channel],
                    )?;
                    // Path-independent, as the Android libraries.
                    let mut ios = run.clone();
                    let env_triple = triple.replace('-', "_");
                    ios.set(&format!("CFLAGS_{env_triple}"), c_path_maps(&maps));
                    ios.set(
                        &format!("CARGO_TARGET_{}_RUSTFLAGS", env_triple.to_uppercase()),
                        rust_path_maps(&maps),
                    );
                    cargo(&ios, Some(triple), Some("staticlib"), &[])?;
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
                    check_wiping_free(
                        &run,
                        root,
                        &llvm_tool(&run, root, "llvm-objdump", "LLVM_OBJDUMP")?,
                        &library,
                        "_zb_buffer_free",
                    )
                    .map_err(|error| format!("{}: {error}", library.display()))?;
                    libraries.push((triple, library));
                }
                // The device library as cargo built it, before the prelink: the objects
                // that hold its DWARF line tables. `ld -r` leaves only a debug map in the
                // prelinked object, naming these objects in the build cache (#291).
                let unstripped = format!("symbols/ios/{IOS_DEVICE}/libzcashjs_bindings_native.a");
                fs::create_dir_all(output.join(&unstripped).parent().unwrap())?;
                fs::copy(
                    built(Some(IOS_DEVICE), "libzcashjs_bindings_native.a"),
                    output.join(&unstripped),
                )?;
                symbols[&unstripped] = json!({ "sha256": sha(&output.join(&unstripped))? });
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
                wasi.set("LIBSQLITE3_FLAGS", SQLITE_FLAGS);
                wasi.set("ZAKURA_NATIVE_GRAPH_SHA256", &graph_sha);
                wasi.set("CC_wasm32_wasip1_threads", sdk.join("bin/clang"));
                wasi.set("AR_wasm32_wasip1_threads", sdk.join("bin/llvm-ar"));
                wasi.set(
                    "CFLAGS_wasm32_wasip1_threads",
                    format!(
                        "--target={TRIPLE} --sysroot={}/share/wasi-sysroot -pthread {}",
                        sdk.display(),
                        c_path_maps(&maps)
                    ),
                );
                // Path-independent, as the Android and iOS libraries (#390).
                wasi.set(
                    "CARGO_TARGET_WASM32_WASIP1_THREADS_RUSTFLAGS",
                    format!("--cfg tokio_unstable {}", rust_path_maps(&maps)),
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
    // Nothing the packages ship names the builder's directories (#390). The host build
    // is for tests only. The iOS archives are checked as packed, after --strip-debug:
    // as built they keep a debug map naming their objects in the cache (see above).
    let work = tempfile::tempdir()?;
    for name in artifacts.as_object().expect("an object").keys() {
        let mut file = output.join(name);
        if name.starts_with("host/") {
            continue;
        } else if name.starts_with("ios/") && name.ends_with(".a") {
            let packed = work.path().join("packed.a");
            run.run(
                root,
                text(&llvm_objcopy(&run, root)?),
                &["--strip-debug", text(&file), text(&packed)],
            )?;
            file = packed;
        }
        check_no_build_paths(&file, name, &maps)?;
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
            "symbols": symbols,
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

/// What the Android libraries export: the C ABI in include/zakura_native.h, as an ELF
/// symbol pattern. The app's JSI module (packages/react-native/cpp) calls only these, and
/// the library has no JNI entry points.
pub const ANDROID_EXPORTS: &str = "zb_*";

/// The `#[no_mangle]` functions of the library's dependencies. rustc's own version script
/// for a cdylib exports every one of them by name, next to the crate's C ABI: the
/// secp256k1-sys context and callback functions (#345). A `local: *` wildcard in a second
/// version script cannot hide a name the first lists exactly; lld gives exact names
/// precedence and applies exact `local:` names after exact `global:` ones (warning
/// "attempt to reassign symbol ... to VER_NDX_GLOBAL"), so each is listed here.
/// `check_android_exports` fails the build when a dependency adds one: list it here. A
/// name no longer defined fails the link (rustc passes --no-undefined-version): remove it.
pub const ANDROID_HIDDEN: &[&str] = &[
    "rustsecp256k1_v0_14_context_create",
    "rustsecp256k1_v0_14_context_destroy",
    "rustsecp256k1_v0_14_default_error_callback_fn",
    "rustsecp256k1_v0_14_default_illegal_callback_fn",
];

/// The linker version script of the Android libraries: the C ABI global, everything else
/// local (see `ANDROID_HIDDEN`).
pub fn android_version_script_text() -> String {
    let mut script = format!("{{\n  global:\n    {ANDROID_EXPORTS};\n  local:\n");
    for name in ANDROID_HIDDEN {
        script.push_str(&format!("    {name};\n"));
    }
    script.push_str("    *;\n};\n");
    script
}

/// Writes the version script into the build cache, named by its digest: Cargo does not
/// track the contents of a file named in RUSTFLAGS, so a changed script gets a new path
/// (and a relink), and an unchanged one keeps the path (and the cached build).
fn android_version_script(cache: &Path) -> Result<PathBuf> {
    let script = android_version_script_text();
    let path = cache.join(format!(
        "android-exports-{}.map",
        &digest(script.as_bytes())[..16]
    ));
    fs::create_dir_all(cache)?;
    fs::write(&path, script)?;
    Ok(path)
}

/// Checks `llvm-nm -D --defined-only --format=just-symbols` output: the library's dynamic
/// symbol table defines the C ABI and nothing else.
pub fn check_android_exports(nm: &str) -> std::result::Result<(), String> {
    let prefix = ANDROID_EXPORTS.trim_end_matches('*');
    let symbols: Vec<&str> = nm
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let unexpected: Vec<&str> = symbols
        .iter()
        .copied()
        .filter(|symbol| !symbol.starts_with(prefix))
        .collect();
    if !unexpected.is_empty() {
        return Err(format!(
            "exports {} symbols outside the C ABI ({ANDROID_EXPORTS}), such as {}; \
             add them to ANDROID_HIDDEN in xtask/src/mobile.rs",
            unexpected.len(),
            unexpected[..unexpected.len().min(5)].join(", ")
        ));
    }
    if !symbols.contains(&"zb_abi_version") {
        return Err("does not export the C ABI (zb_abi_version)".into());
    }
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
    // Rust's prebuilt standard library (compiler_builtins among it) carries its LLVM
    // bitcode in an __LLVM segment. Xcode's ld -r keeps it in the prelinked object, and
    // Xcode's own tools, on an older LLVM than rustc's, then fail to read it ("Unknown
    // attribute kind"). The toolchain's llvm-objcopy, on rustc's LLVM, removes it first.
    let stripped = work.path().join("libzcashjs_bindings_native.a");
    run.run(
        root,
        text(&llvm_objcopy(run, root)?),
        &[
            "--remove-section=__LLVM,__bitcode",
            "--remove-section=__LLVM,__cmdline",
            "--remove-section=__LLVM,__asm",
            text(library),
            text(&stripped),
        ],
    )?;
    let library = stripped.as_path();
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

/// The active toolchain's llvm-objcopy (`rustup component add llvm-tools`), on rustc's
/// own LLVM, or `LLVM_OBJCOPY`.
fn llvm_objcopy(run: &Runner, root: &Path) -> Result<PathBuf> {
    llvm_tool(run, root, "llvm-objcopy", "LLVM_OBJCOPY")
}

/// `tool` from the active toolchain's llvm-tools, or the path in `$variable`.
fn llvm_tool(run: &Runner, root: &Path, tool: &str, variable: &str) -> Result<PathBuf> {
    if let Some(path) = std::env::var_os(variable) {
        return Ok(PathBuf::from(path));
    }
    let sysroot = run.capture(root, "rustc", &["--print", "sysroot"])?;
    let version = run.capture(root, "rustc", &["-vV"])?;
    let host = version
        .lines()
        .find_map(|line| line.strip_prefix("host: "))
        .ok_or("unexpected rustc -vV: no host line")?;
    let path = Path::new(sysroot.trim())
        .join("lib/rustlib")
        .join(host.trim())
        .join("bin")
        .join(tool);
    if path.exists() {
        Ok(path)
    } else {
        Err(format!(
            "{} not found: run `rustup component add llvm-tools`, or set {variable}",
            path.display()
        )
        .into())
    }
}

/// Disassembles `symbol` (`zb_buffer_free`) in `library` and checks it still wipes the
/// buffer before freeing it (#349): an optimizer that drops the wipe leaves a bare free.
fn check_wiping_free(
    run: &Runner,
    root: &Path,
    objdump: &Path,
    library: &Path,
    symbol: &str,
) -> Result<()> {
    let disassembly = run.capture(
        root,
        text(objdump),
        &[
            &format!("--disassemble-symbols={symbol}"),
            "--no-show-raw-insn",
            text(library),
        ],
    )?;
    check_wipe(&disassembly).map_err(Into::into)
}

/// Checks `llvm-objdump --disassemble-symbols=zb_buffer_free` output (arm64 or x86_64):
/// the function stores zero bytes, `zeroize`'s volatile writes, and is not only the
/// null checks and a tail call to `free` it compiles to when they are optimized away.
pub fn check_wipe(disassembly: &str) -> std::result::Result<(), String> {
    let instructions: Vec<String> = disassembly
        .lines()
        .filter_map(|line| line.split_once(':'))
        .filter(|(address, _)| {
            let address = address.trim();
            !address.is_empty() && address.chars().all(|c| c.is_ascii_hexdigit())
        })
        .map(|(_, instruction)| instruction.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|instruction| !instruction.is_empty())
        .collect();
    if instructions.is_empty() {
        return Err("has no zb_buffer_free to disassemble".into());
    }
    // A universal (fat) Mach-O file makes llvm-objdump ignore --disassemble-symbols and
    // print everything, where any zero store would pass: check one architecture's library.
    if instructions.len() > 64 {
        return Err(format!(
            "disassembled {} instructions, not only zb_buffer_free",
            instructions.len()
        ));
    }
    let zeroing = |i: &String| {
        // arm64: a store of the zero register; x86_64: a store of an immediate 0.
        [
            "strb wzr,",
            "sturb wzr,",
            "str wzr,",
            "str xzr,",
            "stp xzr, xzr,",
        ]
        .iter()
        .any(|op| i.starts_with(op))
            || ["movb $0x0, ", "movw $0x0, ", "movl $0x0, ", "movq $0x0, "]
                .iter()
                .any(|op| i.starts_with(op) && i.contains('('))
            || i.contains("memset")
            || i.contains("bzero")
    };
    if !instructions.iter().any(zeroing) {
        return Err(format!(
            "zb_buffer_free frees without wiping ({} instructions, no zero store): the \
             optimizer removed the wipe of secret results (#349)",
            instructions.len()
        ));
    }
    Ok(())
}

/// The GNU build-id (NT_GNU_BUILD_ID) of a 64-bit little-endian ELF file, as lowercase
/// hex: what `readelf -n` prints, and what Play Console, Crashlytics and Sentry match a
/// crash's library to its symbol file by. None when the file has none.
pub fn elf_build_id(elf: &[u8]) -> Option<String> {
    let u16_at = |at: usize| Some(u16::from_le_bytes(elf.get(at..at + 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_le_bytes(elf.get(at..at + 4)?.try_into().ok()?));
    let u64_at =
        |at: usize| Some(u64::from_le_bytes(elf.get(at..at + 8)?.try_into().ok()?) as usize);
    if elf.get(..6)? != b"\x7fELF\x02\x01" {
        return None;
    }
    let (table, size, count) = (u64_at(0x28)?, u16_at(0x3a)? as usize, u16_at(0x3c)?);
    for index in 0..count as usize {
        let header = table.checked_add(index.checked_mul(size)?)?;
        if u32_at(header + 4)? != 7 {
            continue; // Not SHT_NOTE.
        }
        let (start, length) = (u64_at(header + 0x18)?, u64_at(header + 0x20)?);
        let notes = elf.get(start..start.checked_add(length)?)?;
        let mut at = 0;
        while at + 12 <= notes.len() {
            let field = |offset: usize| {
                u32::from_le_bytes(notes[at + offset..at + offset + 4].try_into().unwrap()) as usize
            };
            let (name_size, desc_size, kind) = (field(0), field(4), field(8));
            let name = at + 12;
            let desc = name + name_size.div_ceil(4) * 4;
            let end = desc.checked_add(desc_size.div_ceil(4) * 4)?;
            if kind == 3 && notes.get(name..name + name_size)? == b"GNU\0" {
                let id = notes.get(desc..desc + desc_size)?;
                return Some(id.iter().map(|byte| format!("{byte:02x}")).collect());
            }
            at = end;
        }
    }
    None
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
                if !bin.join("llvm-strip").is_file() {
                    return Err(
                        format!("ANDROID_NDK_HOME has no llvm-strip ({})", bin.display()).into(),
                    );
                }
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

/// The digest `native-build.json` records as `dependencyGraphSha256`: the sorted, unique
/// lines of `cargo tree --prefix none -f {p}`. Cargo prints a path crate (the workspace's
/// own, lightwire) with its absolute directory; that becomes its path relative to
/// `root` (bindings/), so a build verifies from any checkout of the same source (#363).
/// `checkMobileNotices` in scripts/build-native-wallet.js computes the same digest.
pub fn graph_digest(tree: &str, root: &Path) -> String {
    let mut roots = vec![root.display().to_string()];
    if let Ok(canonical) = root.canonicalize() {
        roots.push(canonical.display().to_string());
    }
    let mut lines: Vec<String> = tree
        .lines()
        .map(|line| {
            let mut line = line.trim_end_matches(" (*)").to_string();
            for root in &roots {
                line = line
                    .replace(&format!("({root}/"), "(")
                    .replace(&format!("({root})"), "(.)");
            }
            line
        })
        .collect();
    lines.sort_unstable();
    lines.dedup();
    digest(lines.join("\n").as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_paths_get_fixed_names_the_most_specific_last() -> Result<()> {
        let map = |path: &str, name: &str| (PathBuf::from(path), name.to_string());
        let maps = order_path_maps(vec![
            map("/home/builder", "~"),
            map("/home/builder/.rustup", "/rustup"),
            map("/home/builder/work/zcash.js/bindings", "/source"),
            map("/home/builder/.cargo", "/cargo"),
            map(
                "/home/builder/.rustup/toolchains/1.93-x86_64-unknown-linux-gnu/lib/rustlib/src/rust",
                "/rustc/abc",
            ),
            map("/home/builder/work/zcash.js/bindings/.cache/sdk", "/cache"),
            map("/ndk/toolchains/llvm/prebuilt/linux-x86_64", "/ndk"),
        ])?;
        let names: Vec<&str> = maps.iter().map(|(_, name)| name.as_str()).collect();
        // rustc and clang apply the last map that matches.
        assert_eq!(
            names,
            [
                "~",
                "/rustup",
                "/cargo",
                "/source",
                "/ndk",
                "/cache",
                "/rustc/abc"
            ]
        );
        let rust = rust_path_maps(&maps);
        assert!(rust.starts_with("--remap-path-prefix=/home/builder=~ "));
        assert!(rust.contains(" --remap-path-prefix=/home/builder/.cargo=/cargo "));
        let c = c_path_maps(&maps);
        assert!(c.contains("-ffile-prefix-map=/ndk/toolchains/llvm/prebuilt/linux-x86_64=/ndk "));
        assert!(c.contains(
            " -ffile-prefix-map=/home/builder/work/zcash.js/bindings/.cache/sdk=/cache "
        ));
        let error = order_path_maps(vec![map("/my work/bindings", "/source")])
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("paths without spaces: /my work/bindings"),
            "{error}"
        );
        Ok(())
    }

    #[test]
    fn a_shipped_file_naming_the_builders_directories_fails() {
        let needles = |extra: &[&str]| -> Vec<String> {
            BUILD_PATH_MARKERS
                .iter()
                .chain(extra)
                .map(|needle| needle.to_string())
                .collect()
        };
        // A panic location of the shipped arm64 library of #390.
        let leaked = b"\0\0capacity overflow\0/home/jack/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/sync/mutex.rs\0/Users/a/.cargo/registry/src/x/lib.rs\0";
        let error = build_paths_in(leaked, &needles(&[])).unwrap_err();
        assert!(error.contains("1 × \"/home/\" (such as /home/jack/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/sync/mutex.rs)"), "{error}");
        assert!(error.contains("1 × \"/Users/\""), "{error}");
        assert!(error.contains("2 × \".cargo/\""), "{error}");
        // The same strings with the build's fixed names.
        let mapped = b"\0/cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1/src/sync/mutex.rs\0/rustc/abc/library/core/src/panicking.rs\0/source/crates/native/src/ffi.rs\0~/other/x.rs\0";
        assert_eq!(build_paths_in(mapped, &needles(&[])), Ok(()));
        // A build directory outside any home, by its own path.
        let error = build_paths_in(
            b"/opt/build/zcash.js/bindings/crates/x.rs",
            &needles(&["/opt/build/"]),
        )
        .unwrap_err();
        assert!(error.contains("\"/opt/build/\""), "{error}");
    }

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

    /// A minimal ELF file: the header, one section's data and the section headers.
    fn elf(kind: u32, data: &[u8]) -> Vec<u8> {
        let mut file = vec![0u8; 64];
        file[..6].copy_from_slice(b"\x7fELF\x02\x01");
        file.extend_from_slice(data);
        let table = file.len();
        file[0x28..0x30].copy_from_slice(&(table as u64).to_le_bytes());
        file[0x3a..0x3c].copy_from_slice(&64u16.to_le_bytes());
        file[0x3c..0x3e].copy_from_slice(&2u16.to_le_bytes());
        file.extend_from_slice(&[0; 64]); // SHT_NULL
        let mut header = [0u8; 64];
        header[4..8].copy_from_slice(&kind.to_le_bytes());
        header[0x18..0x20].copy_from_slice(&64u64.to_le_bytes());
        header[0x20..0x28].copy_from_slice(&(data.len() as u64).to_le_bytes());
        file.extend_from_slice(&header);
        file
    }

    fn note(kind: u32, name: &[u8], desc: &[u8]) -> Vec<u8> {
        let mut note = Vec::new();
        for field in [name.len() as u32, desc.len() as u32, kind] {
            note.extend_from_slice(&field.to_le_bytes());
        }
        for part in [name, desc] {
            note.extend_from_slice(part);
            note.resize(note.len().div_ceil(4) * 4, 0);
        }
        note
    }

    #[test]
    fn elf_build_ids_are_read_from_the_gnu_note() {
        let id = [
            0xab, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f, 0x10, 0x11, 0x12, 0xff,
        ];
        // Android's own note comes first in an NDK library: skipped.
        let notes = [
            note(1, b"Android\0", &[24, 0, 0, 0]),
            note(3, b"GNU\0", &id),
        ]
        .concat();
        assert_eq!(
            elf_build_id(&elf(7, &notes)).as_deref(),
            Some("ab0102030405060708090a0b0c0d0e0f101112ff")
        );
        assert_eq!(
            elf_build_id(&elf(7, &note(1, b"Android\0", &[24, 0, 0, 0]))),
            None
        );
        assert_eq!(elf_build_id(&elf(1, &notes)), None); // Not a note section.
        assert_eq!(elf_build_id(b"!<arch>\n"), None);
        let truncated = elf(7, &notes);
        assert_eq!(elf_build_id(&truncated[..100]), None);
    }

    #[test]
    fn a_free_without_a_zero_store_fails_the_wipe_check() {
        // The shipped arm64 library of #349: null checks and a tail call to free.
        let bare = "\nlibzcashjs_bindings_native.so:\tfile format elf64-littleaarch64\n\n\
            Disassembly of section .text:\n\n\
            00000000004e6390 <zb_buffer_free>:\n  \
            4e6390:      \tcbz\tx0, 0x4e639c <zb_buffer_free+0xc>\n  \
            4e6394:      \tcbz\tx1, 0x4e639c <zb_buffer_free+0xc>\n  \
            4e6398:      \tb\t0x11aa300 <free@plt>\n  \
            4e639c:      \tret\n";
        let error = check_wipe(bare).unwrap_err();
        assert!(error.contains("4 instructions"), "{error}");
        // The fixed library (iOS device, fat LTO): zeroize's volatile byte stores survive.
        let arm64 = "\nlib.a(libzcashjs_bindings_native.o):\tfile format mach-o arm64\n\n\
            Disassembly of section __TEXT,__text:\n\n\
            0000000000064048 <_zb_buffer_free>:\n   \
            64048:      \tcbz\tx0, 0x6406c <_zb_buffer_free+0x24>\n   \
            6404c:      \tcbz\tx1, 0x6406c <_zb_buffer_free+0x24>\n   \
            64050:      \tmov\tx9, x0\n   \
            64054:      \tmov\tx8, x0\n   \
            64058:      \tstrb\twzr, [x8], #0x1\n   \
            6405c:      \tmov\tx9, x8\n   \
            64060:      \tsubs\tx1, x1, #0x1\n   \
            64064:      \tb.ne\t0x64058 <_zb_buffer_free+0x10>\n   \
            64068:      \tb\t0x64068 <_zb_buffer_free+0x20>\n   \
            6406c:      \tret\n";
        assert_eq!(check_wipe(arm64), Ok(()));
        // The same for the x86_64 simulator.
        let x86_64 = "\n000000000007b770 <_zb_buffer_free>:\n   \
            7b770:      \ttestq\t%rdi, %rdi\n   \
            7b773:      \tje\t0x7b796 <_zb_buffer_free+0x26>\n   \
            7b77e:      \txorl\t%eax, %eax\n   \
            7b784:      \tmovb\t$0x0, (%rdi,%rax)\n   \
            7b788:      \tincq\t%rax\n   \
            7b791:      \tjmp\t0x7b796 <_zb_buffer_free+0x26>\n   \
            7b796:      \tretq\n";
        assert_eq!(check_wipe(x86_64), Ok(()));
        // A zero register moved, not stored, is no wipe.
        assert!(check_wipe("   0:\tmovl\t$0x0, %eax\n   5:\tjmp\t0x0 <free>\n").is_err());
        let everything = "   0:\tstrb\twzr, [x8]\n".repeat(65);
        assert!(check_wipe(&everything).unwrap_err().contains("not only"));
        assert!(check_wipe("lib.a(x.o):\tfile format mach-o arm64\n")
            .unwrap_err()
            .contains("no zb_buffer_free"));
    }

    #[test]
    fn android_libraries_export_only_the_c_abi() {
        assert_eq!(
            check_android_exports("zb_abi_version\nzb_call\nzb_buffer_free\n"),
            Ok(())
        );
        let error =
            check_android_exports("rustsecp256k1_v0_14_context_create\nzb_abi_version\nzb_call\n")
                .unwrap_err();
        assert!(error.contains("exports 1 symbols"), "{error}");
        assert!(
            error.contains("rustsecp256k1_v0_14_context_create"),
            "{error}"
        );
        assert!(check_android_exports("")
            .unwrap_err()
            .contains("zb_abi_version"));
        let script = android_version_script_text();
        assert!(
            script.starts_with("{\n  global:\n    zb_*;\n  local:\n"),
            "{script}"
        );
        for name in ANDROID_HIDDEN {
            assert!(script.contains(&format!("\n    {name};\n")), "{script}");
        }
        assert!(script.ends_with("    *;\n};\n"), "{script}");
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

    /// The same graph from two checkouts digests the same. The fixture and its digest
    /// are shared with tests/react-native/dependency-graph.test.js, which checks that
    /// `checkMobileNotices` agrees (#363).
    #[test]
    fn graph_digest_ignores_the_checkout_path() {
        let tree = |root: &str| {
            format!(
                "zcashjs-bindings-native v0.1.0 ({root}/crates/native)\n\
                 zcashjs-bindings-core v0.1.0 ({root}/crates/core)\n\
                 serde v1.0.0\n\
                 zakura-lightwire v0.1.0 ({root}/lightwire)\n\
                 serde_derive v1.0.0 (proc-macro)\n\
                 zcashjs-bindings-core v0.1.0 ({root}/crates/core) (*)\n\
                 serde_derive v1.0.0 (proc-macro) (*)\n\
                 zcash_voting v5.4.0 (https://github.com/example/zcash_voting?branch=main#5ef7bf5e)\n"
            )
        };
        let one = graph_digest(
            &tree("/home/a/zcash.js/bindings"),
            Path::new("/home/a/zcash.js/bindings"),
        );
        let two = graph_digest(
            &tree("/srv/ci/work/zcash.js-wt-2/bindings"),
            Path::new("/srv/ci/work/zcash.js-wt-2/bindings"),
        );
        assert_eq!(one, two);
        assert_eq!(
            one,
            digest(
                "serde v1.0.0\n\
                 serde_derive v1.0.0 (proc-macro)\n\
                 zakura-lightwire v0.1.0 (lightwire)\n\
                 zcash_voting v5.4.0 (https://github.com/example/zcash_voting?branch=main#5ef7bf5e)\n\
                 zcashjs-bindings-core v0.1.0 (crates/core)\n\
                 zcashjs-bindings-native v0.1.0 (crates/native)"
                    .as_bytes()
            )
        );
        assert_eq!(
            one,
            "a39b5f86336aa51d6844934bbfed92ffdc62a0f75a4582eb3bcda9fc58350adf"
        );
        // A crate outside the checkout keeps its path, and so changes the digest.
        assert_ne!(
            one,
            graph_digest(
                &tree("/home/a/zcash.js/bindings"),
                Path::new("/home/b/zcash.js/bindings")
            )
        );
    }
}
