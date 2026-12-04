//! The voting proofs end to end without a chain (#293): a real Ironwood (V3) note in a
//! note commitment tree and a nullifier IMT is delegated to a voting hotkey (ZKP1), the
//! delegation's vote authority note (VAN) is appended to a vote commitment tree, and a
//! vote is proved from it (ZKP2) with the circuits zcash_voting proves with. Each proof
//! is checked by that circuit's verifier, against public inputs the verifier pins (the
//! note commitment root, the IMT root, the round, the vote tree root and the election
//! key), and is refused when any of them differs.
//!
//! This is the furthest the pipeline runs hermetically: the round driver's own path to
//! these proofs needs the wallet's notes and witnesses at a snapshot, a PIR fleet over the
//! chain's nullifiers and a vote chain, which only a live stack provides (see the opt-in
//! live test in tests/README.md).
//!
//! Proving is expensive (K=11..13); run with `--release`.

use std::time::Instant;

use voting_circuits::{
    delegation::verify_delegation_proof,
    ff::Field,
    vote_proof::{derive_vote_authority_transition, verify_vote_proof},
    MAX_PROPOSAL_AUTHORITY,
};
use voting_crypto_deps::pasta_curves::{arithmetic::CurveAffine, pallas};
use zcash_voting::BALLOT_DIVISOR;

#[path = "support/proving.rs"]
mod proving;

#[test]
fn delegation_then_vote_proofs_verify_against_pinned_public_inputs() {
    // Three ballots' worth, plus change that does not count.
    let value = 3 * BALLOT_DIVISOR + 1_000;
    let (voter, delegation) = proving::delegation(value);
    let (nc_root, imt_root, round) = (voter.nc_root, voter.imt_root, voter.round);

    // ZKP1: the delegation.
    let started = Instant::now();
    let instance = delegation.instance.clone();
    // The verifier pins these from the chain, not from the prover's bundle.
    assert_eq!(instance.nc_root, nc_root);
    assert_eq!(instance.nf_imt_root, imt_root);
    assert_eq!(instance.vote_round_id, round);
    let (zkp1, instance) = proving::prove_delegation(delegation);
    eprintln!("ZKP1: {} bytes in {:.1?}", zkp1.len(), started.elapsed());
    verify_delegation_proof(&zkp1, &instance).expect("the delegation proof verifies");
    for (field, tampered) in [
        ("nc_root", {
            let mut i = instance.clone();
            i.nc_root += pallas::Base::ONE;
            i
        }),
        ("nf_imt_root", {
            let mut i = instance.clone();
            i.nf_imt_root += pallas::Base::ONE;
            i
        }),
        ("vote_round_id", {
            let mut i = instance.clone();
            i.vote_round_id += pallas::Base::ONE;
            i
        }),
        ("van_comm", {
            let mut i = instance.clone();
            i.van_comm += pallas::Base::ONE;
            i
        }),
    ] {
        assert!(
            verify_delegation_proof(&zkp1, &tampered).is_err(),
            "a delegation proof with another {field} is refused"
        );
    }

    // The delegation's output is the hotkey's fresh VAN, with full proposal authority.
    let transition = derive_vote_authority_transition(
        &voter.hotkey,
        0,
        value,
        voter.van_comm_rand,
        round,
        1,
        MAX_PROPOSAL_AUTHORITY,
    )
    .expect("authority transition");
    assert_eq!(instance.van_comm, transition.vote_authority_note_old);

    // The vote chain appends the VAN to its vote commitment tree; a vote for option 1 on
    // proposal 1, encrypted to the round's election key.
    let (tree, position) = proving::vote_tree(instance.van_comm);
    let started = Instant::now();
    let (vote, ea_pk) = proving::prove_vote(&voter, &tree, position);
    eprintln!(
        "ZKP2: {} bytes in {:.1?}",
        vote.proof.len(),
        started.elapsed()
    );
    let instance = vote.instance.clone();
    assert_eq!(
        instance.vote_comm_tree_root,
        tree.root(),
        "the vote is anchored at the tree holding the VAN"
    );
    assert_eq!(
        instance.vote_authority_note_new,
        transition.vote_authority_note_new
    );
    assert_eq!(vote.encrypted_shares.len(), 16);
    assert_eq!(
        vote.encrypted_shares
            .iter()
            .map(|share| share.plaintext_value)
            .sum::<u64>(),
        value / BALLOT_DIVISOR,
        "the shares carry the delegated ballots"
    );
    verify_vote_proof(&vote.proof, &instance).expect("the vote proof verifies");
    let coordinates = ea_pk.coordinates().expect("election key");
    assert_eq!(
        (instance.ea_pk_x, instance.ea_pk_y),
        (*coordinates.x(), *coordinates.y())
    );
    for (field, tampered) in [
        ("vote_comm_tree_root", {
            let mut i = instance.clone();
            i.vote_comm_tree_root += pallas::Base::ONE;
            i
        }),
        ("proposal_id", {
            let mut i = instance.clone();
            i.proposal_id += pallas::Base::ONE;
            i
        }),
        ("voting_round_id", {
            let mut i = instance.clone();
            i.voting_round_id += pallas::Base::ONE;
            i
        }),
        ("ea_pk_x", {
            let mut i = instance.clone();
            i.ea_pk_x += pallas::Base::ONE;
            i
        }),
        ("vote_commitment", {
            let mut i = instance.clone();
            i.vote_commitment += pallas::Base::ONE;
            i
        }),
    ] {
        assert!(
            verify_vote_proof(&vote.proof, &tampered).is_err(),
            "a vote proof with another {field} is refused"
        );
    }
}
