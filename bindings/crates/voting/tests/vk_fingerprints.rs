//! The voting circuits this build proves with are the ones Valar's deployment
//! verifies: each circuit's pinned verifying key hashes (BLAKE2b-256 of its debug
//! representation) to the fingerprint `voting-circuits` 0.15.0 publishes in its own
//! `vk_fingerprint_unchanged` tripwires. A different circuit shape or a dependency
//! drift that changes a key fails here, before any proof is rejected by a chain.
//!
//! Key generation is expensive (K=10..12); run with `--release`.

fn fingerprint(pinned: impl std::fmt::Debug) -> String {
    let repr = format!("{pinned:?}");
    hex::encode(
        blake2b_simd::Params::new()
            .hash_length(32)
            .hash(repr.as_bytes())
            .as_bytes(),
    )
}

#[test]
fn delegation_verifying_key_matches_the_published_fingerprint() {
    let (_, _, vk) =
        voting_circuits::delegation::delegation_cached_keys().expect("delegation keys");
    assert_eq!(
        fingerprint(vk.pinned()),
        "e1773ecd2eb8531cc54c1df5b935a978788ef4eea4949cb45a00edf550ecee81"
    );
}

#[test]
fn vote_proof_verifying_key_matches_the_published_fingerprint() {
    let (_, _, vk) =
        voting_circuits::vote_proof::vote_proof_cached_keys().expect("vote proof keys");
    assert_eq!(
        fingerprint(vk.pinned()),
        "95d9d97b0818ffe3f355bf0656aed154dbbffd9bfde4158766aac0bc4977595d"
    );
}

#[test]
fn share_reveal_verifying_key_matches_the_published_fingerprint() {
    let (_, _, vk) =
        voting_circuits::share_reveal::share_reveal_cached_keys().expect("share reveal keys");
    assert_eq!(
        fingerprint(vk.pinned()),
        "e7165da431d5c6f8396d082aba6abfd0213c567071ca4435b38d092242cc4837"
    );
}
