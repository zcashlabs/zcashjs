use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub type Inventory = BTreeMap<String, String>;

/// The committed source this build describes: the git tree of the workspace directory
/// (`bindings/` in the zcash.js repository), so commits outside it never change the
/// identity. `commit` is the repository commit, recorded for information only.
pub struct Source {
    pub revision: String,
    pub commit: String,
}

pub fn source(root: &Path) -> Result<Source> {
    let git = |args: &[&str]| -> Result<String> {
        Ok(Runner::new().capture(root, "git", args)?.trim().into())
    };
    if !git(&["diff", "HEAD", "--", "."])?.is_empty() {
        return Err(
            "commit tracked source changes first so the build receipt identifies the source".into(),
        );
    }
    Ok(Source {
        revision: git(&["rev-parse", "HEAD:./"])?,
        commit: git(&["rev-parse", "HEAD"])?,
    })
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn sha(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
pub fn json(path: &Path) -> Result<serde_json::Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
pub fn write_json(path: &Path, value: &serde_json::Value) -> Result<()> {
    Ok(fs::write(
        path,
        serde_json::to_string_pretty(value)? + "\n",
    )?)
}
pub fn inventory(root: &Path) -> Result<Inventory> {
    fn visit(root: &Path, directory: &Path, files: &mut Inventory) -> Result<()> {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                return Err(format!("unexpected symlink: {}", path.display()).into());
            }
            if kind.is_dir() {
                visit(root, &path, files)?;
            } else if kind.is_file() {
                files.insert(
                    path.strip_prefix(root)?
                        .to_str()
                        .ok_or("non-UTF8 path")?
                        .into(),
                    sha(&path)?,
                );
            } else {
                return Err(format!("unexpected file type: {}", path.display()).into());
            }
        }
        Ok(())
    }
    let mut files = Inventory::new();
    visit(root, root, &mut files)?;
    Ok(files)
}
pub fn copy_tree(source: &Path, destination: &Path) -> Result<()> {
    for name in inventory(source)?.keys() {
        let target = destination.join(name);
        fs::create_dir_all(target.parent().unwrap())?;
        fs::copy(source.join(name), target)?;
    }
    Ok(())
}

// Resolve existing ancestors too, so symlinks cannot bypass output/cache separation.
pub fn absolute(path: &Path) -> Result<PathBuf> {
    if path.exists() {
        return Ok(path.canonicalize()?);
    }
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        env::current_dir()?.join(path)
    };
    let parent = absolute(path.parent().ok_or("path has no parent")?)?;
    match path.file_name() {
        Some(name) => Ok(parent.join(name)),
        None => Err(format!("invalid path: {}", path.display()).into()),
    }
}

#[derive(Clone)]
pub struct Runner {
    env: BTreeMap<OsString, OsString>,
}
impl Runner {
    pub fn new() -> Self {
        let excluded = [
            "CARGO_",
            "RUST",
            "CC",
            "CXX",
            "AR",
            "LD",
            "RANLIB",
            "CFLAGS",
            "LIBSQLITE",
            "WALLET_",
        ];
        Self {
            env: env::vars_os()
                .filter(|(key, _)| {
                    !excluded
                        .iter()
                        .any(|prefix| key.to_string_lossy().starts_with(prefix))
                })
                .collect(),
        }
    }
    pub fn set(&mut self, key: &str, value: impl Into<OsString>) {
        self.env.insert(key.into(), value.into());
    }
    fn command(&self, cwd: &Path, program: &str, args: &[&str]) -> Command {
        eprintln!("+ {program} {}", args.join(" "));
        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(&self.env);
        command
    }
    pub fn run(&self, cwd: &Path, program: &str, args: &[&str]) -> Result<()> {
        let status = self.command(cwd, program, args).status()?;
        if !status.success() {
            return Err(format!("{program} failed: {status}").into());
        }
        Ok(())
    }
    pub fn capture(&self, cwd: &Path, program: &str, args: &[&str]) -> Result<String> {
        let output = self
            .command(cwd, program, args)
            .stderr(Stdio::inherit())
            .output()?;
        if !output.status.success() {
            return Err(format!("{program} failed: {}", output.status).into());
        }
        Ok(String::from_utf8(output.stdout)?)
    }
    pub fn log(&self, cwd: &Path, path: &Path, program: &str, args: &[&str]) -> Result<()> {
        let log = fs::File::create(path)?;
        let status = self
            .command(cwd, program, args)
            .stdout(log.try_clone()?)
            .stderr(log)
            .status()?;
        if !status.success() {
            return Err(format!("{program} failed: {status}; see {}", path.display()).into());
        }
        Ok(())
    }
}
pub fn text(path: &Path) -> &str {
    path.to_str().expect("build paths must be UTF-8")
}

/// One directory a build reads from and the fixed name it has in what the build ships.
pub type PathMap = (PathBuf, String);

/// The directories a build reads from, each with the fixed name it has in panic messages,
/// `file!()` strings and debug information: the builder's home (`~`, a catch-all for any
/// other path under it), the checkout (`/source`), Cargo's home with the crate sources
/// (`/cargo`), rustup's home (`/rustup`), the toolchain's own library sources (back to
/// the `/rustc/<commit>` name its prebuilt standard library already uses), and `extra`
/// (the NDK, the build cache). Two builds from different paths and accounts then embed
/// the same strings, and none names the builder's directories (#291, #390). `run` must
/// select the build's toolchain (RUSTUP_TOOLCHAIN).
pub fn path_maps(
    run: &Runner,
    root: &Path,
    cargo_home: &Path,
    extra: &[(&Path, &str)],
) -> Result<Vec<PathMap>> {
    // Runner drops CARGO_HOME and RUSTUP_HOME, so cargo and rustup use the default homes.
    let home = env::var_os("HOME").map(PathBuf::from);
    let mut maps: Vec<(PathBuf, String)> = Vec::new();
    if let Some(home) = &home {
        maps.push((home.clone(), "~".into()));
        maps.push((home.join(".rustup"), "/rustup".into()));
    }
    maps.push((root.to_path_buf(), "/source".into()));
    maps.push((cargo_home.to_path_buf(), "/cargo".into()));
    let sysroot = run.capture(root, "rustc", &["--print", "sysroot"])?;
    let version = run.capture(root, "rustc", &["-vV"])?;
    if let Some(commit) = version
        .lines()
        .find_map(|line| line.strip_prefix("commit-hash: "))
    {
        maps.push((
            Path::new(sysroot.trim()).join("lib/rustlib/src/rust"),
            format!("/rustc/{}", commit.trim()),
        ));
    }
    maps.extend(
        extra
            .iter()
            .map(|(path, name)| (path.to_path_buf(), name.to_string())),
    );
    order_path_maps(maps)
}

/// Orders maps so that a directory's map comes after the maps of the directories that
/// hold it: rustc and clang apply the last map that matches, so the most specific wins
/// (the cache inside the checkout is `/cache`, not `/source/.cache`). Refuses paths with
/// spaces, which RUSTFLAGS and CFLAGS would split.
pub fn order_path_maps(mut maps: Vec<PathMap>) -> Result<Vec<PathMap>> {
    if let Some((path, _)) = maps
        .iter()
        .find(|(path, _)| text(path).contains(char::is_whitespace))
    {
        return Err(format!(
            "native builds need paths without spaces: {}",
            path.display()
        )
        .into());
    }
    maps.sort_by_key(|(path, _)| path.components().count()); // Stable: ties keep their order.
    Ok(maps)
}
pub fn rust_path_maps(maps: &[PathMap]) -> String {
    let flags: Vec<String> = maps
        .iter()
        .map(|(path, name)| format!("--remap-path-prefix={}={name}", path.display()))
        .collect();
    flags.join(" ")
}
pub fn c_path_maps(maps: &[PathMap]) -> String {
    let flags: Vec<String> = maps
        .iter()
        .map(|(path, name)| format!("-ffile-prefix-map={}={name}", path.display()))
        .collect();
    flags.join(" ")
}

/// What marks a builder's directory in a shipped file: a home directory on Linux or
/// macOS, or Cargo's or rustup's default home anywhere.
pub const BUILD_PATH_MARKERS: &[&str] = &["/home/", "/Users/", ".cargo/", ".rustup/"];

/// Fails when a shipped file names the build machine's directories (#390): one of
/// BUILD_PATH_MARKERS, or one of the directories in `maps` that the build maps to a fixed
/// name. Such a path leaks the builder's account and layout to every app that ships the
/// file, and makes the file differ between machines. `label` names the file in the error.
pub fn check_no_build_paths(file: &Path, label: &str, maps: &[PathMap]) -> Result<()> {
    let bytes = fs::read(file)?;
    let mut needles: Vec<String> = BUILD_PATH_MARKERS.iter().map(|m| m.to_string()).collect();
    needles.extend(
        maps.iter()
            .map(|(path, _)| format!("{}/", text(path).trim_end_matches('/'))),
    );
    build_paths_in(&bytes, &needles).map_err(|error| format!("{label}: {error}").into())
}

/// Counts each needle in `bytes`, and reports the ones found with an example string.
pub fn build_paths_in(bytes: &[u8], needles: &[String]) -> std::result::Result<(), String> {
    let mut found = Vec::new();
    for needle in needles {
        let needle = needle.as_bytes();
        let hits: Vec<usize> = bytes
            .windows(needle.len())
            .enumerate()
            .filter(|(_, window)| *window == needle)
            .map(|(at, _)| at)
            .collect();
        if let Some(&at) = hits.first() {
            // The printable string around the first hit.
            let printable = |b: &u8| b.is_ascii_graphic();
            let start = bytes[..at]
                .iter()
                .rposition(|b| !printable(b))
                .map_or(0, |i| i + 1);
            let end = bytes[at..]
                .iter()
                .position(|b| !printable(b))
                .map_or(bytes.len(), |i| at + i);
            let example = String::from_utf8_lossy(&bytes[start..end.min(start + 160)]);
            found.push(format!(
                "{} × \"{}\" (such as {example})",
                hits.len(),
                String::from_utf8_lossy(needle)
            ));
        }
    }
    if found.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "names the build machine's directories, which every app that ships it would \
             leak (#390): {}",
            found.join("; ")
        ))
    }
}
