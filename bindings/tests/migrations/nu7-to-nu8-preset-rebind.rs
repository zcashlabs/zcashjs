// A wallet stored under the built-in zcash-js-network/2 preset reopens under the
// zcash-js-network/3 preset of the same genesis through an explicit, one-way marker
// rebind. Unrelated schedules, other genesis hashes and reopening with the old bytes
// afterwards still fail NETWORK_MISMATCH.
const MAIN_V2: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405}"#;
const TEST_V2: &str = r#"{"encoding":"test","Overwinter":207500,"Sapling":280000,"Blossom":584000,"Heartwood":903800,"Canopy":1028500,"Nu5":1842420,"Nu6":2976000,"Nu6_1":3536500,"Nu6_2":4052000,"Nu6_3":4134000,"Nu7":4465026}"#;

fn genesis(display: &str) -> Vec<u8> {
    let mut bytes = hex::decode(display).unwrap();
    bytes.reverse();
    bytes
}

fn crosses(v2: &str, nu8: &str, display_genesis: &str) {
    let v3 = v2.replace('}', &format!(",\"Nu8\":{nu8}}}"));
    let genesis = genesis(display_genesis);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-{}.db", uuid::Uuid::new_v4());
    let open = |format: &str, bytes: &str, genesis: &[u8]| {
        crate::wallet::initialize_path(&path, format, bytes.as_bytes(), genesis)
    };

    // Phase 1: a wallet created under the /2 preset.
    let g = open("zcash-js-network/2", v2, &genesis).unwrap();
    crate::wallet::storage_close(g).unwrap();

    // Phase 2: rebind is refused for another genesis or an unrelated schedule, and a
    // refused open leaves the stored marker untouched.
    let mut other = genesis.clone();
    other[0] ^= 1;
    assert_eq!(
        open("zcash-js-network/3", &v3, &other).unwrap_err(),
        "NETWORK_MISMATCH"
    );
    // A valid schedule (heights non-decreasing) that is not the preset: an invalid
    // document is INVALID_ARGUMENT before any stored binding is compared.
    let unrelated = v2.replace('}', ",\"Nu8\":4000000000}");
    assert_eq!(
        open("zcash-js-network/3", &unrelated, &genesis).unwrap_err(),
        "NETWORK_MISMATCH"
    );
    let g = open("zcash-js-network/2", v2, &genesis).unwrap();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v2.as_bytes());
    crate::wallet::storage_close(g).unwrap();

    // Phase 3: the exact /3 preset rebinds, and stays bound across reopen.
    for _ in 0..2 {
        let g = open("zcash-js-network/3", &v3, &genesis).unwrap();
        assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
        crate::wallet::storage_close(g).unwrap();
    }

    // Phase 4: the rebind is one-way.
    assert_eq!(
        open("zcash-js-network/2", v2, &genesis).unwrap_err(),
        "NETWORK_MISMATCH"
    );
}

#[test]
fn mainnet_v2_preset_wallet_reopens_under_v3_preset() {
    crosses(
        MAIN_V2,
        "null",
        "00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08",
    );
}

#[test]
fn testnet_v2_preset_wallet_reopens_under_v3_preset() {
    crosses(
        TEST_V2,
        "4726000",
        "05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38",
    );
}

use serde_json::{Value, json};

const TEST_GENESIS: &str = "05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38";
const MAIN_GENESIS: &str = "00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08";
const WORDS: &[u8] = b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const NU7_BRANCH_ID: u32 = 0x7719_0ad9;

fn v3(v2: &str, nu8: &str) -> String {
    v2.replace('}', &format!(",\"Nu8\":{nu8}}}"))
}

fn checkpoint(parameters: &str, display_genesis: &str, network: &str, first: u32) -> Value {
    use prost::Message;
    let state = zcash_client_backend::proto::service::TreeState {
        network: network.into(),
        height: u64::from(first - 1),
        hash: "07".repeat(32),
        time: 1,
        sapling_tree: "000000".into(),
        orchard_tree: "000000".into(),
        ironwood_tree: "000000".into(),
    };
    json!({"parameters":hex::encode(parameters),"genesis":hex::encode(genesis(display_genesis)),
        "firstScanHeight":first,"priorTreeState":hex::encode(state.encode_to_vec()),"source":"checkpoint"})
}

fn viewing_key(parameters: &str, seed: u8) -> String {
    let p = crate::Document::parse(parameters.as_bytes()).unwrap();
    zcash_keys::keys::UnifiedSpendingKey::from_seed(&p, &[seed; 32], zip32::AccountId::ZERO)
        .unwrap()
        .to_unified_full_viewing_key()
        .encode(&p)
        .unwrap()
}

fn stored_birthday_parameters(path: &str) -> Vec<String> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let mut statement = conn
        .prepare(
            "SELECT json_extract(metadata,'$.birthday.parameters') FROM ext_viewing_accounts ORDER BY rowid",
        )
        .unwrap();
    statement
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|r| String::from_utf8(hex::decode(r.unwrap()).unwrap()).unwrap())
        .collect()
}

// Accounts onboarded under the /2 preset keep onboarding working after the rebind: every
// later onboarding revalidates each stored birthday against the bound document (#454 B1).
fn onboards_after_rebind(v2: &str, nu8: &str, display_genesis: &str, network: &str, first: u32) {
    let v3 = v3(v2, nu8);
    let genesis = genesis(display_genesis);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-onboard-{}.db", uuid::Uuid::new_v4());
    let open = |bytes: &str, format: &str| {
        crate::wallet::initialize_path(&path, format, bytes.as_bytes(), &genesis)
    };
    let g = open(v2, "zcash-js-network/2").unwrap();
    let first_account = super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(v2, 10),"birthday":checkpoint(v2, display_genesis, network, first)}),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();

    let g = open(&v3, "zcash-js-network/3").unwrap();
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(&v3, 11),"birthday":checkpoint(&v3, display_genesis, network, first + 1)}),
    )
    .unwrap();
    let accounts = super::call(g, "account_list", json!({})).unwrap();
    assert_eq!(accounts.as_array().unwrap().len(), 2, "{accounts}");
    assert!(
        accounts
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == first_account["id"])
    );
    crate::wallet::storage_close(g).unwrap();
    assert_eq!(stored_birthday_parameters(&path), [v3.clone(), v3]);
}

#[test]
fn testnet_v2_preset_accounts_onboard_after_rebind() {
    onboards_after_rebind(TEST_V2, "4726000", TEST_GENESIS, "test", 4_200_000);
}

#[test]
fn mainnet_v2_preset_accounts_onboard_after_rebind() {
    onboards_after_rebind(MAIN_V2, "null", MAIN_GENESIS, "main", 3_500_000);
}

// A stored birthday that is not exactly the old preset (here: tampered parameters) is never
// rewritten: the rebind is refused and the marker stays bound to /2.
#[test]
fn rebind_refuses_birthday_not_bound_to_old_preset() {
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-foreign-{}.db", uuid::Uuid::new_v4());
    let open = |bytes: &str, format: &str| {
        crate::wallet::initialize_path(&path, format, bytes.as_bytes(), &genesis)
    };
    let g = open(TEST_V2, "zcash-js-network/2").unwrap();
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(TEST_V2, 10),"birthday":checkpoint(TEST_V2, TEST_GENESIS, "test", 4_200_000)}),
    )
    .unwrap();
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(TEST_V2, 11),"birthday":checkpoint(TEST_V2, TEST_GENESIS, "test", 4_200_001)}),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();
    let foreign = TEST_V2.replace("4465026", "4465027");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE ext_viewing_accounts SET metadata=json_set(metadata,'$.birthday.parameters',?1) WHERE rowid=(SELECT MAX(rowid) FROM ext_viewing_accounts)",
            [hex::encode(&foreign)],
        )
        .unwrap();
    assert_eq!(
        open(&v3, "zcash-js-network/3").unwrap_err(),
        "NETWORK_MISMATCH"
    );
    // The first birthday's rewrite rolled back with the refused open: retrying is safe.
    assert_eq!(
        stored_birthday_parameters(&path),
        [TEST_V2.to_string(), foreign]
    );
    let g = open(TEST_V2, "zcash-js-network/2").unwrap();
    assert_eq!(
        crate::wallet::storage_binding(g).unwrap(),
        TEST_V2.as_bytes()
    );
    crate::wallet::storage_close(g).unwrap();
}

// A funded testnet wallet scanned to 4,725,999 under /2: its proposals target 4,726,000,
// which is NU7 under /2 and NU8 under /3.
struct Funded {
    path: String,
    account: Value,
    token: u32,
}

fn funded_testnet() -> (Funded, u32) {
    use prost::Message;
    use zcash_client_backend::proto::compact_formats::CompactBlock;
    use zcash_client_backend::proto::service::TreeState;
    const SHIFT: u64 = 4_725_999 - 40_000;
    let genesis = genesis(TEST_GENESIS);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-ops-{}.db", uuid::Uuid::new_v4());
    let g =
        crate::wallet::initialize_path(&path, "zcash-js-network/2", TEST_V2.as_bytes(), &genesis)
            .unwrap();
    let mut fixture = super::pczt_build::scan_fixture(true, false);
    let tree = TreeState::decode(
        &hex::decode(fixture["batches"][0]["priorTreeState"].as_str().unwrap()).unwrap()[..],
    )
    .unwrap();
    let tree = TreeState {
        network: "test".into(),
        height: tree.height + SHIFT,
        ..tree
    };
    fixture["batches"][0]["priorTreeState"] = json!(hex::encode(tree.encode_to_vec()));
    for block in fixture["batches"][0]["blocks"].as_array_mut().unwrap() {
        let mut b =
            CompactBlock::decode(&hex::decode(block.as_str().unwrap()).unwrap()[..]).unwrap();
        b.height += SHIFT;
        *block = json!(hex::encode(b.encode_to_vec()));
    }
    fixture["target"]["height"] = json!(4_725_999);
    let mut birthday = fixture["import"]["birthday"].clone();
    birthday["parameters"] = json!(hex::encode(TEST_V2));
    birthday["genesis"] = json!(hex::encode(&genesis));
    birthday["firstScanHeight"] = json!(4_725_998);
    birthday["priorTreeState"] = fixture["batches"][0]["priorTreeState"].clone();
    let imported: Value = serde_json::from_str(
        &crate::wallet::signer::signer_create_account(
            g,
            "account_import_hd",
            &json!({"accountIndex":0,"birthday":birthday}).to_string(),
            WORDS.to_vec(),
            vec![],
        )
        .unwrap(),
    )
    .unwrap();
    let scan = |op: &str, input: Value| -> Value {
        serde_json::from_str(&crate::wallet::scan::scan_call(g, op, &input.to_string()).unwrap())
            .unwrap()
    };
    let mut revision = scan("scan_plan", json!({"target":fixture["target"]}))["revision"].clone();
    for batch in fixture["batches"].as_array().unwrap() {
        let mut input = batch.clone();
        input["target"] = fixture["target"].clone();
        input["revision"] = revision;
        revision = scan("scan_ingest_batch", input)["revision"].clone();
    }
    let wallet = Funded {
        path,
        account: imported["account"]["id"].clone(),
        token: imported["signerToken"].as_u64().unwrap() as u32,
    };
    (wallet, g)
}

impl Funded {
    fn propose(&self, g: u32, spend: &str) -> Value {
        let to = super::call(
            g,
            "address_next",
            json!({"accountId":self.account,"request":{"format":"transparent"}}),
        )
        .unwrap()["address"]
            .clone();
        let state: Value =
            serde_json::from_str(&crate::wallet::sync::sync_call(g, "scan_state", "{}").unwrap())
                .unwrap();
        let input = json!({
            "accountId": self.account,
            "revision": state["revision"],
            "payments": [{"to": to, "amount": "10000"}],
            "policy": {
                "spendPools": [spend], "transparent": "disallow", "changePool": spend,
                "feeRule": "zip317-standard",
                "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},
                "expiry": {"kind": "offset", "blocks": 40}, "lockExpiryBlocks": 20
            }
        });
        serde_json::from_str(
            &crate::wallet::proposal::proposal_call(g, "proposal_create", &input.to_string())
                .unwrap(),
        )
        .unwrap()
    }
    fn build(&self, g: u32, plan: &Value) {
        crate::wallet::pczt_build::pczt_build_call(
            g,
            "pczt_build",
            &json!({"operationId":plan["operationId"],"proposalId":plan["proposalId"],
                "reviewCommitment":plan["reviewCommitment"]})
            .to_string(),
        )
        .unwrap();
    }
}

fn payment(g: u32, plan: &Value) -> Result<Value, String> {
    crate::wallet::payment::payment_call(
        g,
        "payment_get",
        &json!({"operationId":plan["operationId"]}).to_string(),
    )
    .map(|s| serde_json::from_str(&s).unwrap())
}

// Built work bound to the NU7 branch at a height the successor makes NU8 can never be valid
// and would no longer reconstruct after the rebind, so the rebind is refused (#454 B2): the
// marker is untouched and the wallet and its operations stay readable under /2.
#[test]
fn rebind_refuses_built_operation_targeting_successor_nu8() {
    let (w, g) = funded_testnet();
    let unbuilt = w.propose(g, "sapling");
    assert_eq!(unbuilt["targetHeight"], 4_726_000);
    assert_eq!(unbuilt["branchId"], NU7_BRANCH_ID);
    let built = w.propose(g, "ironwood");
    assert_eq!(built["branchId"], NU7_BRANCH_ID);
    w.build(g, &built);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let open = |bytes: &str, format: &str| {
        crate::wallet::initialize_path(&w.path, format, bytes.as_bytes(), &genesis)
    };
    assert_eq!(
        open(&v3, "zcash-js-network/3").unwrap_err(),
        "NETWORK_MISMATCH"
    );
    let g = open(TEST_V2, "zcash-js-network/2").unwrap();
    assert_eq!(
        crate::wallet::storage_binding(g).unwrap(),
        TEST_V2.as_bytes()
    );
    payment(g, &built).unwrap();
    assert_eq!(payment(g, &unbuilt).unwrap()["state"]["phase"], "proposed");
    crate::wallet::storage_close(g).unwrap();
}

// Any unresolved operation binds the old bytes, so the rebind is a recoverable refusal
// (#455 B2): the wallet stays usable under /2, and once the operation is abandoned there the
// successor open rebinds the marker and the account birthdays together.
#[test]
fn rebind_refusal_recovers_after_abandoning_the_operation() {
    let (w, g) = funded_testnet();
    let unbuilt = w.propose(g, "sapling");
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let open = |bytes: &str, format: &str| {
        crate::wallet::initialize_path(&w.path, format, bytes.as_bytes(), &genesis)
    };
    assert_eq!(
        open(&v3, "zcash-js-network/3").unwrap_err(),
        "NETWORK_MISMATCH"
    );
    assert_eq!(stored_birthday_parameters(&w.path), [TEST_V2]);
    let g = open(TEST_V2, "zcash-js-network/2").unwrap();
    assert_eq!(payment(g, &unbuilt).unwrap()["state"]["phase"], "proposed");
    crate::wallet::payment::payment_call(
        g,
        "payment_abandon",
        &json!({"operationId":unbuilt["operationId"]}).to_string(),
    )
    .unwrap();
    crate::wallet::storage_close(g).unwrap();
    let g = open(&v3, "zcash-js-network/3").unwrap();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    assert_eq!(
        super::call(g, "account_list", json!({}))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    crate::wallet::storage_close(g).unwrap();
    assert_eq!(stored_birthday_parameters(&w.path), [v3]);
}
