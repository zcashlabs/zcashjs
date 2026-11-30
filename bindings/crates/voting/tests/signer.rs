//! Delegation signatures from the core signer authority, verified against the
//! account's own Orchard key read back from the wallet.
use zcash_voting::backend::orchard::{
    keys::{FullViewingKey, SpendValidatingKey},
    primitives::redpallas::{Signature, SpendAuth, SpendAuthRandomizer},
};
use zcash_voting::backend::zcash_client_backend::data_api::{Account, WalletRead};
use zcash_voting::delegate::DelegationSigningRequest;
use zcash_voting::delegation_pipeline::WalletDbOpener;
use zcashjs_bindings_voting::{session, signer};

const PARAMS: &str = r#"{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}"#;
const MNEMONIC: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

#[test]
fn delegation_signatures_verify_under_the_accounts_randomized_key() {
    zcashjs_bindings_core::host::install(&zcashjs_bindings_core::host::StdHost).unwrap();
    let root = std::env::temp_dir().join(format!("zcashjs-voting-signer-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let generation = zcashjs_bindings_core::api::storage_initialize_path(
        root.join("wallet.db").to_str().unwrap(),
        "zcash-js-network/1",
        PARAMS.as_bytes(),
        &[3u8; 32],
    )
    .unwrap();
    let created: serde_json::Value = serde_json::from_str(
        &zcashjs_bindings_core::api::signer_create_account(
            generation,
            "account_import_hd",
            r#"{"accountIndex":0,"birthday":"fullScan","name":"voter"}"#,
            MNEMONIC.as_bytes().to_vec(),
            Vec::new(),
        )
        .unwrap(),
    )
    .unwrap();
    let token = created["signerToken"].as_u64().unwrap() as u32;
    let account_id = created["account"]["id"].as_str().unwrap().to_string();
    let account_index = created["account"]["accountIndex"].as_u64().unwrap() as u32;

    let request = |account_index| DelegationSigningRequest {
        account_index,
        network: zcash_voting::Network::Regtest,
        seed_fingerprint: [0; 32],
        sighash: [9; 32],
        alpha: [1; 32],
    };
    // Unbound authorities are refused.
    assert_eq!(
        signer::sign_request(
            token,
            generation,
            &account_id,
            "regtest",
            request(account_index)
        )
        .unwrap_err(),
        "SIGNER_REQUIRED"
    );
    zcashjs_bindings_core::api::signer_bind(token, generation, &account_id).unwrap();
    let signature = signer::sign_request(
        token,
        generation,
        &account_id,
        "regtest",
        request(account_index),
    )
    .unwrap();
    // A request for another account or network is refused.
    assert!(signer::sign_request(
        token,
        generation,
        &account_id,
        "regtest",
        request(account_index + 1)
    )
    .is_err());
    assert!(signer::sign_request(
        token,
        generation,
        &account_id,
        "testnet",
        request(account_index)
    )
    .is_err());

    // Verify against the account's Orchard key, read back through the wallet reader.
    let uuid = zcash_voting::backend::zcash_client_sqlite::AccountUuid::from_uuid(
        account_id.parse().unwrap(),
    );
    let reader = session::core_wallet(generation)
        .unwrap()
        .open_for_read()
        .unwrap();
    let fvk: FullViewingKey = reader
        .get_account(uuid)
        .unwrap()
        .unwrap()
        .ufvk()
        .unwrap()
        .orchard()
        .unwrap()
        .clone();
    let randomizer = Option::from(SpendAuthRandomizer::from_bytes([1; 32])).unwrap();
    let key = SpendValidatingKey::from(fvk).randomize(&randomizer);
    key.verify(&[9; 32], &Signature::<SpendAuth>::from(signature))
        .expect("signature verifies under the randomized account key");
    assert!(
        key.verify(&[8; 32], &Signature::<SpendAuth>::from(signature))
            .is_err(),
        "a different sighash must not verify"
    );

    zcashjs_bindings_core::api::storage_close(generation).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}
