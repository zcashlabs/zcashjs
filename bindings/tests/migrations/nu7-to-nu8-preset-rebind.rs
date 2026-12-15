// A wallet stored under the built-in zcash-js-network/2 preset reopens under the
// zcash-js-network/3 preset of the same genesis through an explicit, one-way marker
// rebind. Unrelated schedules, other genesis hashes and reopening with the old bytes
// afterwards still fail NETWORK_MISMATCH.
const MAIN_V2: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405}"#;
const TEST_V2: &str = r#"{"encoding":"test","Overwinter":207500,"Sapling":280000,"Blossom":584000,"Heartwood":903800,"Canopy":1028500,"Nu5":1842420,"Nu6":2976000,"Nu6_1":3536500,"Nu6_2":4052000,"Nu6_3":4134000,"Nu7":4465026}"#;

pub(super) fn genesis(display: &str) -> Vec<u8> {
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
        "3685000",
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

pub(super) fn checkpoint(
    parameters: &str,
    display_genesis: &str,
    network: &str,
    first: u32,
) -> Value {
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

pub(super) fn viewing_key(parameters: &str, seed: u8) -> String {
    let p = crate::Document::parse(parameters.as_bytes()).unwrap();
    zcash_keys::keys::UnifiedSpendingKey::from_seed(&p, &[seed; 32], zip32::AccountId::ZERO)
        .unwrap()
        .to_unified_full_viewing_key()
        .encode(&p)
        .unwrap()
}

pub(super) fn stored_birthday_parameters(path: &str) -> Vec<String> {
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
    onboards_after_rebind(MAIN_V2, "3685000", MAIN_GENESIS, "main", 3_500_000);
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
pub(super) struct Funded {
    pub(super) path: String,
    pub(super) account: Value,
    pub(super) token: u32,
    // The scanned tip for an endpoint fixture: its point, the note commitment trees after it
    // (hex, as a light server's TreeState carries them) and its encoded chain metadata.
    pub(super) tip: Value,
}

fn funded_testnet() -> (Funded, u32) {
    funded_testnet_at(4_725_999)
}

fn funded_testnet_at(tip: u64) -> (Funded, u32) {
    funded_at(&TESTNET_V2, tip)
}

/// A built-in preset document a funded fixture wallet is created under.
pub(super) struct Stored<'a> {
    pub(super) bytes: &'a str,
    pub(super) format: &'a str,
    pub(super) genesis: &'a str,
    /// The light server network name ("main" or "test").
    pub(super) network: &'a str,
}

const TESTNET_V2: Stored<'static> = Stored {
    bytes: TEST_V2,
    format: "zcash-js-network/2",
    genesis: TEST_GENESIS,
    network: "test",
};

/// A wallet created under `stored`, holding one HD account funded by notes scanned up to
/// `tip`, whose own blocks end at `tip`.
pub(super) fn funded_at(stored: &Stored, tip: u64) -> (Funded, u32) {
    use prost::Message;
    use zcash_client_backend::proto::compact_formats::CompactBlock;
    use zcash_client_backend::proto::service::TreeState;
    let shift: u64 = tip - 40_000;
    let genesis = genesis(stored.genesis);
    let root = std::env::var("WALLET_TEST_ROOT").unwrap();
    let path = format!("{root}/nu8-rebind-ops-{}.db", uuid::Uuid::new_v4());
    let g = crate::wallet::initialize_path(&path, stored.format, stored.bytes.as_bytes(), &genesis)
        .unwrap();
    let mut fixture = super::pczt_build::scan_fixture_with(stored.bytes.as_bytes(), true, false);
    let tree = TreeState::decode(
        &hex::decode(fixture["batches"][0]["priorTreeState"].as_str().unwrap()).unwrap()[..],
    )
    .unwrap();
    let tree = TreeState {
        network: stored.network.into(),
        height: tree.height + shift,
        ..tree
    };
    fixture["batches"][0]["priorTreeState"] = json!(hex::encode(tree.encode_to_vec()));
    for block in fixture["batches"][0]["blocks"].as_array_mut().unwrap() {
        let mut b =
            CompactBlock::decode(&hex::decode(block.as_str().unwrap()).unwrap()[..]).unwrap();
        b.height += shift;
        *block = json!(hex::encode(b.encode_to_vec()));
    }
    fixture["target"]["height"] = json!(tip);
    let mut birthday = fixture["import"]["birthday"].clone();
    birthday["parameters"] = json!(hex::encode(stored.bytes));
    birthday["genesis"] = json!(hex::encode(&genesis));
    birthday["firstScanHeight"] = json!(tip - 1);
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
    let tip_state = {
        use zcash_primitives::merkle_tree::{HashSer, write_commitment_tree};
        let mut sapling = tree.sapling_tree().unwrap();
        let mut orchard = tree.orchard_tree().unwrap();
        let mut ironwood = tree.ironwood_tree().unwrap();
        let mut last = None;
        for block in fixture["batches"][0]["blocks"].as_array().unwrap() {
            let b =
                CompactBlock::decode(&hex::decode(block.as_str().unwrap()).unwrap()[..]).unwrap();
            for tx in &b.vtx {
                for o in &tx.outputs {
                    sapling.append(HashSer::read(&o.cmu[..]).unwrap()).unwrap();
                }
                for a in &tx.actions {
                    orchard.append(HashSer::read(&a.cmx[..]).unwrap()).unwrap();
                }
                for a in &tx.ironwood_actions {
                    ironwood.append(HashSer::read(&a.cmx[..]).unwrap()).unwrap();
                }
            }
            last = Some(b);
        }
        let last = last.unwrap();
        assert_eq!(last.height, tip);
        let encode = |write: &dyn Fn(&mut Vec<u8>)| {
            let mut buf = vec![];
            write(&mut buf);
            hex::encode(buf)
        };
        json!({
            "height": tip,
            "hash": hex::encode(&last.hash),
            "time": last.time,
            "saplingTree": encode(&|b| write_commitment_tree(&sapling, b).unwrap()),
            "orchardTree": encode(&|b| write_commitment_tree(&orchard, b).unwrap()),
            "ironwoodTree": encode(&|b| write_commitment_tree(&ironwood, b).unwrap()),
            "chainMetadata": hex::encode(last.chain_metadata.unwrap().encode_to_vec()),
        })
    };
    let wallet = Funded {
        path,
        account: imported["account"]["id"].clone(),
        token: imported["signerToken"].as_u64().unwrap() as u32,
        tip: tip_state,
    };
    (wallet, g)
}

impl Funded {
    pub(super) fn propose(&self, g: u32, spend: &str) -> Value {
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
    pub(super) fn build(&self, g: u32, plan: &Value) {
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

pub(super) fn payment(g: u32, plan: &Value) -> Result<Value, String> {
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

// After recovery the same database opens under /3, reconciles its payments and keeps
// onboarding accounts (#455 B2).
fn reopens_under_v3_and_onboards(w: &Funded, plans: &[&Value]) {
    let v3 = v3(TEST_V2, "4726000");
    let g = crate::wallet::initialize_path(
        &w.path,
        "zcash-js-network/3",
        v3.as_bytes(),
        &genesis(TEST_GENESIS),
    )
    .unwrap();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    for plan in plans {
        crate::wallet::payment::payment_call(
            g,
            "payment_reconcile",
            &json!({"operationId":plan["operationId"],"wallTimeMs":9_000_000}).to_string(),
        )
        .expect("reconcile");
        assert_eq!(
            payment(g, plan).expect("get")["state"]["phase"],
            "abandoned"
        );
    }
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(&v3, 12),"birthday":checkpoint(&v3, TEST_GENESIS, "test", 4_200_000)}),
    )
    .unwrap();
    let accounts = super::call(g, "account_list", json!({})).unwrap();
    assert_eq!(accounts.as_array().unwrap().len(), 2, "{accounts}");
    assert!(
        accounts
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == w.account)
    );
    crate::wallet::storage_close(g).unwrap();
}

pub(super) fn abandon(g: u32, plan: &Value, confirm: Option<bool>) -> Result<Value, String> {
    let mut input = json!({"operationId":plan["operationId"]});
    if let Some(confirm) = confirm {
        input["confirmNoExternalSignature"] = json!(confirm);
    }
    crate::wallet::payment::payment_call(g, "payment_abandon", &input.to_string())
        .map(|s| serde_json::from_str(&s).unwrap())
}

pub(super) fn retained_rows(path: &str, operation: &Value) -> Vec<i64> {
    let conn = rusqlite::Connection::open(path).unwrap();
    let raw = hex::decode(operation.as_str().unwrap()).unwrap();
    [
        "ext_wallet_pczt",
        "ext_wallet_finalized",
        "ext_wallet_attempts",
    ]
    .iter()
    .map(|t| {
        conn.query_row(
            &format!("SELECT count(*) FROM {t} WHERE operation=?1"),
            [&raw],
            |r| r.get(0),
        )
        .unwrap()
    })
    .collect()
}

// A PCZT built under /2 for a height /3 makes NU8 can never mine on the successor branch.
// It is abandonable under /2 only with the caller's confirmation that it was never signed
// elsewhere; the retained PCZT stays as evidence, and the upgrade then proceeds.
#[test]
fn rebind_recovers_from_built_pczt_crossing_nu8_after_confirmed_abandon() {
    let (w, g) = funded_testnet();
    let built = w.propose(g, "ironwood");
    assert_eq!(built["targetHeight"], 4_726_000);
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
        abandon(g, &built, None).unwrap_err(),
        "CONFIRMATION_REQUIRED"
    );
    assert_eq!(
        abandon(g, &built, Some(false)).unwrap_err(),
        "CONFIRMATION_REQUIRED"
    );
    let before = retained_rows(&w.path, &built["operationId"]);
    assert_eq!(
        abandon(g, &built, Some(true)).unwrap()["state"]["phase"],
        "abandoned"
    );
    assert_eq!(retained_rows(&w.path, &built["operationId"]), before);
    crate::wallet::storage_close(g).unwrap();
    reopens_under_v3_and_onboards(&w, &[&built]);
}

// A built PCZT that targets a height still NU7 under /3 can still mine: it stays
// unabandonable, confirmation or not.
#[test]
fn built_pczt_below_successor_nu8_stays_unabandonable() {
    let (w, g) = funded_testnet_at(4_700_000);
    let built = w.propose(g, "ironwood");
    w.build(g, &built);
    assert_eq!(
        abandon(g, &built, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
}

// A signed, submitted ordinary transaction that expired unmined: once the wallet's own tip
// passes its expiry by the rewind window (payment::lapsed) it can never mine, is
// abandonable without confirmation, and the upgrade proceeds. Signed bytes and the attempt
// history are kept; before the window passes it stays unabandonable.
// A funded /2 testnet wallet at `tip` holding one signed, finalized ordinary payment whose
// broadcast attempt started (submission uncertain).
fn finalized_submission(tip: u32) -> (Funded, u32, Value, Value) {
    finalized_submission_on(&TESTNET_V2, tip)
}

/// [`finalized_submission`] for a wallet created under `stored`.
pub(super) fn finalized_submission_on(stored: &Stored, tip: u32) -> (Funded, u32, Value, Value) {
    let (w, g) = funded_at(stored, u64::from(tip));
    let plan = w.propose(g, "sapling");
    let (finalized, _) = finalize_and_submit(&w, g, stored, &plan, tip);
    (w, g, plan, finalized)
}

/// Builds, signs, proves and finalizes `plan` (a one-step Sapling proposal of `w` at `tip`),
/// observes it unmined at `tip`, and starts one explicit broadcast attempt, which records the
/// submission consent. Returns the finalized transaction and the started attempt.
pub(super) fn finalize_and_submit(
    w: &Funded,
    g: u32,
    stored: &Stored,
    plan: &Value,
    tip: u32,
) -> (Value, Value) {
    let id = plan["operationId"].as_str().unwrap();
    let root = std::env::var("PCZT_PROVING_PARAMETERS").unwrap();
    let spend = std::fs::read(format!("{root}/sapling-spend.params")).unwrap();
    let output = std::fs::read(format!("{root}/sapling-output.params")).unwrap();
    let original: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_build_call(
            g,
            "pczt_build",
            &json!({"operationId":plan["operationId"],"proposalId":plan["proposalId"],
                "reviewCommitment":plan["reviewCommitment"]})
            .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    let signed = crate::wallet::signer::signer_authorize(
        w.token,
        stored.bytes.as_bytes(),
        &genesis(stored.genesis),
        plan["targetHeight"].as_u64().unwrap() as u32,
        plan["branchId"].as_u64().unwrap() as u32,
        &hex::decode(original["bytes"].as_str().unwrap()).unwrap(),
        4194304,
    )
    .unwrap();
    let retained: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_import_call(g, id, &signed, 4194304).unwrap(),
    )
    .unwrap();
    let proven: Value = serde_json::from_str(
        &crate::wallet::pczt_prove::pczt_prove_call(
            g,
            id,
            retained["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        )
        .unwrap(),
    )
    .unwrap();
    let finalized: Value = serde_json::from_str(
        &crate::wallet::pczt_finalize::pczt_finalize_call(
            g,
            id,
            proven["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        )
        .unwrap(),
    )
    .unwrap();
    let call = |command: &str, input: Value| -> Value {
        serde_json::from_str(
            &crate::wallet::payment::payment_call(g, command, &input.to_string()).unwrap(),
        )
        .unwrap()
    };
    let tip_hash = {
        let conn = rusqlite::Connection::open(&w.path).unwrap();
        let mut h: Vec<u8> = conn
            .query_row("SELECT hash FROM blocks WHERE height=?1", [tip], |r| {
                r.get(0)
            })
            .unwrap();
        h.reverse();
        hex::encode(h)
    };
    let observed = call(
        "payment_observe",
        json!({"operationId":id,"stepIndex":0,"wallTimeMs":1000,
        "observation":{"sourceId":"fixture","observedAt":"2026-09-13T00:00:00.000Z","txid":finalized["txid"],
        "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":tip_hash},"priorInclusion":null}}),
    );
    let begun = call(
        "payment_attempt_begin",
        json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
        "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":1000,
        "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}),
    );
    (finalized, begun)
}

// A dormant /2 wallet closed at 4,700,000 holding a signed, submitted payment whose
// settlement window (expiry + 1,000) ends before activation: its own stale tip can never lapse
// it, and no /2 wallet syncs past activation (first-release finding 1). The /3 open admits it
// unresolved with no database change beforehand; signed bytes and the attempt are kept, it
// stays unabandonable until the successor's chain passes the window, its NU7 bytes are never
// submitted at a post-activation height, and it then retires.
fn dormant_finalized_payment(v1: bool) {
    let (w, g, plan, finalized) = finalized_submission(4_700_000);
    let id = plan["operationId"].as_str().unwrap().to_string();
    let expiry = payment(g, &plan).unwrap()["state"]["steps"][0]["expiry"]["height"]
        .as_u64()
        .unwrap() as u32;
    assert!(u64::from(expiry) + 1000 < 4_726_000);
    let bytes = |g| {
        serde_json::from_str::<Value>(&crate::wallet::pczt_finalize::finalized_get(g, &id).unwrap())
            .unwrap()["transactions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["txid"].clone(),
                    t["bytes"].clone(),
                    t["exactBytesSha256"].clone(),
                )
            })
            .collect::<Vec<_>>()
    };
    let signed = bytes(g);
    let before = retained_rows(&w.path, &plan["operationId"]);
    assert_eq!(before[1..], [1, 1]);
    // The predecessor's stale tip cannot retire it, confirmation or not.
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    if v1 {
        super::operations::to_v1(&rusqlite::Connection::open(&w.path).unwrap());
    }
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let open = || {
        crate::wallet::initialize_path(&w.path, "zcash-js-network/3", v3.as_bytes(), &genesis)
            .unwrap()
    };
    let g = open();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    let accounts = super::call(g, "account_list", json!({})).unwrap();
    assert!(
        accounts
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == w.account)
    );
    let reconcile = |g| {
        crate::wallet::payment::payment_call(
            g,
            "payment_reconcile",
            &json!({"operationId":id,"wallTimeMs":9_000_000}).to_string(),
        )
        .unwrap()
    };
    reconcile(g);
    let state = payment(g, &plan).unwrap();
    assert_eq!(state["state"]["phase"], "observing", "{state}");
    assert_eq!(
        state["state"]["steps"][0]["attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(bytes(g), signed);
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    // The successor's tip passes expiry but stays inside the settlement window (which ends
    // before activation): the signed bytes are refused for submission, and the payment is
    // still not abandonable.
    sync_tip(&w.path, 4_700_000, expiry + 999);
    let g = open();
    reconcile(g);
    let hash = {
        let conn = rusqlite::Connection::open(&w.path).unwrap();
        let mut h: Vec<u8> = conn
            .query_row("SELECT hash FROM blocks WHERE height=4700000", [], |r| {
                r.get(0)
            })
            .unwrap();
        h.reverse();
        hex::encode(h)
    };
    let observed: Value = serde_json::from_str(
        &crate::wallet::payment::payment_call(g, "payment_observe", &json!({"operationId":id,"stepIndex":0,"wallTimeMs":9_000_001,
            "observation":{"sourceId":"fixture","observedAt":"2026-09-14T00:00:00.000Z","txid":finalized["txid"],
            "state":"notSeen","inclusion":null,"tip":{"height":4_700_000,"hash":hash},"priorInclusion":null}}).to_string())
        .unwrap(),
    )
    .unwrap();
    let begin = crate::wallet::payment::payment_call(g, "payment_attempt_begin", &json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
        "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":9_000_002,
        "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}).to_string());
    assert!(
        matches!(
            begin.as_ref().map_err(String::as_str),
            Err("PAYMENT_BLOCKED" | "TRANSACTION_EXPIRED" | "RECOVERY_REQUIRED")
        ),
        "obsolete bytes admitted for submission: {begin:?}"
    );
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    sync_tip(&w.path, 4_700_000, 4_727_000.max(expiry + 1000));
    let g = open();
    reconcile(g);
    assert_eq!(
        abandon(g, &plan, None).unwrap()["state"]["phase"],
        "abandoned"
    );
    assert_eq!(bytes(g), signed, "signed bytes unchanged across the rebind");
    assert_eq!(
        payment(g, &plan).unwrap()["state"]["steps"][0]["attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    crate::wallet::storage_close(g).unwrap();
    assert_eq!(
        retained_rows(&w.path, &plan["operationId"])[1..],
        before[1..]
    );
}

#[test]
fn rebind_admits_dormant_finalized_payment_settling_before_activation() {
    dormant_finalized_payment(false);
}

#[test]
fn rebind_admits_dormant_finalized_payment_settling_before_activation_from_v1_tables() {
    dormant_finalized_payment(true);
}

// A dormant /2 wallet holding an unsigned PCZT built for a pre-activation height: there is no
// finalized byte, and the confirmed NU8-target abandonment does not apply. Its branch is the
// same under /3, so the /3 open admits it unresolved; like any stored artifact it may have
// been signed elsewhere, so it retires only once the successor's chain passes its expiry by
// the rewind window (payment::lapsed), never on a caller's confirmation.
fn dormant_unfinished_artifact(v1: bool) {
    let (w, g) = funded_testnet_at(4_700_000);
    let built = w.propose(g, "ironwood");
    assert!(built["targetHeight"].as_u64().unwrap() < 4_726_000);
    w.build(g, &built);
    let expiry = payment(g, &built).unwrap()["state"]["steps"][0]["expiry"]["height"]
        .as_u64()
        .unwrap() as u32;
    assert!(expiry != 0);
    let before = retained_rows(&w.path, &built["operationId"]);
    assert_eq!(before, [1, 0, 0]);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    if v1 {
        super::operations::to_v1(&rusqlite::Connection::open(&w.path).unwrap());
    }
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let open = || {
        crate::wallet::initialize_path(&w.path, "zcash-js-network/3", v3.as_bytes(), &genesis)
            .unwrap()
    };
    let g = open();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    let accounts = super::call(g, "account_list", json!({})).unwrap();
    assert!(
        accounts
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == w.account)
    );
    let state = payment(g, &built).unwrap();
    assert_ne!(state["state"]["phase"], "abandoned", "{state}");
    // Bound to the old document, it is never extended under the successor.
    let rebuild = crate::wallet::pczt_build::pczt_build_call(
        g,
        "pczt_build",
        &json!({"operationId":built["operationId"],"proposalId":built["proposalId"],
            "reviewCommitment":built["reviewCommitment"]})
        .to_string(),
    );
    assert!(rebuild.is_err(), "{rebuild:?}");
    assert_eq!(
        abandon(g, &built, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    sync_tip(&w.path, 4_700_000, expiry + 999);
    let g = open();
    assert_eq!(
        abandon(g, &built, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    sync_tip(&w.path, 4_700_000, 4_727_000.max(expiry + 1000));
    let g = open();
    assert_eq!(
        abandon(g, &built, None).unwrap()["state"]["phase"],
        "abandoned"
    );
    crate::wallet::storage_close(g).unwrap();
    assert_eq!(retained_rows(&w.path, &built["operationId"]), before);
}

#[test]
fn rebind_admits_dormant_unsigned_pczt_below_activation() {
    dormant_unfinished_artifact(false);
}

#[test]
fn rebind_admits_dormant_unsigned_pczt_below_activation_from_v1_tables() {
    dormant_unfinished_artifact(true);
}

// Raises the wallet's synced chain tip (scan queue) to `tip` without blocks.
pub(super) fn sync_tip(path: &str, from: u32, tip: u32) {
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute("DELETE FROM scan_queue", []).unwrap();
    conn.execute(
        "INSERT INTO scan_queue(block_range_start,block_range_end,priority) VALUES(?1,?2,10)",
        [from + 1, tip + 1],
    )
    .unwrap();
}

// A finalized, submitted payment whose settlement window crosses NU8 can never lapse under
// /2 (no /2 wallet syncs past activation). Its signed bytes are retained, so the rebind
// admits it unresolved (#455 B2): under /3 it reconciles, keeps its bytes and attempt
// history, still cannot be abandoned, and lapses once /3 syncs past expiry + window.
fn finalized_payment_crosses_activation(tip: u32, v1: bool) {
    let (w, g, plan, finalized) = finalized_submission(tip);
    let id = plan["operationId"].as_str().unwrap().to_string();
    let expiry = payment(g, &plan).unwrap()["state"]["steps"][0]["expiry"]["height"]
        .as_u64()
        .unwrap() as u32;
    assert!(expiry + 1000 >= 4_726_000);
    let bytes = |g| {
        serde_json::from_str::<Value>(&crate::wallet::pczt_finalize::finalized_get(g, &id).unwrap())
            .unwrap()["transactions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["txid"].clone(),
                    t["bytes"].clone(),
                    t["exactBytesSha256"].clone(),
                )
            })
            .collect::<Vec<_>>()
    };
    let signed = bytes(g);
    assert_eq!(signed[0].0, finalized["txid"]);
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
    if v1 {
        // A predecessor wallet still holding the v1 operation tables: the rebind preflight
        // runs before the operation upgrade.
        super::operations::to_v1(&rusqlite::Connection::open(&w.path).unwrap());
    }
    let v3 = v3(TEST_V2, "4726000");
    let genesis = genesis(TEST_GENESIS);
    let g = crate::wallet::initialize_path(&w.path, "zcash-js-network/3", v3.as_bytes(), &genesis)
        .unwrap();
    assert_eq!(crate::wallet::storage_binding(g).unwrap(), v3.as_bytes());
    let reconcile = |g| {
        crate::wallet::payment::payment_call(
            g,
            "payment_reconcile",
            &json!({"operationId":id,"wallTimeMs":9_000_000}).to_string(),
        )
        .unwrap()
    };
    reconcile(g);
    let state = payment(g, &plan).unwrap();
    assert_eq!(state["state"]["phase"], "observing", "{state}");
    let attempts = state["state"]["steps"][0]["attempts"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(attempts.len(), 1);
    assert_eq!(
        attempts[0]["outcome"], "unknown",
        "submission stays uncertain"
    );
    assert_eq!(bytes(g), signed);
    if tip + 1 >= 4_726_000 {
        // NU7 bytes are never submitted at a height /3 makes NU8.
        let call = |command: &str, input: Value| {
            crate::wallet::payment::payment_call(g, command, &input.to_string())
                .map(|s| serde_json::from_str::<Value>(&s).unwrap())
        };
        let hash = {
            let conn = rusqlite::Connection::open(&w.path).unwrap();
            let mut h: Vec<u8> = conn
                .query_row("SELECT hash FROM blocks WHERE height=?1", [tip], |r| {
                    r.get(0)
                })
                .unwrap();
            h.reverse();
            hex::encode(h)
        };
        let observed = call("payment_observe", json!({"operationId":id,"stepIndex":0,"wallTimeMs":9_000_001,
            "observation":{"sourceId":"fixture","observedAt":"2026-09-14T00:00:00.000Z","txid":finalized["txid"],
            "state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":hash},"priorInclusion":null}}))
        .unwrap();
        assert_eq!(
            call("payment_attempt_begin", json!({"operationId":id,"stepIndex":0,"sourceId":"fixture",
                "routeBinding":"01".repeat(32),"mode":"explicit","origin":"broadcast","wallTimeMs":9_000_002,
                "monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152}))
            .unwrap_err(),
            "PAYMENT_BLOCKED"
        );
    }
    // Inside the window it cannot be abandoned under /3 either.
    assert_eq!(
        abandon(g, &plan, Some(true)).unwrap_err(),
        "ROLE_PRECONDITION"
    );
    crate::wallet::storage_close(g).unwrap();
    sync_tip(&w.path, tip, expiry + 1000);
    let g = crate::wallet::initialize_path(&w.path, "zcash-js-network/3", v3.as_bytes(), &genesis)
        .unwrap();
    reconcile(g);
    assert_eq!(
        abandon(g, &plan, None).unwrap()["state"]["phase"],
        "abandoned"
    );
    assert_eq!(bytes(g), signed);
    let state = payment(g, &plan).unwrap();
    assert_eq!(
        state["state"]["steps"][0]["attempts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    super::call(
        g,
        "account_import",
        json!({"viewingKey":viewing_key(&v3, 12),"birthday":checkpoint(&v3, TEST_GENESIS, "test", 4_200_000)}),
    )
    .unwrap();
    let accounts = super::call(g, "account_list", json!({})).unwrap();
    assert_eq!(accounts.as_array().unwrap().len(), 2, "{accounts}");
    crate::wallet::storage_close(g).unwrap();
}

// Target 4,725,501: the same consensus branch under both documents.
#[test]
fn rebind_admits_finalized_payment_whose_window_crosses_activation() {
    finalized_payment_crosses_activation(4_725_500, false);
}

// Target 4,726,000: NU7 bytes at a height /3 makes NU8. They read as signed under /3 and
// are never submitted there.
#[test]
fn rebind_admits_finalized_nu7_bytes_at_the_activation_height() {
    finalized_payment_crosses_activation(4_725_999, false);
}

// Both boundary targets from a predecessor wallet with v1 operation tables (#455 B2).
#[test]
fn rebind_admits_finalized_payment_whose_window_crosses_activation_from_v1_tables() {
    finalized_payment_crosses_activation(4_725_500, true);
}

#[test]
fn rebind_admits_finalized_nu7_bytes_at_the_activation_height_from_v1_tables() {
    finalized_payment_crosses_activation(4_725_999, true);
}

// Writes the dormant /2 testnet wallets for the JS endpoint test
// (tests/wallet/dormant-upgrade-sync.test.js) under DORMANT_FIXTURE_DIR: one directory per
// case holding `wallet.db` (node-filesystem layout), and `<case>.json` describing it.
#[test]
#[ignore = "writes fixtures for tests/wallet/dormant-upgrade-sync.test.js"]
fn generate_dormant_upgrade_fixtures() {
    let out = std::path::PathBuf::from(std::env::var("DORMANT_FIXTURE_DIR").unwrap());
    for (name, finalized, v1) in [
        ("finalized", true, false),
        ("finalized-v1", true, true),
        ("unsigned", false, false),
        ("unsigned-v1", false, true),
    ] {
        let (w, g, plan) = if finalized {
            let (w, g, plan, _) = finalized_submission(4_700_000);
            (w, g, plan)
        } else {
            let (w, g) = funded_testnet_at(4_700_000);
            let plan = w.propose(g, "ironwood");
            w.build(g, &plan);
            (w, g, plan)
        };
        let state = payment(g, &plan).unwrap();
        let expiry = state["state"]["steps"][0]["expiry"]["height"].clone();
        let transactions = if finalized {
            serde_json::from_str::<Value>(
                &crate::wallet::pczt_finalize::finalized_get(
                    g,
                    plan["operationId"].as_str().unwrap(),
                )
                .unwrap(),
            )
            .unwrap()["transactions"]
                .clone()
        } else {
            json!([])
        };
        crate::wallet::storage_close(g).unwrap();
        crate::wallet::signer::signer_release(w.token).unwrap();
        if v1 {
            super::operations::to_v1(&rusqlite::Connection::open(&w.path).unwrap());
        }
        let dir = out.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(&w.path, dir.join("wallet.db")).unwrap();
        std::fs::write(
            out.join(format!("{name}.json")),
            json!({"accountId":w.account,"operationId":plan["operationId"],"expiry":expiry,
                "phase":state["state"]["phase"],"transactions":transactions,"tip":w.tip})
            .to_string(),
        )
        .unwrap();
    }
}
