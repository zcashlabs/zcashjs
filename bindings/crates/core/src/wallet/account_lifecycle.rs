//! Native account correspondence and deletion; no signer authority is inferred from IDs.
use super::accounts::{Failure, Result, fields, string};
use serde_json::{Value, json};
use zcash_client_backend::data_api::{Account, AccountPurpose, WalletRead, WalletWrite};
use zcash_client_sqlite::AccountUuid;
use zcash_keys::keys::UnifiedFullViewingKey;

fn execute(generation: u32, operation: &str, input: &Value) -> Result<Value> {
    fields(
        input,
        match operation {
            "account_viewing_key" => &["accountId"][..],
            "account_check_key" => &["accountId", "viewingKey"][..],
            "account_remove" => &["accountId", "acknowledge"],
            _ => return Err("INVALID_ARGUMENT".into()),
        },
    )?;
    let text = string(input, "accountId")?;
    let uuid = uuid::Uuid::parse_str(text).map_err(|_| Failure::from("INVALID_ARGUMENT"))?;
    if uuid.to_string() != text {
        return Err("INVALID_ARGUMENT".into());
    }
    let id = AccountUuid::from_uuid(uuid);
    super::DOMAIN.with(|domain| {
        let mut domain=domain.try_borrow_mut().map_err(|_|Failure::from("STORAGE_BUSY"))?;
        if domain.failed.is_some(){return Err("DOMAIN_INVALID".into());}
        let active=domain.active.iter_mut().find(|a|a.generation==generation).ok_or(Failure::from("STALE_HANDLE"))?;
        let p=active.wallet.params().clone();
        active.wallet.transactionally_with_extension(|db,ext|->Result<Value>{
            let account=db.get_account(id)?.ok_or(Failure::from("ACCOUNT_NOT_FOUND"))?;
            if operation=="account_viewing_key" {
                let key=account.ufvk().map(|key|key.encode(&p)).transpose().map_err(|_|Failure::from("DOMAIN_INVALID"))?;
                if key.as_ref().is_some_and(|key|key.len()>4096){return Err("RESOURCE_LIMIT".into());}
                return Ok(json!(key));
            }
            if operation=="account_check_key" {
                let key=UnifiedFullViewingKey::decode(&p,string(input,"viewingKey")?).map_err(|_|Failure::from("INVALID_VIEWING_KEY"))?;
                if !account.ufvk().is_some_and(|stored|key.subsumes_ufvk(stored)){return Err("SIGNER_MISMATCH".into());}
                return Ok(json!(if account.purpose()==AccountPurpose::ViewOnly {"recovery-required"}else{"ready"}));
            }
            if string(input,"acknowledge")?!="deletes-local-history" {return Err("INVALID_ARGUMENT".into());}
            // A retained operation blocks removal until it is resolved: every step mined,
            // abandoned, or lapsed past its rewind window. Deleting the account would erase the record its recovery needs (#107).
            let operations:String=ext.query_row("SELECT json_group_array(lower(hex(operation))) FROM (SELECT operation FROM ext_wallet_proposals WHERE account=?1 ORDER BY sequence)",[uuid.as_bytes()],|r|r.get(0))?;
            let operations:Vec<String>=serde_json::from_str(&operations).map_err(|_|Failure::from("STORAGE_ERROR"))?;
            let next=db.chain_height()?.map(u32::from).and_then(|h|h.checked_add(1));
            for operation in operations {
                // A PQ operation blocks while the engine still holds its reservation (#459).
                let raw=hex::decode(&operation).map_err(|_|Failure::from("STORAGE_ERROR"))?;
                if super::proposal::is_pq(ext,&raw)? {
                    if super::pq_operation::blocks_removal(db,ext,&raw)?{return Err("OPERATION_PENDING".into());}
                    continue;
                }
                let state=super::payment::state(db,ext,&p,&operation)?;
                let phase=state["state"]["phase"].as_str();
                // A failed or expired operation retaining artifacts retires once the
                // wallet's tip passes its expiry by the rewind window and its locks lapse.
                if phase!=Some("complete") && phase!=Some("abandoned") && !super::payment::lapsed(&state,next) {return Err("OPERATION_PENDING".into());}
            }
            let locked:bool=ext.query_row("SELECT EXISTS(SELECT 1 FROM (SELECT account_id,lock_expiry_height FROM sapling_received_notes UNION ALL SELECT account_id,lock_expiry_height FROM orchard_received_notes UNION ALL SELECT account_id,lock_expiry_height FROM ironwood_received_notes UNION ALL SELECT account_id,lock_expiry_height FROM transparent_received_outputs) r JOIN accounts a ON a.id=r.account_id WHERE a.uuid=?1 AND r.lock_expiry_height IS NOT NULL AND (?2 IS NULL OR r.lock_expiry_height>=?2))",rusqlite::params![uuid.as_bytes(),next],|r|r.get(0))?;
            if locked{return Err("INPUT_LOCKED".into());}
            db.delete_account(id)?;
            ext.execute("DELETE FROM ext_viewing_addresses WHERE account_uuid=?1",[uuid.as_bytes()])?;
            ext.execute("DELETE FROM ext_viewing_accounts WHERE account_uuid=?1",[uuid.as_bytes()])?;
            super::revision::advance(ext)?;
            Ok(Value::Null)
        })
    })
}
pub fn account_lifecycle_call(
    generation: u32,
    operation: &str,
    input: &str,
) -> std::result::Result<String, String> {
    if input.len() > 160000 {
        return Err("INVALID_ARGUMENT".into());
    }
    let value = serde_json::from_str(input).map_err(|_| "INVALID_ARGUMENT".to_string())?;
    execute(generation, operation, &value)
        .map(|v| v.to_string())
        .map_err(|e| e.0)
}
