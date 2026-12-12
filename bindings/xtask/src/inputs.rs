use crate::support::{digest, inventory, sha, text, Inventory, Result};
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

pub const CRATES_IO: &str = "registry+https://github.com/rust-lang/crates.io-index";

/// A lockfile source of the form `git+https://<host>/<path>?rev=<sha>#<sha>`: an HTTPS
/// repository pinned in the manifest (`rev`) to the same full commit the lockfile locks.
#[derive(Debug, PartialEq)]
pub struct GitSource<'a> {
    pub url: &'a str,
    pub rev: &'a str,
}

/// Parses an exact git source, rejecting every other kind: `file://`, `ssh://`, `git://`
/// and plain `http://` transports, credentials in the URL, `branch`/`tag` or abbreviated
/// pins, a manifest `rev` that differs from the locked commit, and an unpinned (default
/// branch) dependency.
pub fn git_source(source: &str) -> Result<GitSource<'_>> {
    let reject = |why: &str| format!("unaccepted git source ({why}): {source}");
    let rest = source
        .strip_prefix("git+https://")
        .ok_or_else(|| reject("only git+https:// is accepted"))?;
    let (base, rev) = rest
        .split_once('#')
        .ok_or_else(|| reject("no locked commit"))?;
    if rev.len() != 40 || !rev.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(reject("locked commit is not a full 40-hex SHA").into());
    }
    let (repository, query) = base
        .split_once('?')
        .ok_or_else(|| reject("manifest must pin rev to the full commit"))?;
    if query != format!("rev={rev}") {
        return Err(reject("manifest pin must be exactly rev=<locked commit>").into());
    }
    let host = repository.split('/').next().unwrap_or_default();
    if host.is_empty()
        || repository.len() == host.len()
        || repository.contains(['@', '?', '#', '\\'])
        || repository
            .split('/')
            .any(|part| part == ".." || part == ".")
    {
        return Err(reject("malformed repository URL").into());
    }
    Ok(GitSource {
        url: &source["git+".len().."git+https://".len() + repository.len()],
        rev,
    })
}

fn git(directory: &Path, args: &[&str], input: Option<Vec<u8>>) -> Result<Vec<u8>> {
    let mut command = Command::new("git");
    command.arg("-C").arg(directory).args(args);
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CEILING_DIRECTORIES",
    ] {
        command.env_remove(key);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or("git stdin")?;
    let writer = std::thread::spawn(move || {
        use std::io::Write;
        input.map_or(Ok(()), |bytes| stdin.write_all(&bytes))
    });
    let output = child.wait_with_output()?;
    writer.join().map_err(|_| "git input writer panicked")??;
    if !output.status.success() {
        return Err(format!("git {} failed: {}", args.join(" "), output.status).into());
    }
    Ok(output.stdout)
}

/// Checks that `source`, inside Cargo's checkout of `rev`, holds exactly the files of
/// that commit's tree at the same path: the checkout's HEAD is `rev`, every tracked
/// entry there is a regular file (no symlink or submodule), and the file contents equal
/// the committed blobs, with nothing added or missing. Returns the source's inventory.
fn verify_checkout(cargo: &Path, source: &Path, rev: &str) -> Result<Inventory> {
    let unexpected = || format!("unexpected git source path: {}", source.display());
    let checkouts = cargo.join("git/checkouts");
    let relative = source.strip_prefix(&checkouts).map_err(|_| unexpected())?;
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(unexpected().into());
    }
    let mut parts = relative.components();
    let (Some(repository), Some(short)) = (parts.next(), parts.next()) else {
        return Err(unexpected().into());
    };
    let short = short.as_os_str().to_str().ok_or("non-UTF8 path")?;
    if short.len() < 7 || !rev.starts_with(short) {
        return Err(format!("git checkout {short} is not commit {rev}").into());
    }
    let checkout = checkouts.join(repository).join(short);
    let within = parts.as_path();
    let head = String::from_utf8(git(
        &checkout,
        &["rev-parse", "--verify", "HEAD^{commit}"],
        None,
    )?)?;
    if head.trim() != rev {
        return Err(format!("git checkout HEAD {} is not {rev}", head.trim()).into());
    }
    // The whole commit's tree, so committed symlinks can be resolved to their targets.
    let listing = git(&checkout, &["ls-tree", "-r", "-z", rev], None)?;
    let mut tree = std::collections::BTreeMap::new();
    for entry in listing.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let entry = std::str::from_utf8(entry)?;
        let (meta, path) = entry.split_once('\t').ok_or("malformed git tree entry")?;
        let meta: Vec<&str> = meta.split(' ').collect();
        let [mode, kind, object] = meta[..] else {
            return Err("malformed git tree entry".into());
        };
        tree.insert(
            path.to_string(),
            (mode.to_string(), kind.to_string(), object.to_string()),
        );
    }
    let prefix = if within.as_os_str().is_empty() {
        String::new()
    } else {
        format!("{}/", text(within))
    };
    let read = |objects: &[&str]| -> Result<Vec<Vec<u8>>> {
        let input = objects
            .iter()
            .flat_map(|o| [o.as_bytes(), b"\n"].concat())
            .collect();
        let blobs = git(&checkout, &["cat-file", "--batch"], Some(input))?;
        let mut rest = &blobs[..];
        let mut bodies = Vec::new();
        for _ in objects {
            let end = rest
                .iter()
                .position(|b| *b == b'\n')
                .ok_or("truncated git object")?;
            let header = std::str::from_utf8(&rest[..end])?;
            let size: usize = match header.split(' ').collect::<Vec<_>>()[..] {
                [_, "blob", size] => size.parse()?,
                _ => return Err(format!("missing git object: {header}").into()),
            };
            bodies.push(
                rest.get(end + 1..end + 1 + size)
                    .ok_or("truncated git object")?
                    .to_vec(),
            );
            rest = rest.get(end + 2 + size..).ok_or("truncated git object")?;
        }
        Ok(bodies)
    };
    let entries: Vec<_> = tree
        .range(prefix.clone()..)
        .take_while(|(path, _)| path.starts_with(&prefix))
        .collect();
    let bodies = read(
        &entries
            .iter()
            .map(|(_, (_, _, o))| o.as_str())
            .collect::<Vec<_>>(),
    )?;
    let unexpected_link =
        |path: &str, link: &str| format!("unexpected git symlink {path} -> {link} in {rev}");
    let mut links = Vec::new();
    let mut expected = Inventory::new();
    for ((path, (mode, kind, _)), body) in entries.iter().zip(&bodies) {
        let relative = &path[prefix.len()..];
        let value = match (mode.as_str(), kind.as_str()) {
            ("100644" | "100755", "blob") => digest(body),
            // A committed relative symlink is accepted only when it resolves, inside this
            // commit, to a regular file: the entry records both the link and the target.
            ("120000", "blob") => {
                let link = String::from_utf8(body.clone())?;
                let target =
                    resolve_link(path, &link).ok_or_else(|| unexpected_link(path, &link))?;
                match tree
                    .get(&target)
                    .map(|(m, k, o)| (m.as_str(), k.as_str(), o.as_str()))
                {
                    Some(("100644" | "100755", "blob", object)) => {
                        links.push((relative.to_string(), link, object.to_string()));
                        continue;
                    }
                    _ => return Err(unexpected_link(path, &link).into()),
                }
            }
            _ => return Err(format!("unexpected git tree entry {path} in {rev}").into()),
        };
        if expected.insert(relative.to_string(), value).is_some() {
            return Err("duplicate git tree entry".into());
        }
    }
    let targets = read(&links.iter().map(|(_, _, o)| o.as_str()).collect::<Vec<_>>())?;
    for ((relative, link, _), body) in links.into_iter().zip(targets) {
        if expected
            .insert(relative, link_entry(&link, &digest(&body)))
            .is_some()
        {
            return Err("duplicate git tree entry".into());
        }
    }
    let mut actual = checkout_inventory(&checkout, source)?;
    if within.as_os_str().is_empty() {
        actual.retain(|path, _| !path.starts_with(".git/"));
    }
    if expected != actual {
        return Err(format!(
            "source differs from locked commit {rev}: {}",
            source.display()
        )
        .into());
    }
    Ok(actual)
}

fn link_entry(link: &str, target: &str) -> String {
    format!("symlink:{link}:{target}")
}

/// Resolves a committed symlink at repository path `path` lexically, returning the
/// repository path it names, or `None` if it is absolute or leaves the repository.
fn resolve_link(path: &str, link: &str) -> Option<String> {
    if link.is_empty() || link.starts_with('/') || link.contains('\\') {
        return None;
    }
    let mut parts: Vec<&str> = path.split('/').collect();
    parts.pop();
    for part in link.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// The on-disk inventory of a git source: regular files as in `inventory`, and each
/// symlink as its link text plus the digest of the regular file it resolves to inside
/// the checkout (resolved lexically, never through another link).
fn checkout_inventory(checkout: &Path, root: &Path) -> Result<Inventory> {
    fn visit(checkout: &Path, root: &Path, directory: &Path, files: &mut Inventory) -> Result<()> {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            let name: String = path
                .strip_prefix(root)?
                .to_str()
                .ok_or("non-UTF8 path")?
                .into();
            if kind.is_symlink() {
                let link = fs::read_link(&path)?;
                let link = link.to_str().ok_or("non-UTF8 link")?;
                let repo_path = text(path.strip_prefix(checkout)?);
                let target = resolve_link(repo_path, link)
                    .ok_or_else(|| format!("unexpected symlink: {}", path.display()))?;
                let target = checkout.join(target);
                if !fs::symlink_metadata(&target)?.file_type().is_file() {
                    return Err(format!("unexpected symlink: {}", path.display()).into());
                }
                files.insert(name, link_entry(link, &sha(&target)?));
            } else if kind.is_dir() {
                visit(checkout, root, &path, files)?;
            } else if kind.is_file() {
                files.insert(name, sha(&path)?);
            } else {
                return Err(format!("unexpected file type: {}", path.display()).into());
            }
        }
        Ok(())
    }
    let mut files = Inventory::new();
    visit(checkout, root, root, &mut files)?;
    files.remove(".cargo-ok");
    files.remove(".cargo-checksum.json");
    Ok(files)
}

fn source_inventory(root: &Path) -> Result<Inventory> {
    let mut files = inventory(root)?;
    files.remove(".cargo-ok");
    files.remove(".cargo-checksum.json");
    Ok(files)
}

fn verify_archive(source: &Path, archive: &Path, checksum: &str) -> Result<Inventory> {
    if sha(archive)? != checksum {
        return Err(format!("archive checksum mismatch: {}", archive.display()).into());
    }
    let mut expected = Inventory::new();
    let mut tar = tar::Archive::new(GzDecoder::new(fs::File::open(archive)?));
    let stem = archive.file_stem().ok_or("archive has no stem")?;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        if path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err("unsafe archive path".into());
        }
        let relative = path.strip_prefix(stem)?;
        if entry.header().entry_type().is_dir() {
            continue;
        }
        if !entry.header().entry_type().is_file() {
            return Err(format!("unexpected archive entry: {}", path.display()).into());
        }
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes)?;
        if expected
            .insert(text(relative).into(), digest(&bytes))
            .is_some()
        {
            return Err("duplicate archive entry".into());
        }
    }
    let actual = source_inventory(source)?;
    if expected != actual {
        return Err(format!("source differs from locked archive: {}", source.display()).into());
    }
    Ok(actual)
}

fn archive_for(cargo: &Path, source: &Path) -> Result<PathBuf> {
    let registry = source.parent().ok_or("missing registry directory")?;
    if registry.parent() != Some(cargo.join("registry/src").as_path()) {
        return Err("unexpected cached source path".into());
    }
    Ok(cargo
        .join("registry/cache")
        .join(registry.file_name().unwrap())
        .join(format!(
            "{}.crate",
            text(Path::new(source.file_name().unwrap()))
        )))
}

pub fn verify(
    root: &Path,
    cargo: &Path,
    metadata: &Value,
    excluded: &std::collections::BTreeSet<String>,
) -> Result<Value> {
    let lock: toml::Value = fs::read_to_string(root.join("Cargo.lock"))?.parse()?;
    let mut packages = json!({});
    for package in metadata["packages"].as_array().ok_or("missing packages")? {
        let name = package["name"].as_str().ok_or("missing package name")?;
        let version = package["version"]
            .as_str()
            .ok_or("missing package version")?;
        let source = Path::new(
            package["manifest_path"]
                .as_str()
                .ok_or("missing manifest")?,
        )
        .parent()
        .ok_or("missing source")?;
        // Workspace members (crates/*) are this repository's own sources.
        if source.starts_with(root) && package["source"].is_null()
            || excluded.contains(&format!("{name}@{version}"))
        {
            continue;
        }
        let source_id = package["source"].as_str().unwrap_or_default();
        if source_id.starts_with("git+") {
            let git = git_source(source_id)?;
            let actual = verify_checkout(cargo, source, git.rev)?;
            packages[format!("{name}@{version}")] = json!({
                "git": git.url,
                "revision": git.rev,
                "sourceInventorySha256": digest(&serde_json::to_vec(&actual)?)
            });
            continue;
        }
        let (checksum, actual) = {
            if package["source"] != CRATES_IO {
                return Err(format!("unexpected dependency source: {name}").into());
            }
            let selected = lock["package"]
                .as_array()
                .ok_or("missing locked packages")?
                .iter()
                .find(|p| {
                    p["name"].as_str() == Some(name) && p["version"].as_str() == Some(version)
                })
                .ok_or("package absent from lock")?;
            let checksum = selected["checksum"]
                .as_str()
                .ok_or("missing locked checksum")?;
            (
                checksum,
                verify_archive(source, &archive_for(cargo, source)?, checksum)?,
            )
        };
        packages[format!("{name}@{version}")] = json!({
            "checksum": checksum,
            "sourceInventorySha256": digest(&serde_json::to_vec(&actual)?)
        });
    }
    Ok(packages)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "c5019da0691e9da47372cb8f94c1bde15d5b10f1";

    #[test]
    fn accepts_only_exact_https_git_sources() {
        let url = "https://github.com/zakura-core/common.git";
        assert_eq!(
            git_source(&format!("git+{url}?rev={SHA}#{SHA}")).unwrap(),
            GitSource { url, rev: SHA }
        );
        let other = "1fffc0a35765aafc7fe6671d7daf228f04746e4b";
        for rejected in [
            format!("git+file:///tmp/wl?rev={SHA}#{SHA}"),
            format!("git+ssh://git@github.com/o/r?rev={SHA}#{SHA}"),
            format!("git+git://github.com/o/r?rev={SHA}#{SHA}"),
            format!("git+http://github.com/o/r?rev={SHA}#{SHA}"),
            format!("git+https://user@github.com/o/r?rev={SHA}#{SHA}"),
            format!("git+https://github.com/o/r?branch=main#{SHA}"),
            format!("git+https://github.com/o/r?tag=v1.0.0#{SHA}"),
            format!("git+https://github.com/o/r?branch=main&rev={SHA}#{SHA}"),
            format!("git+https://github.com/o/r#{SHA}"),
            format!("git+https://github.com/o/r?rev=c5019da#{SHA}"),
            format!("git+https://github.com/o/r?rev={other}#{SHA}"),
            "git+https://github.com/o/r?rev=c5019da#c5019da".into(),
            format!("git+https://github.com/o/r?rev={0}#{0}", SHA.to_uppercase()),
            "git+https://github.com/o/r?branch=main".into(),
            format!("git+https://github.com?rev={SHA}#{SHA}"),
            format!("git+https://github.com/../r?rev={SHA}#{SHA}"),
            format!("sparse+https://example.invalid/index?rev={SHA}#{SHA}"),
            format!("path+file:///tmp/r#{SHA}"),
        ] {
            assert!(git_source(&rejected).is_err(), "{rejected}");
        }
    }

    fn git_in(directory: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(directory)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    /// A fake Cargo home holding one git checkout (with a crate at its root and one in
    /// `crates/inner`), named the way Cargo names it. Returns (cargo, checkout, sha).
    fn checkout(scratch: &Path) -> (PathBuf, PathBuf, String) {
        let work = scratch.join("work");
        fs::create_dir_all(work.join("crates/inner")).unwrap();
        fs::write(work.join("Cargo.toml"), "[package]").unwrap();
        fs::write(work.join("crates/inner/lib.rs"), "fn f() {}").unwrap();
        git_in(&work, &["init", "-q"]);
        git_in(&work, &["add", "."]);
        git_in(&work, &["commit", "-qm", "c"]);
        let sha = String::from_utf8(git(&work, &["rev-parse", "HEAD"], None).unwrap())
            .unwrap()
            .trim()
            .to_string();
        let cargo = scratch.join("cargo");
        let checkout = cargo
            .join("git/checkouts/repo-0123456789abcdef")
            .join(&sha[..7]);
        fs::create_dir_all(checkout.parent().unwrap()).unwrap();
        fs::rename(&work, &checkout).unwrap();
        fs::write(checkout.join(".cargo-ok"), "").unwrap();
        (cargo, checkout, sha)
    }

    #[test]
    fn verifies_git_checkout_against_locked_commit() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let (cargo, root, sha) = checkout(scratch.path());
        let inner = root.join("crates/inner");
        let whole = verify_checkout(&cargo, &root, &sha)?;
        assert_eq!(
            whole.keys().collect::<Vec<_>>(),
            ["Cargo.toml", "crates/inner/lib.rs"]
        );
        assert_eq!(verify_checkout(&cargo, &inner, &sha)?.len(), 1);

        // A different commit than the one checked out, or a checkout outside Cargo's.
        let other = "f".repeat(40);
        assert!(verify_checkout(&cargo, &root, &other).is_err());
        assert!(verify_checkout(scratch.path(), &root, &sha).is_err());
        // The same short directory but HEAD moved to another commit.
        fs::write(root.join("Cargo.toml"), "[package] # moved")?;
        git_in(&root, &["commit", "-qam", "moved"]);
        assert!(verify_checkout(&cargo, &root, &sha).is_err());
        git_in(&root, &["reset", "-q", "--hard", &sha]);
        verify_checkout(&cargo, &root, &sha)?;

        // Modified, added and removed files.
        fs::write(inner.join("lib.rs"), "tampered")?;
        assert!(verify_checkout(&cargo, &inner, &sha).is_err());
        assert!(verify_checkout(&cargo, &root, &sha).is_err());
        fs::write(inner.join("lib.rs"), "fn f() {}")?;
        fs::write(inner.join("extra.rs"), "")?;
        assert!(verify_checkout(&cargo, &inner, &sha).is_err());
        fs::remove_file(inner.join("extra.rs"))?;
        fs::remove_file(root.join("Cargo.toml"))?;
        assert!(verify_checkout(&cargo, &root, &sha).is_err());
        git_in(&root, &["checkout", "-q", "--", "Cargo.toml"]);
        verify_checkout(&cargo, &root, &sha)?;
        Ok(())
    }

    /// Commits `link -> target` at `at` in `root` and returns the checkout renamed to the
    /// new commit, with its SHA.
    #[cfg(unix)]
    fn commit_link(root: &Path, at: &str, target: &str) -> (PathBuf, String) {
        std::os::unix::fs::symlink(target, root.join(at)).unwrap();
        git_in(root, &["add", at]);
        git_in(root, &["commit", "-qm", "link"]);
        let sha = String::from_utf8(git(root, &["rev-parse", "HEAD"], None).unwrap()).unwrap();
        let sha = sha.trim().to_string();
        let moved = root.with_file_name(&sha[..7]);
        fs::rename(root, &moved).unwrap();
        (moved, sha)
    }

    #[cfg(unix)]
    #[test]
    fn accepts_committed_in_tree_symlinks_to_regular_files() -> Result<()> {
        // As in zakura-core/common: crates/x/LICENSE -> ../../LICENSE.
        let scratch = tempfile::tempdir()?;
        let (cargo, root, _) = checkout(scratch.path());
        fs::write(root.join("LICENSE"), "license")?;
        git_in(&root, &["add", "LICENSE"]);
        let (root, sha) = commit_link(&root, "crates/inner/LICENSE", "../../LICENSE");
        let inner = root.join("crates/inner");
        let files = verify_checkout(&cargo, &inner, &sha)?;
        assert_eq!(files.len(), 2);
        assert!(files["LICENSE"].starts_with("symlink:../../LICENSE:"));
        verify_checkout(&cargo, &root, &sha)?;
        // The target's contents are covered: editing it breaks the link's entry.
        fs::write(root.join("LICENSE"), "tampered")?;
        assert!(verify_checkout(&cargo, &inner, &sha).is_err());
        fs::write(root.join("LICENSE"), "license")?;
        // Repointing the link on disk is rejected even at a file with the same contents.
        fs::write(root.join("COPY"), "license")?;
        fs::remove_file(inner.join("LICENSE"))?;
        std::os::unix::fs::symlink("../../COPY", inner.join("LICENSE"))?;
        assert!(verify_checkout(&cargo, &inner, &sha).is_err());
        // A file replacing the link is rejected too.
        fs::remove_file(inner.join("LICENSE"))?;
        fs::write(inner.join("LICENSE"), "license")?;
        assert!(verify_checkout(&cargo, &inner, &sha).is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_committed_symlinks_that_escape_dangle_or_chain() -> Result<()> {
        for (at, target) in [
            ("link", "../outside"),               // leaves the repository
            ("link", "/etc/hostname"),            // absolute
            ("link", "missing"),                  // dangling
            ("link", "crates"),                   // a directory
            ("crates/inner/link", "../../chain"), // another symlink
        ] {
            let scratch = tempfile::tempdir()?;
            let (cargo, root, _) = checkout(scratch.path());
            fs::write(scratch.path().join("cargo/git/checkouts/outside"), "x")?;
            std::os::unix::fs::symlink("Cargo.toml", root.join("chain"))?;
            git_in(&root, &["add", "chain"]);
            let (root, sha) = commit_link(&root, at, target);
            assert!(
                verify_checkout(&cargo, &root, &sha).is_err(),
                "{at} -> {target}"
            );
        }
        // An uncommitted symlink is an added file.
        let scratch = tempfile::tempdir()?;
        let (cargo, root, sha) = checkout(scratch.path());
        std::os::unix::fs::symlink("Cargo.toml", root.join("crates/inner/extra"))?;
        assert!(verify_checkout(&cargo, &root.join("crates/inner"), &sha).is_err());
        Ok(())
    }

    #[test]
    fn rejects_corrupt_archive_and_modified_extra_or_linked_sources() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let source = scratch.path().join("demo-1");
        fs::create_dir(&source)?;
        fs::write(source.join("file"), "original")?;
        let archive = scratch.path().join("demo-1.crate");
        let gzip = flate2::write::GzEncoder::new(
            fs::File::create(&archive)?,
            flate2::Compression::default(),
        );
        let mut tar = tar::Builder::new(gzip);
        tar.append_dir_all("demo-1", &source)?;
        tar.into_inner()?.finish()?;
        let checksum = sha(&archive)?;
        verify_archive(&source, &archive, &checksum)?;
        assert!(verify_archive(&source, &archive, "wrong").is_err());
        fs::write(source.join("file"), "tampered")?;
        assert!(verify_archive(&source, &archive, &checksum).is_err());
        fs::write(source.join("file"), "original")?;
        fs::write(source.join("extra"), "extra")?;
        assert!(verify_archive(&source, &archive, &checksum).is_err());
        fs::remove_file(source.join("extra"))?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(source.join("file"), source.join("link"))?;
            assert!(verify_archive(&source, &archive, &checksum).is_err());
        }
        Ok(())
    }
}
