//! Voting state the engine keeps beside the open wallet: `zcash_voting`'s own
//! database (separate from the wallet's) and the delegation bundles prepared on
//! it, whose keys never leave the engine.
//!
//! Handles are per owner thread, like the core wallet's generations.

use std::{cell::RefCell, collections::BTreeMap};

use zcash_voting::{
    prelude::{
        prepare_delegation_bundle, recoverable_bundle_policy_v1, PrepareDelegationBundleParams,
        PreparedDelegationBundle, VotingDb,
    },
    delegate::DelegationLwdInputs,
    Network, VotingHotkey, VotingRoundParams,
};

#[derive(Default)]
struct Domain {
    next: u32,
    databases: BTreeMap<u32, VotingDb>,
    bundles: BTreeMap<u32, (u32, PreparedDelegationBundle)>,
}

thread_local! { static DOMAIN: RefCell<Domain> = RefCell::new(Domain::default()); }

fn issue(domain: &mut Domain) -> u32 {
    domain.next = domain.next.wrapping_add(1).max(1);
    domain.next
}

/// Parses the network names zcash.js uses.
pub fn network(name: &str) -> Result<Network, String> {
    match name {
        "mainnet" => Ok(Network::Mainnet),
        "testnet" => Ok(Network::Testnet),
        "regtest" => Ok(Network::Regtest),
        _ => Err("INVALID_ARGUMENT".into()),
    }
}

/// Opens (creating if needed) the voting database at `path`, scoped to
/// `wallet_id` (one database can hold several wallets' voting state), and
/// returns its handle. `zcash_voting` panics on an unscoped database, so the
/// scope is set here, before any operation can reach it.
pub fn open(path: &str, wallet_id: &str) -> Result<u32, String> {
    if wallet_id.is_empty() {
        return Err("INVALID_ARGUMENT".into());
    }
    let database = VotingDb::open(path).map_err(|e| e.to_string())?;
    database.set_wallet_id(wallet_id);
    DOMAIN.with(|d| {
        let mut d = d.borrow_mut();
        let handle = issue(&mut d);
        d.databases.insert(handle, database);
        Ok(handle)
    })
}

/// Closes a voting database and drops the bundles prepared on it.
pub fn close(handle: u32) -> Result<(), String> {
    DOMAIN.with(|d| {
        let mut d = d.borrow_mut();
        d.databases.remove(&handle).ok_or("STALE_HANDLE")?;
        d.bundles.retain(|_, (database, _)| *database != handle);
        Ok(())
    })
}

/// A new random voting hotkey: the 64-byte secret the app keeps in secure
/// storage (as it keeps a mnemonic) and passes back for each operation, and
/// the hotkey's Orchard address.
pub fn generate_hotkey(network_name: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    let hotkey = zcash_voting::hotkey::generate_random_voting_hotkey(network(network_name)?)
        .map_err(|e| e.to_string())?;
    Ok((hotkey.stored_secret().to_vec(), hotkey.raw_orchard_address().to_vec()))
}

/// What the host supplies to prepare one delegation bundle.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareRequest {
    pub network: String,
    pub round_params: VotingRoundParams,
    pub round_name: String,
    /// The `TreeState` protobuf at the round's snapshot height, hex, from the
    /// host's light client.
    pub anchor_tree_state: String,
    pub account_uuid: String,
    /// The app's stored hotkey secret, hex.
    pub hotkey_secret: String,
    pub bundle_index: u32,
    #[serde(default)]
    pub session: Option<String>,
}

/// Prepares one delegation bundle on the open wallet `generation` and the
/// voting database `database`, keeping the bundle (and its delegation keys)
/// in the engine. Returns the bundle's handle and a JSON summary.
pub fn prepare_delegation(generation: u32, database: u32, request: &str) -> Result<(u32, String), String> {
    let request: PrepareRequest = serde_json::from_str(request).map_err(|_| "INVALID_ARGUMENT")?;
    let network = network(&request.network)?;
    let tree_state_bytes = hex::decode(&request.anchor_tree_state).map_err(|_| "INVALID_ARGUMENT")?;
    let anchor_tree_state =
        <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::decode(
            tree_state_bytes.as_slice(),
        )
        .map_err(|_| "INVALID_ARGUMENT")?;
    let secret = zeroize::Zeroizing::new(hex::decode(&request.hotkey_secret).map_err(|_| "INVALID_ARGUMENT")?);
    let hotkey = VotingHotkey::from_stored_secret(&secret, network).map_err(|e| e.to_string())?;
    let lwd = DelegationLwdInputs::from_anchor_tree_state(network, request.round_params, &request.round_name, &anchor_tree_state)
        .map_err(|e| e.to_string())?;
    let prepared = DOMAIN.with(|d| {
        let d = d.borrow();
        let voting_db = d.databases.get(&database).ok_or_else(|| "STALE_HANDLE".to_string())?;
        zcashjs_bindings_core::wallet::with_wallet(generation, |wallet| {
            prepare_delegation_bundle(
                voting_db,
                wallet,
                PrepareDelegationBundleParams {
                    lwd,
                    session_json: request.session.as_deref(),
                    account_uuid: &request.account_uuid,
                    voting_hotkey: &hotkey,
                    bundle_index: request.bundle_index,
                    bundle_policy: recoverable_bundle_policy_v1(),
                },
            )
            .map_err(|e| e.to_string())
        })?
    })?;
    let summary = serde_json::json!({
        "roundId": prepared.round_id,
        "bundleIndex": prepared.bundle_index,
        "notes": prepared.bundle_note_infos.len(),
    })
    .to_string();
    DOMAIN.with(|d| {
        let mut d = d.borrow_mut();
        let handle = issue(&mut d);
        d.bundles.insert(handle, (database, prepared));
        Ok((handle, summary))
    })
}
