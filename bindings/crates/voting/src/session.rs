//! Voting state the engine keeps beside the open wallet: `zcash_voting`'s own
//! database (separate from the wallet's) and the delegation bundles prepared on
//! it, whose keys never leave the engine.
//!
//! Handles are per owner thread, like the core wallet's generations.

use std::{cell::RefCell, collections::BTreeMap, sync::Arc};

use zcashjs_bindings_core::wallet::{
    reader_source, ReaderClock, ReaderConnection, ReaderParams, ReaderRng, ReaderSource,
};

use zcash_voting::{
    backend::zcash_client_sqlite::WalletDb,
    delegate::DelegationLwdInputs,
    delegation_pipeline::{DelegationPipeline, WalletDbOpener},
    prelude::{
        prepare_delegation_bundle, recoverable_bundle_policy_v1, PrepareDelegationBundleParams,
        PreparedDelegationBundle, VotingDb,
    },
    Network, VotingError, VotingErrorKind, VotingHotkey, VotingRoundParams,
};

#[derive(Default)]
struct Domain {
    next: u32,
    databases: BTreeMap<u32, Arc<VotingDb>>,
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
    let database = VotingDb::open(path).map_err(coded)?;
    database.set_wallet_id(wallet_id);
    DOMAIN.with(|d| {
        let mut d = d.borrow_mut();
        let handle = issue(&mut d);
        d.databases.insert(handle, Arc::new(database));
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
    Ok((
        hotkey.stored_secret().to_vec(),
        hotkey.raw_orchard_address().to_vec(),
    ))
}

/// The recoverable voting hotkey of bound account `account_id` for round
/// `round_id` (64 lowercase hex digits), from core signer `token` (#347): its
/// 64-byte secret, the same on every device for the same mnemonic, account and
/// round, and its Orchard address. See `voting_hotkey_seed` in the core for
/// the derivation.
pub fn derive_hotkey(
    token: u32,
    generation: u32,
    account_id: &str,
    network_name: &str,
    round_id: &str,
) -> Result<(zeroize::Zeroizing<Vec<u8>>, Vec<u8>), String> {
    let network = network(network_name)?;
    let round: [u8; 32] = (round_id.len() == 64
        && round_id
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')))
    .then(|| hex::decode(round_id).ok()?.try_into().ok())
    .flatten()
    .ok_or("INVALID_ARGUMENT")?;
    let seed = zcashjs_bindings_core::wallet::signer::voting_hotkey_seed(
        token,
        generation,
        account_id,
        network_name,
        &round,
    )?;
    let hotkey = VotingHotkey::from_stored_secret(seed.as_slice(), network).map_err(coded)?;
    Ok((
        zeroize::Zeroizing::new(hotkey.stored_secret().to_vec()),
        hotkey.raw_orchard_address().to_vec(),
    ))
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
pub fn prepare_delegation(
    generation: u32,
    database: u32,
    request: &str,
) -> Result<(u32, String), String> {
    let request: PrepareRequest = serde_json::from_str(request).map_err(|_| "INVALID_ARGUMENT")?;
    let network = network(&request.network)?;
    let tree_state_bytes =
        hex::decode(&request.anchor_tree_state).map_err(|_| "INVALID_ARGUMENT")?;
    let anchor_tree_state =
        <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::decode(
            tree_state_bytes.as_slice(),
        )
        .map_err(|_| "INVALID_ARGUMENT")?;
    let secret = zeroize::Zeroizing::new(
        hex::decode(&request.hotkey_secret).map_err(|_| "INVALID_ARGUMENT")?,
    );
    let hotkey = VotingHotkey::from_stored_secret(&secret, network).map_err(|e| e.to_string())?;
    let lwd = DelegationLwdInputs::from_anchor_tree_state(
        network,
        request.round_params,
        &request.round_name,
        &anchor_tree_state,
    )
    .map_err(|e| e.to_string())?;
    let prepared = DOMAIN.with(|d| {
        let d = d.borrow();
        let voting_db = d
            .databases
            .get(&database)
            .ok_or_else(|| "STALE_HANDLE".to_string())?;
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
            .map_err(coded)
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

/// `zcash_voting`'s delegation pipeline reads the wallet through owned,
/// thread-safe handles on its proving thread: read-only connections to the
/// open wallet's file, opened through the core host.
pub struct CoreWallet(ReaderSource);

impl WalletDbOpener for CoreWallet {
    type Conn = ReaderConnection;
    type Params = ReaderParams;
    type Clock = ReaderClock;
    type Rng = ReaderRng;

    fn open_for_read(
        &self,
    ) -> Result<WalletDb<ReaderConnection, ReaderParams, ReaderClock, ReaderRng>, VotingError> {
        self.0
            .open()
            .map_err(|message| VotingError::Internal { message })
    }
}

/// The opener for the open wallet `generation`, captured on the owner thread.
pub fn core_wallet(generation: u32) -> Result<CoreWallet, String> {
    reader_source(generation).map(CoreWallet)
}

/// A delegation pipeline over the open wallet `generation` and the voting
/// database `database`, for the round driver.
pub fn delegation_pipeline(
    generation: u32,
    database: u32,
    lwd: DelegationLwdInputs,
    account_uuid: &str,
    hotkey: Option<VotingHotkey>,
    session: Option<&str>,
) -> Result<DelegationPipeline<CoreWallet>, String> {
    let voting_db = DOMAIN
        .with(|d| d.borrow().databases.get(&database).cloned())
        .ok_or("STALE_HANDLE")?;
    DelegationPipeline::new(
        voting_db,
        core_wallet(generation)?,
        lwd,
        account_uuid,
        hotkey,
        recoverable_bundle_policy_v1(),
        session,
    )
    .map_err(coded)
}

/// What the host supplies to bind the delegation pipeline to a round.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PipelineRequest {
    pub network: String,
    pub round_params: VotingRoundParams,
    pub round_name: String,
    /// The `TreeState` protobuf at the snapshot height, hex.
    pub anchor_tree_state: String,
    pub account_uuid: String,
    /// The app's stored hotkey secret, hex; needed from delegation on.
    #[serde(default)]
    pub hotkey_secret: Option<String>,
}

fn pipeline(
    generation: u32,
    database: u32,
    request: &str,
) -> Result<DelegationPipeline<CoreWallet>, String> {
    let request: PipelineRequest = serde_json::from_str(request).map_err(|_| "INVALID_ARGUMENT")?;
    let network = network(&request.network)?;
    let tree_state_bytes =
        hex::decode(&request.anchor_tree_state).map_err(|_| "INVALID_ARGUMENT")?;
    let anchor_tree_state =
        <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::decode(
            tree_state_bytes.as_slice(),
        )
        .map_err(|_| "INVALID_ARGUMENT")?;
    let hotkey = match &request.hotkey_secret {
        Some(secret) => {
            let secret =
                zeroize::Zeroizing::new(hex::decode(secret).map_err(|_| "INVALID_ARGUMENT")?);
            Some(VotingHotkey::from_stored_secret(&secret, network).map_err(|e| e.to_string())?)
        }
        None => None,
    };
    let lwd = DelegationLwdInputs::from_anchor_tree_state(
        network,
        request.round_params,
        &request.round_name,
        &anchor_tree_state,
    )
    .map_err(|e| e.to_string())?;
    delegation_pipeline(
        generation,
        database,
        lwd,
        &request.account_uuid,
        hotkey,
        None,
    )
}

/// `zcash_voting`'s text for a wallet scanned short of the round's snapshot
/// height, an `InvalidInput` with no kind of its own (`selection.rs`; pinned by
/// a test so an upstream rewording is caught).
const NOT_SYNCED: &str = "wallet is not synced to voting snapshot height";

/// An engine failure as the host's error, so the host need not match message
/// text (#213, #300, #348):
/// - `NOT_ELIGIBLE: <detail>`: an account with no spendable notes at the
///   snapshot, or whose notes do not reach the minimum voting weight;
/// - `SYNC_REQUIRED: <detail>`: the wallet is not scanned to the snapshot;
/// - `RETRY_LATER: <detail>`: what `zcash_voting` itself calls retryable (the
///   voting state or database busy, a PIR server briefly unavailable);
/// - the engine's text otherwise.
pub fn coded(error: VotingError) -> String {
    match error.kind() {
        VotingErrorKind::NoSpendableNotes | VotingErrorKind::InsufficientEligibility => {
            format!("NOT_ELIGIBLE: {error}")
        }
        VotingErrorKind::InvalidInput if error.to_string().contains(NOT_SYNCED) => {
            format!("SYNC_REQUIRED: {error}")
        }
        _ if error.retryable() => format!("RETRY_LATER: {error}"),
        _ => error.to_string(),
    }
}

/// Whether the account can vote in the round, without persisting anything.
pub fn eligibility(generation: u32, database: u32, request: &str) -> Result<String, String> {
    let report = pipeline(generation, database, request)?
        .eligibility()
        .map_err(coded)?;
    Ok(serde_json::json!({
        "distinctNotes": report.eligibility.distinct_note_count,
        "eligibleWeightZatoshi": report.eligibility.eligible_weight,
        "eligible": report.eligibility.is_eligible(),
        "skippedSuffixBundles": report.skipped_suffix_bundles,
        "skippedSuffixNotes": report.skipped_suffix_notes,
        "skippedSuffixValueZatoshi": report.skipped_suffix_value_zatoshi,
    })
    .to_string())
}

/// Creates or validates the round's delegation bundles from the account's
/// eligible notes at the snapshot (the driver's `needs_bundle_setup`).
pub fn setup_bundles(generation: u32, database: u32, request: &str) -> Result<String, String> {
    let layout = pipeline(generation, database, request)?
        .setup_bundles()
        .map_err(coded)?;
    serde_json::to_string(&layout).map_err(|e| e.to_string())
}

/// The voting database behind `handle`, shared with the round driver.
pub fn database(handle: u32) -> Result<Arc<VotingDb>, String> {
    DOMAIN
        .with(|d| d.borrow().databases.get(&handle).cloned())
        .ok_or_else(|| "STALE_HANDLE".to_string())
}

/// The round driver's delegation inputs: a pipeline over the open wallet
/// `generation` and voting database `database`, the signer bound to the
/// account, and the PIR fleet over `route`.
#[allow(clippy::too_many_arguments)]
pub fn delegation_step_inputs<R: zcash_voting::RouteHttp>(
    generation: u32,
    database: u32,
    network_name: &str,
    round_params: VotingRoundParams,
    round_name: &str,
    anchor_tree_state: &str,
    account_uuid: &str,
    signer_token: u32,
    hotkey_secret: Option<&[u8]>,
    config: &zcash_voting::config::ResolvedVotingConfig,
    route: Arc<R>,
) -> Result<zcash_voting::vote_work::DelegationStepInputs, String> {
    let network = network(network_name)?;
    let tree_state = <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::decode(
        hex::decode(anchor_tree_state).map_err(|_| "INVALID_ARGUMENT")?.as_slice(),
    )
    .map_err(|_| "INVALID_ARGUMENT")?;
    let lwd =
        DelegationLwdInputs::from_anchor_tree_state(network, round_params, round_name, &tree_state)
            .map_err(|e| e.to_string())?;
    let hotkey = hotkey_secret
        .map(|s| VotingHotkey::from_stored_secret(s, network))
        .transpose()
        .map_err(|e| e.to_string())?;
    Ok(zcash_voting::vote_work::DelegationStepInputs {
        driver: Arc::new(delegation_pipeline(
            generation,
            database,
            lwd,
            account_uuid,
            hotkey,
            None,
        )?),
        signer: crate::signer::delegation_signer(
            signer_token,
            generation,
            account_uuid,
            network_name,
        )?,
        pir: Arc::new(crate::route::pir_fleet(config, route).map_err(|e| e.to_string())?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_that_cannot_vote_is_not_eligible_by_code() {
        assert_eq!(
            coded(VotingError::NoSpendableNotes { snapshot_height: 7 }),
            "NOT_ELIGIBLE: no spendable voting notes at snapshot height 7"
        );
        let short = VotingError::InsufficientEligibility {
            required_weight_zatoshi: 12_500_000,
            selected_weight_zatoshi: 30,
            snapshot_height: Some(7),
            bundle_note_slots: 5,
            selected_notes: 2,
        };
        assert!(coded(short).starts_with("NOT_ELIGIBLE: minimum voting eligibility"));
        let other = VotingError::Internal {
            message: "boom".into(),
        };
        assert_eq!(coded(other), "Internal error: boom");
    }

    #[test]
    fn an_unsynced_wallet_and_retryable_failures_have_codes_of_their_own() {
        let unsynced = VotingError::InvalidInput {
            message:
                "wallet is not synced to voting snapshot height 4245460. Fully scanned height is 0."
                    .into(),
        };
        assert!(coded(unsynced).starts_with("SYNC_REQUIRED: Invalid input: wallet is not synced"));
        let other_input = VotingError::InvalidInput {
            message: "bad".into(),
        };
        assert_eq!(coded(other_input), "Invalid input: bad");
        for retryable in [
            VotingError::DbBusy {
                message: "database is locked".into(),
            },
            VotingError::Busy {
                message: "bundle locked".into(),
            },
            VotingError::PirUnavailable {
                endpoint: None,
                http_status: Some(503),
                retryable: true,
                message: "unavailable".into(),
            },
        ] {
            assert!(coded(retryable).starts_with("RETRY_LATER: "));
        }
        let permanent = VotingError::PirUnavailable {
            endpoint: None,
            http_status: None,
            retryable: false,
            message: "bad layout".into(),
        };
        assert!(!coded(permanent).starts_with("RETRY_LATER"));
    }
}
