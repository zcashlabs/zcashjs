use super::{PARAMS, call, pczt_build, policy_rows};
use prost::Message;
use serde_json::{Value, json};

// Synthetic regtest schedule: NU7 is active from just after NU6.3, so the scanned
// fixture (heights 39999..40000) is NU7, and NU8 activates two blocks later.
const NU7_ACTIVATION_HEIGHT: u32 = 110;
const NU8_ACTIVATION_HEIGHT: u32 = 40_002;
const BEFORE_BRANCH_ID: u32 = 0x7719_0ad9; // NU7
const AFTER_BRANCH_ID: u32 = 0x42e1_3092; // NU8
const BEFORE_TARGET_HEIGHT: u32 = NU8_ACTIVATION_HEIGHT - 1;
const AFTER_TARGET_HEIGHT: u32 = NU8_ACTIVATION_HEIGHT + 1;
const FORMAT: &str = "zcash-js-network/3";
const WORDS: &[u8] = b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

fn parameters() -> Vec<u8> {
    std::str::from_utf8(PARAMS)
        .unwrap()
        .replace(
            '}',
            &format!(",\"Nu7\":{NU7_ACTIVATION_HEIGHT},\"Nu8\":{NU8_ACTIVATION_HEIGHT}}}"),
        )
        .into_bytes()
}

struct Wallet {
    path: String,
    parameters: Vec<u8>,
    fixture: Value,
    account: Value,
    token: u32,
}

impl Wallet {
    // One network document and database, funded by real encrypted compact outputs:
    // Sapling 50000, Orchard 60000 and Ironwood 60000 at height 39999.
    fn funded(name: &str) -> (Self, u32) {
        let parameters = parameters();
        let root = std::env::var("WALLET_TEST_ROOT").unwrap();
        let path = format!("{root}/{name}-{}.db", uuid::Uuid::new_v4());
        let g = crate::wallet::initialize_path(&path, FORMAT, &parameters, &[3; 32]).unwrap();
        let mut fixture = pczt_build::scan_fixture(true, false);
        fixture["import"]["birthday"]["parameters"] = json!(hex::encode(&parameters));
        let imported: Value = serde_json::from_str(
            &crate::wallet::signer::signer_create_account(
                g,
                "account_import_hd",
                &json!({"accountIndex":0,"birthday":fixture["import"]["birthday"]}).to_string(),
                WORDS.to_vec(),
                vec![],
            )
            .unwrap(),
        )
        .unwrap();
        let wallet = Wallet {
            path,
            parameters,
            account: imported["account"]["id"].clone(),
            token: imported["signerToken"].as_u64().unwrap() as u32,
            fixture,
        };
        wallet.scan(g, &wallet.fixture);
        (wallet, g)
    }
    fn open(&self) -> u32 {
        crate::wallet::initialize_path(&self.path, FORMAT, &self.parameters, &[3; 32]).unwrap()
    }
    fn sync(&self, g: u32, op: &str, input: Value) -> Value {
        serde_json::from_str(&crate::wallet::sync::sync_call(g, op, &input.to_string()).unwrap())
            .unwrap()
    }
    fn scan(&self, g: u32, fixture: &Value) {
        let scan = |op: &str, input: Value| -> Value {
            serde_json::from_str(
                &crate::wallet::scan::scan_call(g, op, &input.to_string()).unwrap(),
            )
            .unwrap()
        };
        let mut revision =
            scan("scan_plan", json!({"target":fixture["target"]}))["revision"].clone();
        for batch in fixture["batches"].as_array().unwrap() {
            let mut input = batch.clone();
            input["target"] = fixture["target"].clone();
            input["revision"] = revision;
            revision = scan("scan_ingest_batch", input)["revision"].clone();
        }
    }
    // The same chain extended through NU8 activation (empty synthetic blocks).
    fn upgraded(&self) -> Value {
        use zcash_client_backend::proto::compact_formats::CompactBlock;
        let mut upgraded = self.fixture.clone();
        let blocks = upgraded["batches"][0]["blocks"].as_array_mut().unwrap();
        let mut last = CompactBlock::decode(
            &hex::decode(blocks.last().unwrap().as_str().unwrap()).unwrap()[..],
        )
        .unwrap();
        for height in u64::from(BEFORE_TARGET_HEIGHT)..=u64::from(NU8_ACTIVATION_HEIGHT) {
            let next = CompactBlock {
                height,
                hash: vec![(height - 39990) as u8; 32],
                prev_hash: last.hash.clone(),
                time: last.time + 1,
                chain_metadata: last.chain_metadata,
                ..Default::default()
            };
            blocks.push(json!(hex::encode(next.encode_to_vec())));
            last = next;
        }
        upgraded["target"] = json!({"height":last.height,"hash":hex::encode(last.hash)});
        upgraded
    }
    fn balance(&self, g: u32) -> Value {
        call(
            g,
            "account_balance",
            json!({
                "accountId": self.account,
                "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false}
            }),
        )
        .unwrap()["amounts"]
            .clone()
    }
    fn address(&self, g: u32, request: Value) -> Value {
        call(
            g,
            "address_next",
            json!({"accountId":self.account,"request":request}),
        )
        .unwrap()["address"]
            .clone()
    }
    fn sapling_address(&self, g: u32) -> Value {
        self.address(
            g,
            json!({"format":"unified","transparent":"omit","sapling":"require","ironwood":"omit"}),
        )
    }
    fn ironwood_address(&self, g: u32) -> Value {
        self.address(
            g,
            json!({"format":"unified","transparent":"omit","sapling":"omit","ironwood":"require"}),
        )
    }
    fn transparent_address(&self, g: u32) -> Value {
        self.address(g, json!({"format":"transparent"}))
    }
    fn propose(
        &self,
        g: u32,
        to: &Value,
        spend: &str,
        change: &str,
    ) -> std::result::Result<Value, String> {
        let input = json!({
            "accountId": self.account,
            "revision": self.sync(g, "scan_state", json!({}))["revision"],
            "payments": [{"to": to, "amount": "10000"}],
            "policy": {
                "spendPools": [spend],
                "transparent": "disallow",
                "changePool": change,
                "feeRule": "zip317-standard",
                "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},
                "expiry": {"kind": "offset", "blocks": 40},
                "lockExpiryBlocks": 20
            }
        });
        crate::wallet::proposal::proposal_call(g, "proposal_create", &input.to_string())
            .map(|s| serde_json::from_str(&s).unwrap())
    }
    fn abandon(&self, g: u32, plan: &Value) {
        crate::wallet::payment::payment_call(
            g,
            "payment_abandon",
            &json!({"operationId":plan["operationId"]}).to_string(),
        )
        .unwrap();
    }
    fn build(&self, g: u32, plan: &Value) -> Value {
        serde_json::from_str(
            &crate::wallet::pczt_build::pczt_build_call(
                g,
                "pczt_build",
                &json!({
                    "operationId": plan["operationId"],
                    "proposalId": plan["proposalId"],
                    "reviewCommitment": plan["reviewCommitment"]
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap()
    }
    fn authorize(&self, height: u32, branch: u32, bytes: &[u8]) -> Result<Vec<u8>, String> {
        crate::wallet::signer::signer_authorize(
            self.token,
            &self.parameters,
            &[3; 32],
            height,
            branch,
            bytes,
            4194304,
        )
    }
}

// A funded wallet crosses NU8 activation without replacing its network document or
// its database. A NU7 PCZT signed before activation is not re-signed for NU8.
#[test]
fn funded_wallet_crosses_nu8_builds_and_signs_then_rewinds() {
    let (w, g) = Wallet::funded("nu8-crossing");
    let before = w.balance(g);
    assert_eq!(before["sapling"]["spendable"], "50000");
    let transparent = w.transparent_address(g);

    // Phase 1: before activation, build and sign a NU7 PCZT, then keep it pending. It
    // spends Ironwood: a built operation keeps its inputs locked (operations.md), and
    // Phase 4 needs the wallet's Sapling note for the NU8 proposal.
    let prior = w.propose(g, &transparent, "ironwood", "ironwood").unwrap();
    assert_eq!(prior["targetHeight"], BEFORE_TARGET_HEIGHT);
    assert_eq!(prior["branchId"], BEFORE_BRANCH_ID);
    let prior_artifact = w.build(g, &prior);
    let prior_bytes = hex::decode(prior_artifact["bytes"].as_str().unwrap()).unwrap();
    w.authorize(BEFORE_TARGET_HEIGHT, BEFORE_BRANCH_ID, &prior_bytes)
        .unwrap();

    // Phase 2: extend the same chain through NU8 using the same open database.
    w.scan(g, &w.upgraded());
    assert_eq!(
        w.balance(g)["sapling"]["total"],
        before["sapling"]["total"],
        "rescanning across activation does not duplicate the deposit"
    );

    // Phase 3: the pre-activation PCZT is never re-signed under NU8, neither at the
    // new height with its old branch nor by claiming the new branch.
    assert!(
        w.authorize(AFTER_TARGET_HEIGHT, BEFORE_BRANCH_ID, &prior_bytes)
            .is_err()
    );
    assert!(
        w.authorize(AFTER_TARGET_HEIGHT, AFTER_BRANCH_ID, &prior_bytes)
            .is_err()
    );
    // The retained artifact is unchanged: nothing rebuilt it automatically.
    let retained: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_build_call(
            g,
            "pczt_get_artifact",
            &json!({"operationId":prior["operationId"]}).to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(retained, prior_artifact);

    // Phase 4: a fresh proposal targets NU8 and its v6 PCZT signs and verifies.
    let plan = w.propose(g, &transparent, "sapling", "sapling").unwrap();
    assert_eq!(plan["targetHeight"], AFTER_TARGET_HEIGHT);
    assert_eq!(plan["branchId"], AFTER_BRANCH_ID);
    assert_eq!(plan["steps"][0]["transactionVersion"], 6);
    let artifact = w.build(g, &plan);
    let bytes = hex::decode(artifact["bytes"].as_str().unwrap()).unwrap();
    let signed = pczt::Pczt::parse(
        &w.authorize(AFTER_TARGET_HEIGHT, AFTER_BRANCH_ID, &bytes)
            .unwrap(),
    )
    .unwrap();
    let mut verifier = pczt::roles::signer::Signer::new(signed.clone()).unwrap();
    pczt::roles::verifier::Verifier::new(signed)
        .with_sapling::<(), _>(|bundle| {
            assert_eq!(bundle.spends().len(), 1);
            verifier
                .apply_sapling_signature(0, (*bundle.spends()[0].spend_auth_sig()).unwrap())
                .unwrap();
            Ok(())
        })
        .unwrap();
    assert!(
        w.authorize(AFTER_TARGET_HEIGHT, BEFORE_BRANCH_ID, &bytes)
            .is_err(),
        "a NU8 PCZT is not authorized for the NU7 branch"
    );

    // Phase 5: reopen the same database; both artifacts are retained exactly.
    crate::wallet::storage_close(g).unwrap();
    let g = w.open();
    for (operation, expected) in [(&plan, &artifact), (&prior, &prior_artifact)] {
        let reopened: Value = serde_json::from_str(
            &crate::wallet::pczt_build::pczt_build_call(
                g,
                "pczt_get_artifact",
                &json!({"operationId":operation["operationId"]}).to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(&reopened, expected);
    }

    // Phase 6: reorg back across activation. Funds remain and NU8 signing is refused
    // at the pre-activation height.
    let current = w.sync(g, "scan_state", json!({}));
    let rewound = w.sync(
        g,
        "scan_rewind",
        json!({"revision":current["revision"],"requestedPoint":w.fixture["target"]}),
    );
    assert!(rewound["point"]["height"].as_u64().unwrap() < u64::from(NU8_ACTIVATION_HEIGHT));
    w.scan(g, &w.fixture);
    assert_eq!(w.balance(g)["sapling"]["total"], before["sapling"]["total"]);
    assert_eq!(
        w.authorize(BEFORE_TARGET_HEIGHT, AFTER_BRANCH_ID, &bytes)
            .unwrap_err(),
        "NETWORK_MISMATCH"
    );
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();

    // Phase 7: proposals follow the reorg. Both operations above were built, so they
    // cannot be abandoned and keep their inputs locked (operations.md); check the
    // target branch on a second wallet crossing, rewinding and crossing again.
    let (w, g) = Wallet::funded("nu8-recross");
    let transparent = w.transparent_address(g);
    let branch = |g| {
        let plan = w.propose(g, &transparent, "sapling", "sapling").unwrap();
        w.abandon(g, &plan);
        plan["branchId"].clone()
    };
    w.scan(g, &w.upgraded());
    assert_eq!(branch(g), AFTER_BRANCH_ID);
    let current = w.sync(g, "scan_state", json!({}));
    w.sync(
        g,
        "scan_rewind",
        json!({"revision":current["revision"],"requestedPoint":w.fixture["target"]}),
    );
    w.scan(g, &w.fixture);
    assert_eq!(branch(g), BEFORE_BRANCH_ID);
    w.scan(g, &w.upgraded());
    assert_eq!(branch(g), AFTER_BRANCH_ID);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
}

// ZIP 219 against a real wallet database: from NU8 no transaction may net-deposit
// into Sapling. The same requests are allowed under NU7, before activation.
#[test]
fn zip219_sapling_deposits_refused_from_nu8() {
    let (w, g) = Wallet::funded("nu8-zip219");
    let sapling = w.sapling_address(g);
    let ironwood = w.ironwood_address(g);
    let transparent = w.transparent_address(g);
    let refused = [
        // Ironwood -> Sapling payment.
        (&sapling, "ironwood", "ironwood"),
    ];
    // Upstream change selection keeps change in Ironwood whenever a step spends Ironwood
    // or pays an Ironwood receiver, so these requested Sapling change pools are refused
    // as UNSUPPORTED_POOL in either era; that refusal is not ZIP 219's.
    let unroutable = [
        (&transparent, "ironwood", "sapling"),
        (&ironwood, "ironwood", "sapling"),
        (&ironwood, "sapling", "sapling"),
    ];
    let allowed = [
        // Sapling -> Sapling, change to Sapling.
        (&sapling, "sapling", "sapling"),
        // Sapling -> Ironwood, change to Ironwood.
        (&ironwood, "sapling", "ironwood"),
        // Sapling withdrawal to transparent.
        (&transparent, "sapling", "sapling"),
        // Ironwood only.
        (&ironwood, "ironwood", "ironwood"),
    ];

    // Before activation (NU7) every request, including deposits, is proposable.
    for (to, spend, change) in refused.iter().chain(allowed.iter()) {
        let plan = w
            .propose(g, to, spend, change)
            .unwrap_or_else(|e| panic!("NU7 {spend}->{change}: {e}"));
        assert_eq!(plan["branchId"], BEFORE_BRANCH_ID);
        w.abandon(g, &plan);
    }
    for (to, spend, change) in unroutable {
        assert_eq!(
            w.propose(g, to, spend, change).unwrap_err(),
            "UNSUPPORTED_POOL",
            "NU7 {spend} spend with {change} change to {to}"
        );
    }

    w.scan(g, &w.upgraded());
    let conn = rusqlite::Connection::open(&w.path).unwrap();
    let tables = ["ext_wallet_proposals", "ext_wallet_revision"];
    for (to, spend, change) in refused.into_iter().chain(unroutable) {
        let before = policy_rows(&conn, &tables);
        assert_eq!(
            w.propose(g, to, spend, change).unwrap_err(),
            "UNSUPPORTED_POOL",
            "NU8 {spend} spend with {change} change to {to}"
        );
        assert_eq!(
            policy_rows(&conn, &tables),
            before,
            "a refused proposal is not retained"
        );
    }
    for (to, spend, change) in allowed {
        let plan = w
            .propose(g, to, spend, change)
            .unwrap_or_else(|e| panic!("NU8 {spend}->{change}: {e}"));
        assert_eq!(plan["branchId"], AFTER_BRANCH_ID);
        w.abandon(g, &plan);
    }

    // Shielding transparent funds to Sapling is refused; shielding to Ironwood is not.
    let address = transparent.as_str().unwrap().to_owned();
    let account = w.account.as_str().unwrap().to_owned();
    crate::wallet::DOMAIN.with(|domain| {
        let mut domain = domain.borrow_mut();
        let db = &mut domain
            .active
            .iter_mut()
            .find(|a| a.generation == g)
            .unwrap()
            .wallet;
        let zcash_keys::address::Address::Transparent(address) =
            zcash_keys::address::Address::decode(db.params(), &address).unwrap()
        else {
            panic!()
        };
        let id =
            zcash_client_sqlite::AccountUuid::from_uuid(uuid::Uuid::parse_str(&account).unwrap());
        let utxo = zcash_client_backend::wallet::WalletTransparentOutput::from_parts(
            zcash_transparent::bundle::OutPoint::new([33; 32], 0),
            zcash_transparent::bundle::TxOut::new(
                zcash_protocol::value::Zatoshis::const_from_u64(70000),
                address.script().into(),
            ),
            Some(40000u32.into()),
            Some(id),
            Some(zcash_transparent::keys::TransparentKeyScope::EXTERNAL),
            None,
        )
        .unwrap();
        use zcash_client_backend::data_api::WalletWrite;
        db.put_received_transparent_utxo(&utxo).unwrap();
    });
    let shield = |change: &str| {
        let input = json!({
            "accountId": w.account,
            "revision": w.sync(g, "scan_state", json!({}))["revision"],
            "kind": "shield",
            "threshold": "10000",
            "policy": {
                "spendPools": ["transparent"],
                "transparent": "allow-owned",
                "changePool": change,
                "feeRule": "zip317-standard",
                "confirmations": {"trusted": 1, "untrusted": 1, "allowZeroConfirmationShielding": false},
                "expiry": {"kind": "offset", "blocks": 40},
                "lockExpiryBlocks": 20
            }
        });
        crate::wallet::proposal::proposal_call(g, "proposal_create", &input.to_string())
            .map(|s| serde_json::from_str::<Value>(&s).unwrap())
    };
    assert_eq!(shield("sapling").unwrap_err(), "UNSUPPORTED_POOL");
    let plan = shield("ironwood").unwrap();
    assert_eq!(plan["branchId"], AFTER_BRANCH_ID);
    w.abandon(g, &plan);
    drop(conn);
    crate::wallet::storage_close(g).unwrap();
    crate::wallet::signer::signer_release(w.token).unwrap();
}

// A finalized NU7 transaction straddling activation is never dispatched into NU8:
// with the next block at activation it is PAYMENT_BLOCKED, and past expiry it is
// TRANSACTION_EXPIRED. Uses real proofs; needs PCZT_PROVING_PARAMETERS.
#[test]
fn finalized_nu7_payment_blocked_across_nu8_activation() {
    let root = std::env::var("PCZT_PROVING_PARAMETERS").unwrap();
    let spend = std::fs::read(format!("{root}/sapling-spend.params")).unwrap();
    let output = std::fs::read(format!("{root}/sapling-output.params")).unwrap();
    let (w, g) = Wallet::funded("nu8-straddle");
    let transparent = w.transparent_address(g);
    let plan = w.propose(g, &transparent, "sapling", "sapling").unwrap();
    assert_eq!(plan["branchId"], BEFORE_BRANCH_ID);
    let operation = plan["operationId"].as_str().unwrap();
    let built = w.build(g, &plan);
    let signed = w
        .authorize(
            BEFORE_TARGET_HEIGHT,
            BEFORE_BRANCH_ID,
            &hex::decode(built["bytes"].as_str().unwrap()).unwrap(),
        )
        .unwrap();
    let imported: Value = serde_json::from_str(
        &crate::wallet::pczt_build::pczt_import_call(g, operation, &signed, 4194304).unwrap(),
    )
    .unwrap();
    let proven: Value = serde_json::from_str(
        &crate::wallet::pczt_prove::pczt_prove_call(
            g,
            operation,
            imported["artifactId"].as_str().unwrap(),
            &spend,
            &output,
            4194304,
        )
        .unwrap(),
    )
    .unwrap();
    crate::wallet::pczt_finalize::pczt_finalize_call(
        g,
        operation,
        proven["artifactId"].as_str().unwrap(),
        &spend,
        &output,
        4194304,
    )
    .unwrap();
    let stored: Value =
        serde_json::from_str(&crate::wallet::pczt_finalize::finalized_get(g, operation).unwrap())
            .unwrap();
    let txid = stored["transactions"][0]["txid"].clone();
    let expiry = stored["transactions"][0]["expiryHeight"]
        .as_u64()
        .map(|h| h as u32)
        .unwrap_or(plan["expiryHeight"].as_u64().unwrap() as u32);
    crate::wallet::storage_close(g).unwrap();

    let payment = |g: u32, command: &str, input: Value| {
        crate::wallet::payment::payment_call(g, command, &input.to_string())
            .map(|v| serde_json::from_str::<Value>(&v).unwrap())
    };
    // Tip NU8-1 means the next block is NU8; tip >= expiry means expired.
    for (tip, expected) in [
        (NU8_ACTIVATION_HEIGHT - 1, "PAYMENT_BLOCKED"),
        (NU8_ACTIVATION_HEIGHT + 5, "PAYMENT_BLOCKED"),
        (expiry, "TRANSACTION_EXPIRED"),
    ] {
        let fork = format!("{}-edge-{tip}", w.path);
        std::fs::copy(&w.path, &fork).unwrap();
        let conn = rusqlite::Connection::open(&fork).unwrap();
        conn.execute("INSERT INTO blocks SELECT ?1,hash,time,sapling_tree,sapling_commitment_tree_size,orchard_commitment_tree_size,sapling_output_count,orchard_action_count,ironwood_commitment_tree_size,ironwood_action_count FROM blocks WHERE height=40000",[tip]).unwrap();
        conn.execute("DELETE FROM scan_queue", []).unwrap();
        conn.execute(
            "INSERT INTO scan_queue(block_range_start,block_range_end,priority) VALUES(20,?1,0)",
            [tip + 1],
        )
        .unwrap();
        drop(conn);
        let g = crate::wallet::initialize_path(&fork, FORMAT, &w.parameters, &[3; 32]).unwrap();
        let observed = payment(g,"payment_observe",json!({"operationId":operation,"stepIndex":0,"wallTimeMs":3000001,"observation":{"sourceId":"fixture","observedAt":"2026-12-11T00:00:00.000Z","txid":txid,"state":"notSeen","inclusion":null,"tip":{"height":tip,"hash":"08".repeat(32)},"priorInclusion":null}})).unwrap();
        let conn = rusqlite::Connection::open(&fork).unwrap();
        let tables = [
            "ext_wallet_submission",
            "ext_wallet_attempts",
            "ext_wallet_finalized",
        ];
        let before = policy_rows(&conn, &tables);
        for mode in ["explicit", "automatic"] {
            let mut begin = json!({"operationId":operation,"stepIndex":0,"sourceId":"fixture","routeBinding":"01".repeat(32),"mode":mode,"wallTimeMs":3000002,"monotonicElapsedMs":1000,"observationSequence":observed["observationSequence"],"maximum":2097152});
            if mode == "explicit" {
                begin["origin"] = json!("broadcast");
            } else {
                begin["policy"] = json!({"maxAttempts":2,"minIntervalMs":100});
            }
            let result = payment(g, "payment_attempt_begin", begin);
            if mode == "explicit" {
                assert_eq!(
                    result.unwrap_err(),
                    expected,
                    "{mode} dispatch at tip {tip}"
                );
                assert_eq!(
                    policy_rows(&conn, &tables),
                    before,
                    "a blocked dispatch leaves the NU7 bytes and attempt state untouched"
                );
            } else {
                // Automatic recovery never first-dispatches (no prior attempt grants
                // consent): it reports no attempt (null). It records the offered retry
                // policy on the submission row, but starts no attempt.
                assert_eq!(result.unwrap(), Value::Null, "{mode} dispatch at tip {tip}");
                assert_eq!(
                    policy_rows(&conn, &tables[1..]),
                    before[1..],
                    "automatic recovery leaves the NU7 bytes and attempts untouched"
                );
            }
        }
        drop(conn);
        crate::wallet::storage_close(g).unwrap();
        std::fs::remove_file(fork).unwrap();
    }
    crate::wallet::signer::signer_release(w.token).unwrap();
}
