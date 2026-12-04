//! Voting storage, the app-owned hotkey, and delegation preparation reaching
//! zcash_voting through the open core wallet.
use zcashjs_bindings_voting::session;

const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;
const ROUND_ID: &str = "003ced6151e9b23903a55489724c2b7a8192f0e2fcaef8db5948cb7cf6c52f04";

fn scratch(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("zcashjs-voting-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn prepare_request(hotkey_secret: &[u8], account: &str) -> String {
    let tree_state = <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::encode_to_vec(
        &zcash_voting::backend::zcash_client_backend::proto::service::TreeState { network: "regtest".into(), height: 100, ..Default::default() },
    );
    serde_json::json!({
        "network": "regtest",
        "roundParams": { "vote_round_id": ROUND_ID, "snapshot_height": 100, "ea_pk": vec![1u8; 32], "nc_root": vec![0u8; 32], "nullifier_imt_root": vec![0u8; 32] },
        "roundName": "test",
        "anchorTreeState": hex::encode(tree_state),
        "accountUuid": account,
        "hotkeySecret": hex::encode(hotkey_secret),
        "bundleIndex": 0,
    })
    .to_string()
}

#[test]
fn the_hotkey_is_an_app_owned_secret_that_restores_the_same_key() {
    let (secret, address) = session::generate_hotkey("testnet").unwrap();
    assert_eq!((secret.len(), address.len()), (64, 43));
    let restored =
        zcash_voting::VotingHotkey::from_stored_secret(&secret, zcash_voting::Network::Testnet)
            .unwrap();
    assert_eq!(
        restored.raw_orchard_address().as_slice(),
        address.as_slice()
    );
    assert_ne!(
        session::generate_hotkey("testnet").unwrap().0,
        secret,
        "each hotkey is fresh"
    );
    assert_eq!(
        session::generate_hotkey("nonsense").unwrap_err(),
        "INVALID_ARGUMENT"
    );
}

/// The engine failures a host can act on carry a code of their own (#213, #300, #348);
/// any other keeps the engine's text.
#[test]
fn engine_failures_a_host_can_act_on_have_codes() {
    use zcash_voting::VotingError;
    let message = |m: &str| m.to_string();
    for (error, code) in [
        (
            VotingError::NoSpendableNotes { snapshot_height: 7 },
            Some("NOT_ELIGIBLE"),
        ),
        (
            VotingError::InvalidInput {
                message: message(
                    "wallet is not synced to voting snapshot height 7. Fully scanned height is 0.",
                ),
            },
            Some("SYNC_REQUIRED"),
        ),
        (
            VotingError::DbBusy {
                message: message("locked"),
            },
            Some("RETRY_LATER"),
        ),
        (
            VotingError::Busy {
                message: message("in use"),
            },
            Some("RETRY_LATER"),
        ),
        (
            VotingError::PirUnavailable {
                endpoint: None,
                http_status: Some(503),
                retryable: true,
                message: message("unavailable"),
            },
            Some("RETRY_LATER"),
        ),
        (
            VotingError::PirUnavailable {
                endpoint: None,
                http_status: None,
                retryable: false,
                message: message("bad layout"),
            },
            None,
        ),
        (
            VotingError::InvalidInput {
                message: message("bad"),
            },
            None,
        ),
        (
            VotingError::Storage {
                message: message("io"),
            },
            None,
        ),
    ] {
        let text = error.to_string();
        let coded = session::coded(error);
        match code {
            Some(code) => assert_eq!(coded, format!("{code}: {text}")),
            None => assert_eq!(coded, text),
        }
    }
}

#[test]
fn voting_databases_open_and_close_by_handle() {
    let root = scratch("db");
    let handle = session::open(root.join("voting.db").to_str().unwrap(), "wallet-1").unwrap();
    session::close(handle).unwrap();
    assert_eq!(session::close(handle).unwrap_err(), "STALE_HANDLE");
    assert_eq!(
        session::open(root.join("voting.db").to_str().unwrap(), "").unwrap_err(),
        "INVALID_ARGUMENT"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn delegation_preparation_runs_on_the_open_wallet() {
    zcashjs_bindings_core::host::install(&zcashjs_bindings_core::host::StdHost).unwrap();
    let root = scratch("prepare");
    let generation = zcashjs_bindings_core::api::storage_initialize_path(
        root.join("wallet.db").to_str().unwrap(),
        "zcash-js-network/1",
        PARAMS.as_bytes(),
        &[3u8; 32],
    )
    .unwrap();
    let database = session::open(root.join("voting.db").to_str().unwrap(), "wallet-1").unwrap();
    let (secret, _) = session::generate_hotkey("regtest").unwrap();
    let request = prepare_request(&secret, "00000000-0000-0000-0000-000000000000");
    assert_eq!(
        session::prepare_delegation(generation + 1000, database, &request).unwrap_err(),
        "STALE_HANDLE"
    );
    assert_eq!(
        session::prepare_delegation(generation, database + 1000, &request).unwrap_err(),
        "STALE_HANDLE"
    );
    assert_eq!(
        session::prepare_delegation(generation, database, "{}").unwrap_err(),
        "INVALID_ARGUMENT"
    );
    // zcash_voting reads the core wallet's scan state through the hook: a new
    // wallet is not scanned to the snapshot yet.
    let error = session::prepare_delegation(generation, database, &request).unwrap_err();
    assert!(
        error.starts_with("SYNC_REQUIRED: ")
            && error.contains("not synced to voting snapshot height 100"),
        "{error}"
    );
    session::close(database).unwrap();
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

fn open_wallet(root: &std::path::Path) -> u32 {
    zcashjs_bindings_core::host::install(&zcashjs_bindings_core::host::StdHost).unwrap();
    zcashjs_bindings_core::api::storage_initialize_path(
        root.join("wallet.db").to_str().unwrap(),
        "zcash-js-network/1",
        PARAMS.as_bytes(),
        &[3u8; 32],
    )
    .unwrap()
}

#[test]
fn the_pipeline_reads_the_open_wallet_from_another_thread() {
    use zcash_voting::backend::zcash_client_backend::data_api::WalletRead;
    use zcash_voting::delegation_pipeline::WalletDbOpener;
    let root = scratch("reader");
    let generation = open_wallet(&root);
    let opener = session::core_wallet(generation).unwrap();
    // zcash_voting opens wallet readers on its proving thread, where the
    // owner's domain is not visible: the opener must carry everything it needs.
    let accounts = std::thread::spawn(move || {
        opener
            .open_for_read()
            .unwrap()
            .get_account_ids()
            .unwrap()
            .len()
    })
    .join()
    .unwrap();
    assert_eq!(accounts, 0);
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn memory_wallets_have_no_file_for_the_pipeline_to_read() {
    zcashjs_bindings_core::host::install(&zcashjs_bindings_core::host::StdHost).unwrap();
    let generation = zcashjs_bindings_core::api::storage_initialize_path(
        ":memory:",
        "zcash-js-network/1",
        PARAMS.as_bytes(),
        &[3u8; 32],
    )
    .unwrap();
    assert_eq!(
        session::core_wallet(generation).err().unwrap(),
        "METHOD_NOT_SUPPORTED"
    );
    assert_eq!(
        session::core_wallet(generation + 1000).err().unwrap(),
        "STALE_HANDLE"
    );
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
}

#[test]
fn the_delegation_pipeline_binds_to_the_open_wallet() {
    let root = scratch("pipeline");
    let generation = open_wallet(&root);
    let database = session::open(root.join("voting.db").to_str().unwrap(), "wallet-1").unwrap();
    let tree_state = zcash_voting::backend::zcash_client_backend::proto::service::TreeState {
        network: "regtest".into(),
        height: 100,
        ..Default::default()
    };
    let params = zcash_voting::VotingRoundParams {
        vote_round_id: ROUND_ID.into(),
        snapshot_height: 100,
        ea_pk: vec![1; 32],
        nc_root: vec![0; 32],
        nullifier_imt_root: vec![0; 32],
    };
    let lwd = zcash_voting::delegate::DelegationLwdInputs::from_anchor_tree_state(
        zcash_voting::Network::Regtest,
        params,
        "test",
        &tree_state,
    )
    .unwrap();
    session::delegation_pipeline(
        generation,
        database,
        lwd,
        "00000000-0000-0000-0000-000000000000",
        None,
        None,
    )
    .unwrap();
    session::close(database).unwrap();
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn eligibility_and_bundle_setup_read_the_accounts_wallet_state() {
    let root = scratch("eligibility");
    let generation = open_wallet(&root);
    let mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
    let created: serde_json::Value = serde_json::from_str(
        &zcashjs_bindings_core::api::signer_create_account(
            generation,
            "account_import_hd",
            r#"{"accountIndex":0,"birthday":"fullScan","name":"voter"}"#,
            mnemonic.as_bytes().to_vec(),
            Vec::new(),
        )
        .unwrap(),
    )
    .unwrap();
    let account = created["account"]["id"].as_str().unwrap();
    let database = session::open(root.join("voting.db").to_str().unwrap(), "wallet-1").unwrap();
    let tree_state = <zcash_voting::backend::zcash_client_backend::proto::service::TreeState as prost::Message>::encode_to_vec(
        &zcash_voting::backend::zcash_client_backend::proto::service::TreeState { network: "regtest".into(), height: 100, ..Default::default() },
    );
    let request = serde_json::json!({
        "network": "regtest",
        "roundParams": { "vote_round_id": ROUND_ID, "snapshot_height": 100, "ea_pk": vec![1u8; 32], "nc_root": vec![0u8; 32], "nullifier_imt_root": vec![0u8; 32] },
        "roundName": "test", "anchorTreeState": hex::encode(tree_state), "accountUuid": account,
    })
    .to_string();
    for result in [
        session::eligibility(generation, database, &request),
        session::setup_bundles(generation, database, &request),
    ] {
        // A code of its own, so the host can sync and retry without matching text (#348).
        let error = result.unwrap_err();
        assert!(
            error.starts_with("SYNC_REQUIRED: ")
                && error.contains("not synced to voting snapshot height 100"),
            "{error}"
        );
    }
    assert_eq!(
        session::eligibility(generation, database, "{}").unwrap_err(),
        "INVALID_ARGUMENT"
    );
    session::close(database).unwrap();
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}
