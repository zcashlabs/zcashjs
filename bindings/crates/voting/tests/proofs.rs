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

use vote_commitment_tree::MemoryTreeServer;
use voting_circuits::{
    delegation::{
        build_delegation_bundle, create_delegation_proof, verify_delegation_proof, ImtProvider,
        RealNoteInput, SpacedLeafImtProvider,
    },
    ff::{Field, PrimeField},
    group::{Curve, Group},
    rand::{rngs::OsRng, Rng},
    vote_proof::{
        build_vote_proof_from_delegation, derive_vote_authority_transition, verify_vote_proof,
    },
    MAX_PROPOSAL_AUTHORITY, VOTE_COMM_TREE_DEPTH,
};
use voting_crypto_deps::{
    composition::MERKLE_DEPTH_ORCHARD,
    incrementalmerkletree::{Hashable, Level},
    orchard::{
        keys::{FullViewingKey, Scope, SpendingKey},
        note::{ExtractedNoteCommitment, Note, NoteVersion, RandomSeed, Rho},
        tree::{MerkleHashOrchard, MerklePath},
        value::NoteValue,
    },
    pasta_curves::{arithmetic::CurveAffine, pallas},
};
use zcash_voting::BALLOT_DIVISOR;

/// A V3 note (the version the delegation circuit takes) to `recipient`.
fn ironwood_note(recipient: voting_crypto_deps::orchard::Address, value: u64) -> Note {
    let mut rng = OsRng;
    loop {
        let mut bytes = [0u8; 32];
        rng.fill_bytes(&mut bytes);
        let Some(rho) = Option::<Rho>::from(Rho::from_bytes(&bytes)) else {
            continue;
        };
        rng.fill_bytes(&mut bytes);
        let Some(rseed) = Option::<RandomSeed>::from(RandomSeed::from_bytes(bytes, &rho)) else {
            continue;
        };
        if let Some(note) = Option::<Note>::from(Note::from_parts(
            recipient,
            NoteValue::from_raw(value),
            rho,
            rseed,
            NoteVersion::V3,
        )) {
            return note;
        }
    }
}

/// The note commitment tree with `note` as its only leaf (position 0): its root and the
/// note's authentication path.
fn single_leaf_tree(note: &Note) -> (pallas::Base, MerklePath) {
    let leaf = MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(note.commitment()));
    let mut path = [MerkleHashOrchard::empty_leaf(); MERKLE_DEPTH_ORCHARD];
    let mut node = leaf;
    for (level, sibling) in path.iter_mut().enumerate() {
        let level = Level::from(level as u8);
        *sibling = MerkleHashOrchard::empty_root(level);
        node = MerkleHashOrchard::combine(level, &node, sibling);
    }
    let root = pallas::Base::from_repr(node.to_bytes()).expect("a tree root is a field element");
    (root, MerklePath::from_parts(0, path))
}

#[test]
fn delegation_then_vote_proofs_verify_against_pinned_public_inputs() {
    let mut rng = OsRng;
    // The wallet's account, and the voting hotkey its weight is delegated to.
    let wallet = SpendingKey::from_bytes([7; 32]).expect("spending key");
    let wallet_fvk = FullViewingKey::from(&wallet);
    let hotkey = SpendingKey::from_bytes([9; 32]).expect("spending key");
    let hotkey_address = FullViewingKey::from(&hotkey).address_at(0u32, Scope::External);

    // Three ballots' worth, plus change that does not count.
    let value = 3 * BALLOT_DIVISOR + 1_000;
    let note = ironwood_note(wallet_fvk.address_at(0u32, Scope::External), value);
    let (nc_root, merkle_path) = single_leaf_tree(&note);
    let imt = SpacedLeafImtProvider::new();
    let nullifier = pallas::Base::from_repr(note.nullifier(&wallet_fvk).to_bytes())
        .expect("a nullifier is a field element");
    let imt_proof = imt
        .non_membership_proof(nullifier)
        .expect("the note is unspent in the IMT");

    let round = pallas::Base::random(&mut rng);
    let van_comm_rand = pallas::Base::random(&mut rng);

    // ZKP1: the delegation.
    let started = Instant::now();
    let delegation = build_delegation_bundle(
        vec![RealNoteInput {
            note,
            fvk: wallet_fvk.clone(),
            merkle_path,
            imt_proof,
            scope: Scope::External,
        }],
        &wallet_fvk,
        pallas::Scalar::random(&mut rng),
        hotkey_address,
        round,
        nc_root,
        van_comm_rand,
        &imt,
        &mut rng,
        None,
    )
    .expect("delegation bundle");
    let instance = delegation.instance.clone();
    // The verifier pins these from the chain, not from the prover's bundle.
    assert_eq!(instance.nc_root, nc_root);
    assert_eq!(instance.nf_imt_root, imt.root());
    assert_eq!(instance.vote_round_id, round);
    let zkp1 = create_delegation_proof(delegation.circuit, &instance).expect("delegation proof");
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
        &hotkey,
        0,
        value,
        van_comm_rand,
        round,
        1,
        MAX_PROPOSAL_AUTHORITY,
    )
    .expect("authority transition");
    assert_eq!(instance.van_comm, transition.vote_authority_note_old);

    // The vote chain appends the VAN to its vote commitment tree.
    let mut tree = MemoryTreeServer::empty();
    let position = tree.append(instance.van_comm).expect("append the VAN");
    let anchor_height = 1;
    tree.checkpoint(anchor_height).expect("checkpoint");
    let path = tree.path(position, anchor_height).expect("the VAN's path");
    let auth_path: [pallas::Base; VOTE_COMM_TREE_DEPTH] = path.auth_path().map(|node| node.inner());

    // ZKP2: a vote for option 1 on proposal 1, encrypted to the round's election key.
    let ea_pk = (pallas::Point::generator() * pallas::Scalar::random(&mut rng)).to_affine();
    let started = Instant::now();
    let vote = build_vote_proof_from_delegation(
        &hotkey,
        0,
        value,
        van_comm_rand,
        round,
        auth_path,
        u32::try_from(position).expect("position"),
        anchor_height,
        1,
        1,
        ea_pk,
        pallas::Scalar::random(&mut rng),
        MAX_PROPOSAL_AUTHORITY,
        false,
    )
    .expect("vote proof");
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
