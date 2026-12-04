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

/// #427: the pipeline's wallet readers keep temporary data in memory, as the owner's
/// connection does, so an encrypted wallet's sorts never spill to plaintext files.
#[test]
fn wallet_readers_keep_temporary_data_in_memory() {
    let root = scratch("reader-temp");
    let generation = open_wallet(&root);
    let source = zcashjs_bindings_core::wallet::reader_source(generation).unwrap();
    let temp: u32 = source
        .connection()
        .unwrap()
        .query_row("PRAGMA temp_store", [], |r| r.get(0))
        .unwrap();
    assert_eq!(temp, 2);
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

const MNEMONIC: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const OTHER_ROUND: &str = "1111111111111111111111111111111111111111111111111111111111111111";

/// A signer for `mnemonic`'s account `index`, bound to it in `generation`: the
/// token and the account's id.
fn bound_signer(generation: u32, operation: &str, input: &str) -> (u32, String) {
    let created: serde_json::Value = serde_json::from_str(
        &zcashjs_bindings_core::api::signer_create_account(
            generation,
            operation,
            input,
            MNEMONIC.as_bytes().to_vec(),
            Vec::new(),
        )
        .unwrap(),
    )
    .unwrap();
    let token = created["signerToken"].as_u64().unwrap() as u32;
    let account = created["account"]["id"].as_str().unwrap().to_string();
    zcashjs_bindings_core::api::signer_bind(token, generation, &account).unwrap();
    (token, account)
}

#[test]
fn the_derived_hotkey_is_recovered_from_the_mnemonic_on_a_fresh_wallet() {
    let first = scratch("derive-first");
    let generation = open_wallet(&first);
    let import = |index: u32| format!(r#"{{"accountIndex":{index},"birthday":"fullScan"}}"#);
    let (token, account) = bound_signer(generation, "account_import_hd", &import(0));
    let derive = |token, generation, account: &str, round: &str| {
        session::derive_hotkey(token, generation, account, "regtest", round)
    };
    let (secret, address) = derive(token, generation, &account, ROUND_ID).unwrap();
    assert_eq!((secret.len(), address.len()), (64, 43));
    // A valid zcash_voting hotkey whose address is the one reported.
    let restored =
        zcash_voting::VotingHotkey::from_stored_secret(&secret, zcash_voting::Network::Regtest)
            .unwrap();
    assert_eq!(
        restored.raw_orchard_address().as_slice(),
        address.as_slice()
    );
    // Deterministic: the same account and round give the same key.
    assert_eq!(
        *derive(token, generation, &account, ROUND_ID).unwrap().0,
        *secret
    );
    // Another round, or another account of the same mnemonic, gives an unrelated key.
    assert_ne!(
        *derive(token, generation, &account, OTHER_ROUND).unwrap().0,
        *secret
    );
    let (token_1, account_1) = bound_signer(generation, "account_import_hd", &import(1));
    assert_ne!(
        *derive(token_1, generation, &account_1, ROUND_ID).unwrap().0,
        *secret
    );

    // A new install: a fresh wallet restored from the mnemonic derives the same hotkey.
    let second = scratch("derive-second");
    let restored_generation = open_wallet(&second);
    let (_, restored_account) = bound_signer(restored_generation, "account_import_hd", &import(0));
    let (restored_token, _) = bound_signer(
        restored_generation,
        "account_restore_signer",
        &serde_json::json!({ "accountId": restored_account }).to_string(),
    );
    let (again, again_address) = derive(
        restored_token,
        restored_generation,
        &restored_account,
        ROUND_ID,
    )
    .unwrap();
    assert_eq!(*again, *secret);
    assert_eq!(again_address, address);

    // Only a signer bound to the account, and only a round id.
    assert_eq!(
        derive(token, restored_generation, &account, ROUND_ID).unwrap_err(),
        "SIGNER_REQUIRED"
    );
    assert_eq!(
        derive(token + 1000, generation, &account, ROUND_ID).unwrap_err(),
        "STALE_HANDLE"
    );
    for round in [&ROUND_ID[1..], &ROUND_ID.to_uppercase(), "zz"] {
        assert_eq!(
            derive(token, generation, &account, round).unwrap_err(),
            "INVALID_ARGUMENT"
        );
    }
    assert_eq!(
        session::derive_hotkey(token, generation, &account, "nonsense", ROUND_ID).unwrap_err(),
        "INVALID_ARGUMENT"
    );
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    zcashjs_bindings_core::api::storage_close(restored_generation).unwrap();
    std::fs::remove_dir_all(&first).unwrap();
    std::fs::remove_dir_all(&second).unwrap();
}

/// The derivation is pinned: a change would strand every round an app started
/// with a cached or derived hotkey (#347).
#[test]
fn the_derived_hotkey_is_pinned() {
    let root = scratch("derive-pinned");
    let generation = open_wallet(&root);
    let (token, account) = bound_signer(
        generation,
        "account_import_hd",
        r#"{"accountIndex":0,"birthday":"fullScan"}"#,
    );
    let (secret, _) =
        session::derive_hotkey(token, generation, &account, "regtest", ROUND_ID).unwrap();
    assert_eq!(hex::encode(&*secret), PINNED);
    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}
/// Reproduced independently of this code: ZIP-32 Orchard derivation of m/32'/1'/0' from the
/// BIP-39 seed of `MNEMONIC`, then BLAKE2b-512 keyed with that spending key, personalized
/// "ZcashJS_VotingHK", over 0x01 || 0x07 || "regtest" || the round id (Python's hashlib).
const PINNED: &str = "143dd8f2929e98832a06b8c4d1fbad6be6fb1957a417472ea8c53d4993a9a69acb8d80228b71b02ac034a85a53e975919a97c2f24dae41c4d89d2b94c839a253";
