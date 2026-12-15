//! Reads the fixture `pq_fee_quotes_are_the_finalized_fees` writes (`ZAKURA_FEE_FIXTURE`) and
//! applies Zakura v1.10.0's mempool fee policy to each finalized transaction exactly as its
//! transaction verifier does (zakura-consensus `transaction.rs`): the v7 stated fee, then
//! `zip317::unpaid_actions` and `zip317::mempool_checks`. Fails on any refusal or when the
//! stated fee differs from the SDK quote.
use std::process::ExitCode;
use zakura_chain::{
    amount::{Amount, NonNegative},
    serialization::ZcashDeserializeInto,
    transaction::{zip317, Transaction, UnminedTx},
};

fn main() -> ExitCode {
    let path = std::env::args().nth(1).expect("usage: zakura-fee-check FIXTURE.json");
    let cases: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).expect("read fixture")).expect("JSON");
    let mut failed = false;
    println!("case\troute\tquoted\tstated\tnode actions\tnode minimum\tunpaid\tsize\tresult");
    for case in cases.as_array().expect("array") {
        let bytes = hex::decode(case["bytes"].as_str().expect("bytes")).expect("hex");
        let tx: Transaction = bytes.zcash_deserialize_into().expect("a Zakura v1.10.0 transaction");
        let quoted: i64 = case["quotedFee"].as_str().expect("quotedFee").parse().expect("fee");
        let stated: Amount<NonNegative> = (-tx.v7_fields().expect("v7").value_deltas.fee)
            .constrain()
            .expect("a nonnegative stated fee");
        let actions = zip317::conventional_actions(&tx);
        let unmined = UnminedTx::from(tx);
        let unpaid = zip317::unpaid_actions(&unmined, stated);
        let checked = zip317::mempool_checks(unpaid, stated, unmined.size());
        let ok = checked.is_ok() && i64::from(stated) == quoted;
        failed |= !ok;
        println!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            case["name"].as_str().unwrap_or("?"),
            case["route"].as_str().unwrap_or("?"),
            quoted,
            i64::from(stated),
            actions,
            i64::from(unmined.conventional_fee()),
            unpaid,
            unmined.size(),
            match checked {
                Ok(()) if ok => "accepted".to_string(),
                Ok(()) => "accepted, but the stated fee is not the quote".to_string(),
                Err(e) => format!("refused: {e}"),
            }
        );
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
