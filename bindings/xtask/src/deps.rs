//! `cargo xtask deps`: one version of every Zakura crate across the workspace.
//!
//! The bindings and any crate built beside them (Valar's voting crates, for example)
//! must resolve onto the same `zakura-*` versions. A second version of any of them in
//! a lockfile means two copies of the protocol code in one artifact, which is a build
//! error here rather than a runtime mismatch.

use crate::support::Result;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

/// Lockfiles the shipped artifacts are built from.
const LOCKFILES: &[&str] = &[
    "Cargo.lock",
    "lightwire/Cargo.lock",
    "transparent-address/Cargo.lock",
];

/// Crates that must resolve to a single version, besides every `zakura-*` crate.
const SINGLE: &[&str] = &[
    "orchard",
    "sapling-crypto",
    "halo2_proofs",
    "halo2_gadgets",
    "bellman",
];

use crate::inputs::{git_source, CRATES_IO};

fn single(name: &str) -> bool {
    name.starts_with("zakura-") || name.starts_with("zakura_") || SINGLE.contains(&name)
}

pub fn check(root: &Path) -> Result<()> {
    let mut locks = Vec::new();
    for lockfile in LOCKFILES {
        locks.push((*lockfile, fs::read_to_string(root.join(lockfile))?));
    }
    let crates = single_versions(&locks)?;
    println!("deps: {crates} Zakura crates, one version each");
    Ok(())
}

/// Counts the single-version crates across `(lockfile, contents)` pairs, or names every
/// crate locked at more than one version and where.
fn single_versions(locks: &[(&str, String)]) -> Result<usize> {
    // name -> copy (version, plus its source unless crates.io) -> lockfiles that contain it.
    // The same version from two sources (crates.io and a git checkout) is two copies.
    let mut seen: BTreeMap<&str, BTreeMap<String, BTreeSet<&str>>> = BTreeMap::new();
    let parsed = locks
        .iter()
        .map(|(file, text)| Ok((*file, text.parse::<toml::Value>()?)))
        .collect::<Result<Vec<_>>>()?;
    for (lockfile, lock) in &parsed {
        for package in lock
            .get("package")
            .and_then(|p| p.as_array())
            .ok_or("lockfile has no packages")?
        {
            let name = package
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or("package without name")?;
            let version = package
                .get("version")
                .and_then(|v| v.as_str())
                .ok_or("package without version")?;
            let source = package.get("source").and_then(|v| v.as_str());
            // Every locked package is crates.io, this workspace's own path, or a git
            // repository over HTTPS pinned to its full commit (`inputs::git_source`).
            if let Some(other) = source.filter(|s| *s != CRATES_IO) {
                git_source(other).map_err(|e| format!("{lockfile}: {name}@{version}: {e}"))?;
            }
            if single(name) {
                let copy = match source {
                    Some(CRATES_IO) => version.to_string(),
                    Some(source) => format!("{version} from {source}"),
                    None => format!("{version} from a path"),
                };
                seen.entry(name)
                    .or_default()
                    .entry(copy)
                    .or_default()
                    .insert(lockfile);
            }
        }
    }
    let duplicates: Vec<String> = seen
        .iter()
        .filter(|(_, versions)| versions.len() > 1)
        .map(|(name, versions)| {
            let list: Vec<String> = versions
                .iter()
                .map(|(version, files)| {
                    format!(
                        "{version} ({})",
                        files.iter().copied().collect::<Vec<_>>().join(", ")
                    )
                })
                .collect();
            format!("  {name}: {}", list.join(", "))
        })
        .collect();
    if !duplicates.is_empty() {
        return Err(format!(
            "more than one version of a Zakura crate is locked:\n{}\nresolve every crate onto the workspace's Zakura versions",
            duplicates.join("\n")
        )
        .into());
    }
    Ok(seen.len())
}

#[cfg(test)]
mod tests {
    use super::{single, single_versions};

    const SHA: &str = "c5019da0691e9da47372cb8f94c1bde15d5b10f1";
    const GIT: &str = "git+https://example.invalid/fork?rev=c5019da0691e9da47372cb8f94c1bde15d5b10f1#c5019da0691e9da47372cb8f94c1bde15d5b10f1";

    #[test]
    fn exact_git_and_path_sources_pass() {
        let git = lock(&[("zakura-wallet-lib", "0.1.0")]).replace(super::CRATES_IO, GIT);
        let path = "[[package]]\nname = \"zcashjs-bindings-core\"\nversion = \"0.1.0\"\n\n";
        let registry = lock(&[("sha2", "0.10.9")]);
        let locks = [("Cargo.lock", format!("{git}{path}{registry}"))];
        assert_eq!(single_versions(&locks).unwrap(), 1);
    }

    #[test]
    fn inexact_or_unknown_sources_fail() {
        for source in [
            format!("git+file:///tmp/wl?rev={SHA}#{SHA}"),
            format!("git+ssh://git@example.invalid/fork?rev={SHA}#{SHA}"),
            format!("git+git://example.invalid/fork?rev={SHA}#{SHA}"),
            format!("git+http://example.invalid/fork?rev={SHA}#{SHA}"),
            format!("git+https://example.invalid/fork?branch=main#{SHA}"),
            format!("git+https://example.invalid/fork?tag=v1#{SHA}"),
            format!("git+https://example.invalid/fork#{SHA}"),
            format!("git+https://example.invalid/fork?rev=c5019da#{SHA}"),
            "git+https://example.invalid/fork?rev=c5019da#c5019da".into(),
            format!(
                "git+https://example.invalid/fork?rev={}#{SHA}",
                "f".repeat(40)
            ),
            "registry+https://example.invalid/index".into(),
            "sparse+https://example.invalid/index/".into(),
        ] {
            // Any package with such a source fails, not only the single-version crates.
            let text = lock(&[("sha2", "0.10.9")]).replace(super::CRATES_IO, &source);
            let error = single_versions(&[("Cargo.lock", text)])
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("Cargo.lock: sha2@0.10.9"),
                "{source}: {error}"
            );
        }
    }

    fn lock(packages: &[(&str, &str)]) -> String {
        packages
            .iter()
            .map(|(name, version)| {
                format!(
                    "[[package]]\nname = \"{name}\"\nversion = \"{version}\"\nsource = \"{}\"\n\n",
                    super::CRATES_IO
                )
            })
            .collect()
    }

    #[test]
    fn selects_zakura_and_listed_crates() {
        assert!(single("zakura-orchard"));
        assert!(single("orchard"));
        assert!(!single("sha2"));
    }

    #[test]
    fn one_version_across_lockfiles_passes() {
        let locks = [
            (
                "Cargo.lock",
                lock(&[("zakura-orchard", "5.4.0"), ("sha2", "0.10.9")]),
            ),
            (
                "lightwire/Cargo.lock",
                lock(&[("zakura-orchard", "5.4.0"), ("sha2", "0.9.9")]),
            ),
        ];
        assert_eq!(single_versions(&locks).unwrap(), 1);
    }

    #[test]
    fn same_version_from_a_second_source_fails() {
        let registry = lock(&[("zakura-client-backend", "0.1.0-rc9.8")]);
        let git = registry.replace(super::CRATES_IO, GIT);
        let error = single_versions(&[("Cargo.lock", format!("{registry}{git}"))])
            .unwrap_err()
            .to_string();
        assert!(
            error.contains(&format!("0.1.0-rc9.8 from {GIT}")),
            "{error}"
        );
    }

    #[test]
    fn second_zakura_orchard_version_fails() {
        let locks = [
            ("Cargo.lock", lock(&[("zakura-orchard", "5.4.0")])),
            (
                "transparent-address/Cargo.lock",
                lock(&[("zakura-orchard", "5.3.0")]),
            ),
        ];
        let error = single_versions(&locks).unwrap_err().to_string();
        assert!(
            error.contains(
                "zakura-orchard: 5.3.0 (transparent-address/Cargo.lock), 5.4.0 (Cargo.lock)"
            ),
            "{error}"
        );
    }
}
