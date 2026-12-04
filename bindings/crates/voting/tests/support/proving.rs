//! Hermetic inputs for the voting circuits (#293), shared by tests/proofs.rs and the
//! native engine's cancel-during-a-proof test (#366): a real Ironwood (V3) note in a
//! note commitment tree and a nullifier IMT, delegated to a voting hotkey (ZKP1), and
//! a vote from the delegation's vote authority note in a vote commitment tree (ZKP2).
//!
//! Proving is expensive (K=11..13); run with `--release`.

// Each includer uses part of this.
#![allow(dead_code)]

use vote_commitment_tree::MemoryTreeServer;
use voting_circuits::{
    delegation::{
        build_delegation_bundle, create_delegation_proof, DelegationBundle, ImtProvider,
        Instance as DelegationInstance, RealNoteInput, SpacedLeafImtProvider,
    },
    ff::{Field, PrimeField},
    group::{Curve, Group},
    rand::{rngs::OsRng, Rng},
    vote_proof::{build_vote_proof_from_delegation, VoteProofBundle},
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
    pasta_curves::pallas,
};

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

/// A wallet whose one note of `value` is delegated to a voting hotkey in a fresh round.
pub struct Voter {
    pub hotkey: SpendingKey,
    pub value: u64,
    pub round: pallas::Base,
    pub van_comm_rand: pallas::Base,
    pub nc_root: pallas::Base,
    pub imt_root: pallas::Base,
}

/// A voter, and the delegation circuit and public inputs for ZKP1.
pub fn delegation(value: u64) -> (Voter, DelegationBundle) {
    let mut rng = OsRng;
    // The wallet's account, and the voting hotkey its weight is delegated to.
    let wallet = SpendingKey::from_bytes([7; 32]).expect("spending key");
    let wallet_fvk = FullViewingKey::from(&wallet);
    let hotkey = SpendingKey::from_bytes([9; 32]).expect("spending key");
    let hotkey_address = FullViewingKey::from(&hotkey).address_at(0u32, Scope::External);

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
    let bundle = build_delegation_bundle(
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
    let voter = Voter {
        hotkey,
        value,
        round,
        van_comm_rand,
        nc_root,
        imt_root: imt.root(),
    };
    (voter, bundle)
}

/// ZKP1 over `bundle`: the proof, and its public inputs.
pub fn prove_delegation(bundle: DelegationBundle) -> (Vec<u8>, DelegationInstance) {
    let instance = bundle.instance.clone();
    let proof = create_delegation_proof(bundle.circuit, &instance).expect("delegation proof");
    (proof, instance)
}

/// A vote chain's vote commitment tree holding only `van_comm`, checkpointed at height 1.
pub fn vote_tree(van_comm: pallas::Base) -> (MemoryTreeServer, u64) {
    let mut tree = MemoryTreeServer::empty();
    let position = tree.append(van_comm).expect("append the VAN");
    tree.checkpoint(1).expect("checkpoint");
    (tree, position)
}

/// ZKP2: `voter`'s vote for option 1 on proposal 1, from the VAN at `position` in
/// `tree`, encrypted to a fresh election key (returned with the proof).
pub fn prove_vote(
    voter: &Voter,
    tree: &MemoryTreeServer,
    position: u64,
) -> (VoteProofBundle, pallas::Affine) {
    let mut rng = OsRng;
    let path = tree.path(position, 1).expect("the VAN's path");
    let auth_path: [pallas::Base; VOTE_COMM_TREE_DEPTH] = path.auth_path().map(|node| node.inner());
    let ea_pk = (pallas::Point::generator() * pallas::Scalar::random(&mut rng)).to_affine();
    let vote = build_vote_proof_from_delegation(
        &voter.hotkey,
        0,
        voter.value,
        voter.van_comm_rand,
        voter.round,
        auth_path,
        u32::try_from(position).expect("position"),
        1,
        1,
        1,
        ea_pk,
        pallas::Scalar::random(&mut rng),
        MAX_PROPOSAL_AUTHORITY,
        false,
    )
    .expect("vote proof");
    (vote, ea_pk)
}
