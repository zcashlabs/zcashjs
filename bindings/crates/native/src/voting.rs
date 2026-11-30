//! Voting calls (feature `voting`), on the runtime's owner thread, where the
//! wallet domain and the voting databases live. Structured results are JSON;
//! byte strings in JSON are hex.

use std::sync::Arc;

use crate::wire::{Args, Value};
use zcashjs_bindings_voting::{config, drive, round, route, session};

type Outcome = Result<Value, String>;

fn text(r: Result<String, String>) -> Outcome {
    r.map(Value::Str)
}

fn utf8(bytes: Option<&[u8]>) -> Result<Option<&str>, String> {
    bytes.map(|b| std::str::from_utf8(b).map_err(|_| "INVALID_ARGUMENT".to_string())).transpose()
}

/// The vote servers named by the authenticated config, as chain endpoints.
fn chain_endpoints(source: &str, static_bytes: &[u8], dynamic_bytes: &[u8]) -> Result<Vec<String>, String> {
    let resolved: serde_json::Value =
        serde_json::from_str(&config::resolve_dynamic(source, static_bytes, dynamic_bytes, None)?).map_err(|e| e.to_string())?;
    Ok(resolved["vote_servers"].as_array().into_iter().flatten().filter_map(|s| s["url"].as_str().map(str::to_owned)).collect())
}

pub fn call(name: &str, a: &Args) -> Option<Outcome> {
    let r = match name {
        "voting_config_static" => a.check(2).and_then(|()| text(config::resolve_static(a.str(0)?, a.bytes(1)?))),
        "voting_config_resolve" => a.check(4).and_then(|()| {
            text(config::resolve_dynamic(a.str(0)?, a.bytes(1)?, a.bytes(2)?, utf8(a.opt_bytes(3)?)?))
        }),
        "voting_round_trusted" => a.check(5).and_then(|()| {
            text(round::trusted_round_json(a.str(0)?, a.bytes(1)?, a.bytes(2)?, a.str(3)?, a.bytes(4)?))
        }),
        "voting_open" => a.check(2).and_then(|()| session::open(a.str(0)?, a.str(1)?).map(Value::U32)),
        "voting_close" => a.check(1).and_then(|()| session::close(a.u32(0)?).map(|()| Value::None)),
        "voting_hotkey_generate" => a.check(1).and_then(|()| {
            let (secret, address) = session::generate_hotkey(a.str(0)?)?;
            Ok(Value::Str(serde_json::json!({ "secret": hex::encode(secret), "address": hex::encode(address) }).to_string()))
        }),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, roundName)
        "voting_round_ensure" => a.check(8).and_then(|()| {
            let network = session::network(a.str(1)?)?;
            let trusted = round::trusted_round(a.str(2)?, a.bytes(3)?, a.bytes(4)?, a.str(5)?, a.bytes(6)?)?;
            let database = session::database(a.u32(0)?)?;
            round::ensure(&database, network, &trusted, a.str(7)?).map(|()| Value::None)
        }),
        // (database, network, source, staticConfig, dynamicConfig, roundId, roundResponse, choicesJson)
        "voting_ballot" => a.check(8).and_then(|()| {
            let network = session::network(a.str(1)?)?;
            let (source, static_bytes, dynamic_bytes) = (a.str(2)?, a.bytes(3)?, a.bytes(4)?);
            let trusted = round::trusted_round(source, static_bytes, dynamic_bytes, a.str(5)?, a.bytes(6)?)?;
            text(drive::set_ballot(
                session::database(a.u32(0)?)?,
                network,
                chain_endpoints(source, static_bytes, dynamic_bytes)?,
                Arc::new(route::HostRoute::new(route::Offline)),
                round::binding(&trusted, network, None),
                a.str(7)?,
            ))
        }),
        "voting_eligibility" => a.check(3).and_then(|()| text(session::eligibility(a.u32(0)?, a.u32(1)?, a.str(2)?))),
        "voting_setup_bundles" => a.check(3).and_then(|()| text(session::setup_bundles(a.u32(0)?, a.u32(1)?, a.str(2)?))),
        "voting_prepare_delegation" => a.check(3).and_then(|()| {
            let (bundle, summary) = session::prepare_delegation(a.u32(0)?, a.u32(1)?, a.str(2)?)?;
            let mut summary: serde_json::Value = serde_json::from_str(&summary).map_err(|e| e.to_string())?;
            summary["bundle"] = bundle.into();
            Ok(Value::Str(summary.to_string()))
        }),
        _ => return None,
    };
    Some(r)
}
