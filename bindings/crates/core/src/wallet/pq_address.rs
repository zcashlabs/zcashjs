//! Bonsai (ZIP 333 PQ transparent) Revision 2 receive addresses (#453).
//!
//! Every protocol step is upstream's: [`SeedPqSigner`] derives the public keys,
//! `WalletDb::provision_pq_transparent_keys` stores them, and
//! `issue_pq_transparent_address` / `issue_pq_transparent_receiver` encode the address.
//! The seed exists only for the duration of one call: the signer derives each key and
//! drops (zeroizes) its secrets, and only public keys and commitments reach the database.
use std::borrow::BorrowMut;

use bip39::{Language, Mnemonic};
use rusqlite::Connection;
use secrecy::{ExposeSecret, Secret, SecretVec};
use serde_json::{Value, json};
use zakura_pq_keys::SeedPqSigner;
use zcash_client_backend::data_api::{Account, WalletRead};
use zcash_client_sqlite::{
    AccountUuid, WalletDb,
    error::{PqTransparentWalletError, SqliteClientError},
    util::Clock,
    wallet::pq_transparent::IssuedReceiver,
};
use zcash_protocol::consensus::{BlockHeight, Parameters};

use super::accounts::{Failure, Result, bonsai_account, fields, normalized_secret};

fn pq_failure(e: SqliteClientError) -> Failure {
    match e {
        // NU8 is not active at the wallet's next block: no PQ receiver may be issued.
        SqliteClientError::PqTransparent(PqTransparentWalletError::Inactive) => {
            "UNSUPPORTED_POOL".into()
        }
        // The supplied seed is not the one this account was derived from.
        SqliteClientError::PqTransparent(PqTransparentWalletError::SignerMismatch) => {
            "SIGNER_MISMATCH".into()
        }
        e => e.into(),
    }
}

/// Provisions the account's missing PQ public keys from `seed`, issuing nothing: what a
/// `provision` discovery result asks for. A restored account cannot issue before its
/// discovery completes, so this step stands alone (#455 B6). `true` when keys were added.
pub(super) fn provision<C, P, CL, R>(
    db: &mut WalletDb<C, P, CL, R>,
    account: AccountUuid,
    seed: &SecretVec<u8>,
) -> Result<bool>
where
    C: BorrowMut<Connection>,
    P: Parameters + Clone,
    CL: Clock,
{
    let record = db
        .get_account(account)?
        .ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
    // View-only and imported-UFVK accounts have no seed to derive PQ keys from.
    if record.source().key_derivation().is_none() {
        return Err("SIGNER_CAPABILITY_MISMATCH".into());
    }
    let tip = db.chain_height()?.ok_or(Failure::from("SYNC_REQUIRED"))?;
    let target = BlockHeight::from_u32(
        u32::from(tip)
            .checked_add(1)
            .ok_or(Failure::from("SYNC_REQUIRED"))?,
    );
    if let Some(range) = db
        .pq_transparent_refill_range(account)
        .map_err(pq_failure)?
    {
        let params = db.params().clone();
        let mut signer = SeedPqSigner::new(seed, &params, target)
            .map_err(|_| Failure::from("UNSUPPORTED_POOL"))?;
        db.provision_pq_transparent_keys(account, &mut signer, range)
            .map_err(pq_failure)?;
        return Ok(true);
    }
    Ok(false)
}

/// Provisions the account's missing PQ public keys from `seed` and issues its Bonsai
/// address. Generic over the connection so tests drive it on a plain `WalletDb`.
pub(super) fn issue<C, P, CL, R>(
    db: &mut WalletDb<C, P, CL, R>,
    account: AccountUuid,
    seed: &SecretVec<u8>,
    pq_only: bool,
) -> Result<Value>
where
    C: BorrowMut<Connection>,
    P: Parameters + Clone,
    CL: Clock,
{
    provision(db, account, seed)?;
    let issued = if pq_only {
        db.issue_pq_transparent_receiver(account)
    } else {
        db.issue_pq_transparent_address(account)
    }
    .map_err(pq_failure)?;
    let (address, fresh) = match issued {
        IssuedReceiver::Fresh(a) => (a, true),
        IssuedReceiver::Reused(a) => (a, false),
        // Restored and pre-existing accounts need initial PQ discovery first.
        IssuedReceiver::SyncRequired => return Err("SYNC_REQUIRED".into()),
        _ => return Err("ROLE_PRECONDITION".into()),
    };
    Ok(
        json!({ "accountId": account.expose_uuid().to_string(), "address": address, "fresh": fresh }),
    )
}

pub(super) fn seed_from_mnemonic(
    mnemonic: SecretVec<u8>,
    passphrase: SecretVec<u8>,
) -> Result<SecretVec<u8>> {
    let mnemonic = normalized_secret(&mnemonic, 4096)?;
    let passphrase = normalized_secret(&passphrase, 65536)?;
    let mnemonic = Mnemonic::parse_in_normalized(Language::English, mnemonic.expose_secret())
        .map_err(|_| Failure::from("INVALID_MNEMONIC"))?;
    let seed = Secret::new(mnemonic.to_seed_normalized(passphrase.expose_secret()));
    Ok(SecretVec::new(seed.expose_secret().to_vec()))
}

fn execute(generation: u32, input: &str, seed: &SecretVec<u8>) -> Result<Value> {
    if input.len() > 4096 {
        return Err("INVALID_ARGUMENT".into());
    }
    let v: Value = serde_json::from_str(input).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    fields(&v, &["accountId", "pqOnly", "provisionOnly"])?;
    let account = bonsai_account(&v)?;
    let flag = |name| match v.get(name) {
        None => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(Failure::from("INVALID_ARGUMENT")),
    };
    let (pq_only, provision_only) = (flag("pqOnly")?, flag("provisionOnly")?);
    if provision_only {
        if pq_only {
            return Err("INVALID_ARGUMENT".into());
        }
        let provisioned = super::with_bonsai_wallet(generation, |db| provision(db, account, seed))?;
        return Ok(
            json!({ "accountId": account.expose_uuid().to_string(), "provisioned": provisioned }),
        );
    }
    super::with_bonsai_wallet(generation, |db| issue(db, account, seed, pq_only))
}

/// Issues (or shows again) the account's Bonsai Revision 2 address. The mnemonic and
/// passphrase enter zeroizing wrappers at once and the derived seed is never stored.
pub fn pq_address_call(
    generation: u32,
    input: &str,
    mnemonic: Vec<u8>,
    passphrase: Vec<u8>,
) -> std::result::Result<String, String> {
    let (mnemonic, passphrase) = (SecretVec::new(mnemonic), SecretVec::new(passphrase));
    seed_from_mnemonic(mnemonic, passphrase)
        .and_then(|seed| execute(generation, input, &seed))
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zakura_pq_keys::{PqKeyIndex, PqKeyOrigin, PqKeyPolicy, PqKeyScope};
    use zcash_address::{
        ZcashAddress,
        unified::{self, Container, Encoding},
    };
    use zcash_client_backend::data_api::{AccountBirthday, WalletWrite, chain::ChainState};
    use zcash_client_sqlite::wallet::init::WalletMigrator;
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::consensus::NetworkType;

    const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    fn document(encoding: &str) -> crate::Document {
        let heights = "\"Overwinter\":1,\"Sapling\":1,\"Blossom\":1,\"Heartwood\":1,\"Canopy\":1,\"Nu5\":1,\"Nu6\":1,\"Nu6_1\":1,\"Nu6_2\":1,\"Nu6_3\":1,\"Nu7\":1,\"Nu8\":5";
        crate::Document::parse(format!("{{\"encoding\":\"{encoding}\",{heights}}}").as_bytes())
            .unwrap()
    }

    type Db = WalletDb<
        Connection,
        crate::Document,
        super::super::HostClock,
        rand_core::UnwrapErr<getrandom::SysRng>,
    >;

    fn open(path: &std::path::Path, params: crate::Document) -> Db {
        WalletDb::for_path(
            path,
            params,
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap()
    }

    fn seed() -> SecretVec<u8> {
        seed_from_mnemonic(SecretVec::new(PHRASE.into()), SecretVec::new(vec![])).unwrap()
    }

    fn receivers(address: &str) -> (NetworkType, Vec<unified::Receiver>) {
        let (net, _, ua) = unified::Address::decode(address).expect("unified address");
        (net, ua.items())
    }

    #[test]
    fn issues_deterministic_bonsai_revision2_address_without_storing_secrets() {
        let path = std::env::temp_dir().join(format!("pq-address-{}.sqlite", uuid::Uuid::new_v4()));
        let params = document("regtest");
        let seed = seed();
        let (account, first) = {
            let mut db = open(&path, params.clone());
            WalletMigrator::new().init_or_migrate(&mut db).unwrap();
            let birthday =
                AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
            let (account, _) = db
                .create_account_from_new_seed("pq", &seed, &birthday, None)
                .unwrap();
            // Before NU8 the wallet refuses to issue.
            db.update_chain_tip(2.into()).unwrap();
            assert_eq!(
                issue(&mut db, account, &seed, false).unwrap_err().0,
                "UNSUPPORTED_POOL"
            );
            db.update_chain_tip(10.into()).unwrap();
            // A different seed is refused and stores nothing.
            let other = SecretVec::new(vec![7; 64]);
            assert_eq!(
                issue(&mut db, account, &other, false).unwrap_err().0,
                "SIGNER_MISMATCH"
            );
            let out = issue(&mut db, account, &seed, false).unwrap();
            assert_eq!(out["fresh"], true);
            (account, out["address"].as_str().unwrap().to_owned())
        };
        let (net, items) = receivers(&first);
        assert_eq!(net, NetworkType::Regtest);
        assert!(ZcashAddress::try_from_encoded(&first).is_ok());
        assert!(
            items
                .iter()
                .any(|r| matches!(r, unified::Receiver::Orchard(_))),
            "ironwood receiver"
        );
        assert!(
            items.iter().any(|r| format!("{r:?}").contains("Bonsai")),
            "bonsai receiver: {items:?}"
        );
        assert_eq!(
            unified::Address::decode(&first).unwrap().1,
            unified::Revision::R2
        );
        // Under mainnet parameters the regtest address does not decode as a mainnet one.
        assert!(zcash_keys::address::Address::decode(&params, &first).is_some());
        assert!(zcash_keys::address::Address::decode(&document("main"), &first).is_none());
        assert!(zcash_keys::address::Address::decode(&document("test"), &first).is_none());

        // Reopen: the same PQ commitment is shown again.
        let mut db = open(&path, params.clone());
        let again = issue(&mut db, account, &seed, true).unwrap();
        assert_eq!(again["fresh"], false);
        let bonsai = |a: &str| {
            receivers(a)
                .1
                .into_iter()
                .filter(|r| format!("{r:?}").contains("Bonsai"))
                .collect::<Vec<_>>()
        };
        assert_eq!(bonsai(&first), bonsai(again["address"].as_str().unwrap()));
        drop(db);

        // Wrong network: the same file opened under mainnet parameters is refused.
        let mut wrong = open(&path, document("main"));
        assert!(issue(&mut wrong, account, &seed, false).is_err());
        drop(wrong);

        // No secret material in the database: scan for the derived PQ key material
        // and the seed itself.
        let bytes = std::fs::read(&path).unwrap();
        let origin = PqKeyOrigin {
            account: zip32::AccountId::ZERO,
            network: NetworkType::Regtest,
            policy: PqKeyPolicy::first_slice(),
            scope: PqKeyScope::External,
            index: PqKeyIndex::ZERO,
        };
        let material = zakura_pq_keys::derive_pq_key_material(&seed, &origin).unwrap();
        let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
        assert!(!contains(material.expose_secret()));
        assert!(!contains(&seed.expose_secret()[..32]));
        assert!(!contains(&seed.expose_secret()[32..]));
        std::fs::remove_file(&path).ok();
    }

    /// #453: an account the SDK creates for a new phrase (`accounts.create`, account 0)
    /// issues a Bonsai address with no scan at all; an imported (restored) phrase and a
    /// further account of a known phrase keep upstream's initial-discovery requirement.
    #[test]
    fn sdk_created_account_issues_at_once_and_restored_account_requires_discovery() {
        use prost::Message;
        let bytes = br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#;
        let genesis = [3u8; 32];
        let path = std::env::temp_dir().join(format!("pq-create-{}.sqlite", uuid::Uuid::new_v4()));
        let generation = crate::wallet::storage_initialize_path(
            path.to_str().unwrap(),
            "zcash-js-network/3",
            bytes,
            &genesis,
        )
        .unwrap();
        let tree = zcash_client_backend::proto::service::TreeState {
            network: "regtest".into(),
            height: 0,
            hash: hex::encode(genesis),
            ..Default::default()
        };
        let birthday = json!({"parameters":hex::encode(bytes),"genesis":hex::encode(genesis),
            "firstScanHeight":1,"priorTreeState":hex::encode(tree.encode_to_vec()),"source":"checkpoint"});
        let call = |op: &str, input: Value, phrase: &str| {
            super::super::accounts::mnemonic_account(
                generation,
                op,
                &input.to_string(),
                SecretVec::new(phrase.into()),
                SecretVec::new(vec![]),
            )
            .map(|(v, _)| v)
            .map_err(|e| e.0)
        };
        let id = |v: &Value| {
            AccountUuid::from_uuid(uuid::Uuid::parse_str(v["id"].as_str().unwrap()).unwrap())
        };
        let created = call("account_create_hd", json!({ "birthday": birthday }), PHRASE).unwrap();
        // The new-seed path keeps the SDK record and its metadata.
        assert_eq!(created["name"], Value::Null);
        let second = call("account_create_hd", json!({ "birthday": birthday }), PHRASE).unwrap();
        const OTHER: &str =
            "legal winner thank year wave sausage worth useful legal winner thank yellow";
        let restored = call(
            "account_import_hd",
            json!({ "birthday": birthday, "accountIndex": 0 }),
            OTHER,
        )
        .unwrap();
        crate::wallet::storage_close(generation).unwrap();

        let mut db = open(&path, crate::Document::parse(bytes).unwrap());
        db.update_chain_tip(10.into()).unwrap();
        let other =
            seed_from_mnemonic(SecretVec::new(OTHER.into()), SecretVec::new(vec![])).unwrap();
        let fresh = issue(&mut db, id(&created), &seed(), false).unwrap();
        assert_eq!(fresh["fresh"], true);
        let (net, revision, _) =
            unified::Address::decode(fresh["address"].as_str().unwrap()).unwrap();
        assert_eq!(
            (net, revision),
            (NetworkType::Regtest, unified::Revision::R2)
        );
        assert_eq!(
            issue(&mut db, id(&second), &seed(), false).unwrap_err().0,
            "SYNC_REQUIRED"
        );
        assert_eq!(
            issue(&mut db, id(&restored), &other, false).unwrap_err().0,
            "SYNC_REQUIRED"
        );
        drop(db);
        std::fs::remove_file(&path).ok();
    }

    /// #453 regression: a PQ-only address is issued for a fresh account, first or after
    /// the Revision 2 address, and the wallet keeps working afterwards.
    #[test]
    fn pq_only_address_first_and_after_revision2() {
        let params = document("regtest");
        let seed = seed();
        for rev2_first in [false, true] {
            let path =
                std::env::temp_dir().join(format!("pq-only-{}.sqlite", uuid::Uuid::new_v4()));
            let mut db = open(&path, params.clone());
            WalletMigrator::new().init_or_migrate(&mut db).unwrap();
            let birthday =
                AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
            let (account, _) = db
                .create_account_from_new_seed("pq", &seed, &birthday, None)
                .unwrap();
            db.update_chain_tip(10.into()).unwrap();
            if rev2_first {
                issue(&mut db, account, &seed, false).unwrap();
            }
            let out = issue(&mut db, account, &seed, true).unwrap();
            let (_, items) = receivers(out["address"].as_str().unwrap());
            assert!(
                !items
                    .iter()
                    .any(|r| matches!(r, unified::Receiver::Orchard(_))),
                "pq-only: {items:?}"
            );
            assert!(items.iter().any(|r| format!("{r:?}").contains("Bonsai")));
            drop(db);
            std::fs::remove_file(&path).ok();
        }
    }

    /// #455 B7: a new seed's account, its SDK metadata and the revision commit together. A
    /// creation stopped after the account row (here: the metadata write and the cleanup both
    /// fail, as a killed process leaves it) must leave no account behind, and a retry after
    /// reopening yields exactly one coherent account 0.
    #[test]
    fn interrupted_first_account_creation_leaves_nothing_and_retry_creates_account_zero() {
        use prost::Message;
        let bytes = br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#;
        let genesis = [3u8; 32];
        let path = std::env::temp_dir().join(format!("pq-crash-{}.sqlite", uuid::Uuid::new_v4()));
        let open = || {
            crate::wallet::storage_initialize_path(
                path.to_str().unwrap(),
                "zcash-js-network/3",
                bytes,
                &genesis,
            )
            .unwrap()
        };
        let tree = zcash_client_backend::proto::service::TreeState {
            network: "regtest".into(),
            height: 0,
            hash: hex::encode(genesis),
            ..Default::default()
        };
        let birthday = json!({"parameters":hex::encode(bytes),"genesis":hex::encode(genesis),
            "firstScanHeight":1,"priorTreeState":hex::encode(tree.encode_to_vec()),"source":"checkpoint"});
        let create = |generation| {
            super::super::accounts::mnemonic_account(
                generation,
                "account_create_hd",
                &json!({ "birthday": birthday }).to_string(),
                SecretVec::new(PHRASE.into()),
                SecretVec::new(vec![]),
            )
            .map(|(v, _)| v)
            .map_err(|e| e.0)
        };
        let side = || rusqlite::Connection::open(&path).unwrap();
        let count = || -> i64 {
            side()
                .query_row("SELECT count(*) FROM accounts", [], |r| r.get(0))
                .unwrap()
        };
        let generation = open();
        side()
            .execute_batch(
                "CREATE TRIGGER t_meta BEFORE INSERT ON ext_viewing_accounts BEGIN SELECT RAISE(ABORT,'interrupted'); END;
                 CREATE TRIGGER t_keep BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
            )
            .unwrap();
        assert!(create(generation).is_err());
        side()
            .execute_batch("DROP TRIGGER t_meta; DROP TRIGGER t_keep;")
            .unwrap();
        assert_eq!(count(), 0, "no account outlives the interrupted creation");
        crate::wallet::storage_close(generation).unwrap();

        let generation = open();
        let list = super::super::accounts::views_call(generation, "account_list", "{}").unwrap();
        assert_eq!(serde_json::from_str::<Value>(&list).unwrap(), json!([]));
        let created = create(generation).unwrap();
        let list: Value = serde_json::from_str(
            &super::super::accounts::views_call(generation, "account_list", "{}").unwrap(),
        )
        .unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["id"], created["id"]);
        assert_eq!(count(), 1);
        let index: i64 = side()
            .query_row("SELECT hd_account_index FROM accounts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(index, 0);
        crate::wallet::storage_close(generation).unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// #453 regression: upstream stores the Revision 2 address in the account's address
    /// table, so unified `addresses.next` / `list` / `current` verify it as the derived
    /// Ironwood address plus the Bonsai receiver instead of failing STORAGE_ERROR.
    #[test]
    fn unified_addresses_keep_working_after_a_bonsai_address() {
        use prost::Message;
        let bytes = br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#;
        let genesis = [3u8; 32];
        let path = std::env::temp_dir().join(format!("pq-list-{}.sqlite", uuid::Uuid::new_v4()));
        let generation = crate::wallet::storage_initialize_path(
            path.to_str().unwrap(),
            "zcash-js-network/3",
            bytes,
            &genesis,
        )
        .unwrap();
        let tree = zcash_client_backend::proto::service::TreeState {
            network: "regtest".into(),
            height: 0,
            hash: hex::encode(genesis),
            ..Default::default()
        };
        let birthday = json!({"parameters":hex::encode(bytes),"genesis":hex::encode(genesis),
            "firstScanHeight":1,"priorTreeState":hex::encode(tree.encode_to_vec()),"source":"checkpoint"});
        let (created, _) = super::super::accounts::mnemonic_account(
            generation,
            "account_create_hd",
            &json!({ "birthday": birthday }).to_string(),
            SecretVec::new(PHRASE.into()),
            SecretVec::new(vec![]),
        )
        .unwrap();
        let account_id = created["id"].as_str().unwrap().to_owned();
        let account = AccountUuid::from_uuid(uuid::Uuid::parse_str(&account_id).unwrap());
        let views = |op: &str, input: Value| {
            super::super::accounts::views_call(generation, op, &input.to_string())
                .map(|s| serde_json::from_str::<Value>(&s).unwrap())
        };
        let ironwood =
            json!({"format":"unified","transparent":"omit","sapling":"omit","ironwood":"require"});
        let allow =
            json!({"format":"unified","transparent":"allow","sapling":"omit","ironwood":"require"});
        let with_wallet = |pq_only: bool| {
            super::super::DOMAIN.with(|d| {
                let mut d = d.borrow_mut();
                let active = d
                    .active
                    .iter_mut()
                    .find(|a| a.generation == generation)
                    .unwrap();
                active.wallet.update_chain_tip(10.into()).unwrap();
                issue(&mut active.wallet, account, &seed(), pq_only).unwrap()
            })
        };
        let rev2 = with_wallet(false);
        // The fix is load-bearing: before it, this failed INVALID_STORED_ADDRESS
        // (STORAGE_ERROR in JS) because the stored Rev2 address carries a Bonsai receiver.
        let rev2 = rev2["address"].as_str().unwrap().to_owned();
        let next = views(
            "address_next",
            json!({"accountId": account_id, "request": ironwood}),
        )
        .expect("unified address_next after a Bonsai address");
        assert_ne!(next["address"], json!(rev2));
        let list = views("address_list", json!({"accountId": account_id})).expect("address_list");
        let row = list
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["address"] == json!(rev2))
            .expect("Bonsai address listed");
        assert_eq!(row["receiverTypes"], json!(["orchard", "bonsai"]));
        views(
            "address_current",
            json!({"accountId": account_id, "request": allow}),
        )
        .expect("address_current");
        // A PQ-only address afterwards leaves the wallet usable too.
        with_wallet(true);
        views(
            "address_next",
            json!({"accountId": account_id, "request": ironwood}),
        )
        .unwrap();
        crate::wallet::storage_close(generation).unwrap();
        std::fs::remove_file(&path).ok();
    }
}
