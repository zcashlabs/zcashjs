//! Read-only admission for the host's pinned producer and compatible legacy prefixes; see schema.md.
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, BTreeSet};
use zcash_protocol::consensus::{NetworkUpgrade, Parameters};

#[derive(Clone, Copy)]
struct Object {
    kind: &'static str,
    table: &'static str,
    sql: Option<&'static str>,
}
struct Effect {
    name: &'static str,
    object: Option<Object>,
}
struct Migration {
    id: u128,
    dependencies: &'static [u128],
    effects: &'static [Effect],
}
// Generated from source DDL (see schema_catalog.rs); kept as generated.
#[rustfmt::skip]
#[path = "schema_catalog.rs"]
mod catalog;

const MARKER: &str = "CREATE TABLE ext_wallet_storage(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, parameters BLOB NOT NULL, genesis BLOB NOT NULL CHECK(length(genesis)=32))";
const METADATA: &str = "CREATE TABLE schemer_migrations(id blob PRIMARY KEY)";
type Shape = (String, String, Option<String>);
const MISMATCH: &str = "SCHEMA_MISMATCH";

// Built-in preset schedules that an open may explicitly rebind, directly to the current
// preset: (genesis in internal byte order, exact stored bytes, exact replacement bytes).
// Each replacement only appends or schedules an upgrade the stored schedule left inactive
// (NU8), so every height the wallet has already scanned keeps its consensus branch. Every
// stored document appears once, and no replacement is itself rebound: entries never chain.
// The replacements are the exact bytes of src/network-presets.ts (#482 checks both).
const MAIN_GENESIS: &str = "00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08";
const TEST_GENESIS: &str = "05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38";
const MAIN_V2: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405}"#;
const TEST_V2: &str = r#"{"encoding":"test","Overwinter":207500,"Sapling":280000,"Blossom":584000,"Heartwood":903800,"Canopy":1028500,"Nu5":1842420,"Nu6":2976000,"Nu6_1":3536500,"Nu6_2":4052000,"Nu6_3":4134000,"Nu7":4465026}"#;
/// The 2.0.0 mainnet preset, before NU8 was scheduled there.
const MAIN_V3_UNSCHEDULED: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405,"Nu8":null}"#;
/// Mainnet NU8 at 3,685,000 (Zakura v1.10.0, Common 7.0.0-rc.1).
const MAIN_V3: &str = r#"{"encoding":"main","Overwinter":347500,"Sapling":419200,"Blossom":653600,"Heartwood":903000,"Canopy":1046400,"Nu5":1687104,"Nu6":2726400,"Nu6_1":3146400,"Nu6_2":3364600,"Nu6_3":3428143,"Nu7":3543405,"Nu8":3685000}"#;
const TEST_V3: &str = r#"{"encoding":"test","Overwinter":207500,"Sapling":280000,"Blossom":584000,"Heartwood":903800,"Canopy":1028500,"Nu5":1842420,"Nu6":2976000,"Nu6_1":3536500,"Nu6_2":4052000,"Nu6_3":4134000,"Nu7":4465026,"Nu8":4726000}"#;
const PRESET_REBINDS: [(&str, &str, &str); 3] = [
    (MAIN_GENESIS, MAIN_V2, MAIN_V3),
    (MAIN_GENESIS, MAIN_V3_UNSCHEDULED, MAIN_V3),
    (TEST_GENESIS, TEST_V2, TEST_V3),
];

fn internal_genesis(display: &str) -> Vec<u8> {
    let mut bytes = hex::decode(display).expect("static genesis");
    bytes.reverse();
    bytes
}

/// The rebind entry for exactly these stored bytes and replacement, for this genesis.
fn rebind_entry(
    stored: &[u8],
    replacement: &[u8],
    genesis: &[u8],
) -> Option<&'static (&'static str, &'static str, &'static str)> {
    PRESET_REBINDS.iter().find(|(g, from, to)| {
        from.as_bytes() == stored && to.as_bytes() == replacement && internal_genesis(g) == genesis
    })
}

/// The NU8 activation height of the built-in successor of `bytes` for this genesis, when
/// `bytes` is exactly an older built-in preset whose successor schedules NU8.
pub(super) fn successor_nu8(bytes: &[u8], genesis: &[u8]) -> Option<u32> {
    let (_, _, to) = PRESET_REBINDS
        .iter()
        .find(|(g, from, _)| from.as_bytes() == bytes && internal_genesis(g) == genesis)?;
    super::super::Document::parse(to.as_bytes())
        .ok()?
        .activation_height(NetworkUpgrade::Nu8)
        .map(u32::from)
}

/// The parameters format of an exact built-in preset: the version-2 presets have no NU8
/// field. Only recorded predecessors reach this (see `operations::REBOUND`).
pub(super) fn preset_format(bytes: &[u8]) -> &'static str {
    if [MAIN_V2, TEST_V2].iter().any(|v| v.as_bytes() == bytes) {
        "zcash-js-network/2"
    } else {
        "zcash-js-network/3"
    }
}

/// Rebinds earlier releases performed and this one no longer offers (2.0.0: mainnet /2 to
/// the unscheduled /3). Wallets they produced keep idempotency keys committed under the
/// document they replaced, so keyed retries still look there; opens never take them.
const RETIRED_REBINDS: [(&str, &str, &str); 1] = [(MAIN_GENESIS, MAIN_V2, MAIN_V3_UNSCHEDULED)];

/// Every exact older built-in preset that `bytes` (for this genesis) descends from by
/// rebinds, current or retired, in table order without repeats. A mainnet wallet may have
/// committed keyed operations under either predecessor (#482).
pub(super) fn predecessors(bytes: &[u8], genesis: &[u8]) -> impl Iterator<Item = &'static [u8]> {
    let mut found: Vec<&'static [u8]> = vec![];
    let mut frontier = vec![bytes.to_vec()];
    while let Some(current) = frontier.pop() {
        for (g, from, to) in PRESET_REBINDS.iter().chain(RETIRED_REBINDS.iter()) {
            if to.as_bytes() == current
                && internal_genesis(g) == genesis
                && !found.contains(&from.as_bytes())
            {
                found.push(from.as_bytes());
                frontier.push(from.as_bytes().to_vec());
            }
        }
    }
    found.into_iter()
}

/// Explicit preset rebind on open: when the stored marker holds exactly an older built-in
/// preset for this exact genesis (any of them, #482), and the caller opens with exactly its
/// successor, rewrite
/// the marker inside the caller's open transaction (validation then runs on the new bytes,
/// and any failure rolls the rewrite back). Anything else is left untouched, so unrelated
/// schedules still fail NETWORK_MISMATCH in `validate`. Refused when the wallet already
/// holds blocks at or above an appended activation: those were scanned under the old rules.
/// Also refused, before any mutation, while a retained operation is unresolved (#459),
/// except retained work only the successor can settle (#455): signed bytes for every step,
/// or unfinished work targeting a height below activation. Its intent, review and consent bind the old bytes (see operations::rebind_blocked).
/// Resolved operations are not rewritten or re-signed; their byte-exact checks fail closed.
/// Account birthdays embed the document bytes: each must be exactly the old preset and is
/// rewritten to the successor in the same transaction; any other birthday refuses (#455).
pub(super) fn rebind_preset(
    conn: &Connection,
    bytes: &[u8],
    genesis: &[u8],
) -> Result<bool, String> {
    if !PRESET_REBINDS
        .iter()
        .any(|(g, _, to)| to.as_bytes() == bytes && internal_genesis(g) == genesis)
    {
        return Ok(false);
    }
    let marker: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ext_wallet_storage'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| MISMATCH)?;
    if marker.as_deref() != Some(MARKER) {
        return Ok(false);
    }
    let stored: Option<(i64, Vec<u8>, Vec<u8>)> = conn
        .query_row(
            "SELECT version,parameters,genesis FROM ext_wallet_storage WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|_| MISMATCH)?;
    let Some((1, parameters, stored_genesis)) = stored else {
        return Ok(false);
    };
    // The entry for exactly the stored predecessor (#482: mainnet has two).
    let Some((_, from, to)) =
        rebind_entry(&parameters, bytes, genesis).filter(|_| stored_genesis == genesis)
    else {
        return Ok(false);
    };
    let old = super::super::Document::parse(from.as_bytes()).map_err(|_| MISMATCH)?;
    let new = super::super::Document::parse(to.as_bytes()).map_err(|_| MISMATCH)?;
    let blocks: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='blocks')",
            [],
            |r| r.get(0),
        )
        .map_err(|_| MISMATCH)?;
    let scanned: Option<u32> = if blocks {
        conn.query_row("SELECT MAX(height) FROM blocks", [], |r| r.get(0))
            .map_err(|_| MISMATCH)?
    } else {
        None
    };
    // NU8 is the only upgrade a rebind may add.
    if old.activation_height(NetworkUpgrade::Nu8).is_some() {
        return Err("NETWORK_MISMATCH".into());
    }
    if let (Some(at), Some(tip)) = (new.activation_height(NetworkUpgrade::Nu8), scanned)
        && tip >= u32::from(at)
    {
        return Err("NETWORK_MISMATCH".into());
    }
    // Preflight before any mutation: retained operations bound to the stored bytes keep
    // the wallet on them until each is resolved (abandoned or mined) (#459 I4).
    let successor = new.activation_height(NetworkUpgrade::Nu8).map(u32::from);
    if super::operations::rebind_blocked(conn, successor).map_err(|_| MISMATCH)? {
        return Err("NETWORK_MISMATCH".into());
    }
    let table = |name: &str| -> Result<bool, String> {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [name],
            |r| r.get(0),
        )
        .map_err(|_| MISMATCH.into())
    };
    // Account birthdays embed the bound document's exact bytes, and every later onboarding
    // revalidates them against the bound document. Rewrite each one, in this transaction,
    // only when it is exactly the old preset for this genesis and validates under both
    // documents; anything else refuses the rebind. "fullScan" embeds no document.
    if table("ext_viewing_accounts")? {
        let (from_hex, to_hex, genesis_hex) =
            (hex::encode(from), hex::encode(to), hex::encode(genesis));
        let mut statement = conn
            .prepare("SELECT rowid,metadata FROM ext_viewing_accounts")
            .map_err(|_| MISMATCH)?;
        let rows: Vec<(i64, String)> = statement
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .and_then(Iterator::collect)
            .map_err(|_| MISMATCH)?;
        for (rowid, metadata) in rows {
            let metadata: serde_json::Value =
                serde_json::from_str(&metadata).map_err(|_| "NETWORK_MISMATCH")?;
            let birthday = metadata.get("birthday").ok_or("NETWORK_MISMATCH")?;
            if birthday.as_str() == Some("fullScan") {
                continue;
            }
            if birthday.get("parameters").and_then(|v| v.as_str()) != Some(from_hex.as_str())
                || birthday.get("genesis").and_then(|v| v.as_str()) != Some(genesis_hex.as_str())
            {
                return Err("NETWORK_MISMATCH".into());
            }
            let mut rebound = birthday.clone();
            rebound["parameters"] = to_hex.clone().into();
            crate::birthday::validate(birthday, from.as_bytes(), genesis, &old)
                .and_then(|_| crate::birthday::validate(&rebound, to.as_bytes(), genesis, &new))
                .map_err(|_| "NETWORK_MISMATCH")?;
            let changed = conn
                .execute(
                    "UPDATE ext_viewing_accounts SET metadata=json_set(metadata,'$.birthday.parameters',?1) WHERE rowid=?2 AND length(CAST(json_set(metadata,'$.birthday.parameters',?1) AS BLOB))<=160000",
                    rusqlite::params![to_hex, rowid],
                )
                .map_err(|_| "STORAGE_INIT_FAILED")?;
            if changed != 1 {
                return Err("NETWORK_MISMATCH".into());
            }
        }
    }
    // Every operation stored now was reviewed under the old document: record it, so its
    // review, intent and consent keep those exact bytes and its work is never extended under
    // the new one (#482).
    super::operations::record_rebound(conn, from.as_bytes()).map_err(|_| "STORAGE_INIT_FAILED")?;
    conn.execute(
        "UPDATE ext_wallet_storage SET parameters=?1 WHERE id=1",
        [bytes],
    )
    .map_err(|_| "STORAGE_INIT_FAILED")?;
    Ok(true)
}

pub(super) fn validate(conn: &Connection, bytes: &[u8], genesis: &[u8]) -> Result<bool, String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|_| MISMATCH)?;
    if version != 0 && version != 8 {
        return Err(MISMATCH.into());
    }
    let mut statement = conn
        .prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema")
        .map_err(|_| MISMATCH)?;
    let rows = statement
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?)))
        })
        .map_err(|_| MISMATCH)?;
    let mut actual: BTreeMap<String, Shape> = BTreeMap::new();
    for row in rows {
        let (name, shape) = row.map_err(|_| MISMATCH)?;
        if actual.insert(name, shape).is_some() {
            return Err(MISMATCH.into());
        }
    }
    if actual.is_empty() {
        return if version == 0 {
            Ok(false)
        } else {
            Err(MISMATCH.into())
        };
    }
    let marker = (
        "table".into(),
        "ext_wallet_storage".into(),
        Some(MARKER.into()),
    );
    if actual.get("ext_wallet_storage") != Some(&marker) {
        return Err(MISMATCH.into());
    }
    let mut statement = conn
        .prepare("SELECT id,version,parameters,genesis FROM ext_wallet_storage LIMIT 2")
        .map_err(|_| MISMATCH)?;
    let mut rows = statement.query([]).map_err(|_| MISMATCH)?;
    let row = rows.next().map_err(|_| MISMATCH)?.ok_or(MISMATCH)?;
    let id: i64 = row.get(0).map_err(|_| MISMATCH)?;
    let marker_version: i64 = row.get(1).map_err(|_| MISMATCH)?;
    let parameters: Vec<u8> = row.get(2).map_err(|_| MISMATCH)?;
    let stored_genesis: Vec<u8> = row.get(3).map_err(|_| MISMATCH)?;
    if id != 1
        || marker_version != 1
        || stored_genesis.len() != 32
        || rows.next().map_err(|_| MISMATCH)?.is_some()
    {
        return Err(MISMATCH.into());
    }
    let document = super::super::Document::parse(&parameters).map_err(|_| MISMATCH)?;
    if parameters != bytes || stored_genesis != genesis {
        return Err("NETWORK_MISMATCH".into());
    }
    let mut expected = BTreeMap::from([("ext_wallet_storage".to_string(), marker)]);
    let mut applied = BTreeSet::new();
    if actual.contains_key("schemer_migrations") {
        let metadata = (
            "table".into(),
            "schemer_migrations".into(),
            Some(METADATA.into()),
        );
        if actual.get("schemer_migrations") != Some(&metadata) {
            return Err(MISMATCH.into());
        }
        expected.insert("schemer_migrations".into(), metadata);
        expected.insert(
            "sqlite_autoindex_schemer_migrations_1".into(),
            ("index".into(), "schemer_migrations".into(), None),
        );
        let mut statement = conn
            .prepare(&format!(
                "SELECT id FROM schemer_migrations LIMIT {}",
                catalog::MIGRATIONS.len() + 1
            ))
            .map_err(|_| MISMATCH)?;
        let rows = statement
            .query_map([], |r| r.get::<_, Vec<u8>>(0))
            .map_err(|_| MISMATCH)?;
        for row in rows {
            let id: [u8; 16] = row
                .map_err(|_| MISMATCH)?
                .try_into()
                .map_err(|_| MISMATCH)?;
            let id = u128::from_be_bytes(id);
            if !catalog::MIGRATIONS.iter().any(|m| m.id == id) || !applied.insert(id) {
                return Err(MISMATCH.into());
            }
        }
    }
    if version != if applied.is_empty() { 0 } else { 8 } {
        return Err(MISMATCH.into());
    }
    for migration in catalog::MIGRATIONS
        .iter()
        .filter(|m| applied.contains(&m.id))
    {
        if !migration.dependencies.iter().all(|id| applied.contains(id)) {
            return Err(MISMATCH.into());
        }
        for effect in migration.effects {
            if let Some(object) = effect.object {
                let sql = object.sql.map(|sql| {
                    let upgrade = match effect.name {
                        "v_sapling_shard_scan_ranges" => Some(NetworkUpgrade::Sapling),
                        "v_orchard_shard_scan_ranges" => Some(NetworkUpgrade::Nu5),
                        "v_ironwood_shard_scan_ranges" => Some(NetworkUpgrade::Nu6_3),
                        _ => None,
                    };
                    if let Some(upgrade) = upgrade {
                        let height = document
                            .activation_height(upgrade)
                            .map(|h| u32::from(h).to_string())
                            .unwrap_or_else(|| "NULL".into());
                        sql.replace("@ACTIVATION@", &height)
                    } else {
                        sql.to_string()
                    }
                });
                expected.insert(
                    effect.name.into(),
                    (object.kind.into(), object.table.into(), sql),
                );
            } else {
                expected.remove(effect.name);
            }
        }
    }
    // Admit only this exact owned extension, including its automatic PK indexes.
    if actual.contains_key("ext_viewing_version") {
        for (name, sql) in super::accounts::DEFINITIONS {
            expected.insert(name.into(), ("table".into(), name.into(), Some(sql.into())));
        }
        for table in ["ext_viewing_accounts", "ext_viewing_addresses"] {
            expected.insert(
                format!("sqlite_autoindex_{table}_1"),
                ("index".into(), table.into(), None),
            );
        }
    }
    if actual.contains_key(super::revision::TABLE) {
        expected.insert(
            super::revision::TABLE.into(),
            (
                "table".into(),
                super::revision::TABLE.into(),
                Some(super::revision::SQL.into()),
            ),
        );
    }
    if actual.contains_key(super::creation::TABLE) {
        expected.insert(
            super::creation::TABLE.into(),
            (
                "table".into(),
                super::creation::TABLE.into(),
                Some(super::creation::SQL.into()),
            ),
        );
    }
    // Operation storage (#459): the operation root's exact shape is the version. A v2 root
    // requires the complete v2 operation inventory (every journal table below included),
    // since the upgrade only commits once all of it exists; v1 keeps its historical
    // optional tables. A file is never admitted with a mix of the two.
    let v2 = actual
        .get(super::proposal::TABLE)
        .and_then(|shape| shape.2.as_deref())
        == Some(super::operations::PROPOSALS_V2);
    if v2 {
        expected.insert(
            super::operations::PQ_IMMUTABLE.into(),
            (
                "trigger".into(),
                super::operations::PQ.into(),
                Some(super::operations::PQ_IMMUTABLE_SQL.into()),
            ),
        );
        for (table, sql) in [
            (super::proposal::TABLE, super::operations::PROPOSALS_V2),
            (super::pczt_finalize::TABLE, super::operations::FINALIZED_V2),
            (super::operations::PQ, super::operations::PQ_SQL),
        ] {
            expected.insert(
                table.into(),
                ("table".into(), table.into(), Some(sql.into())),
            );
        }
        for (index, table) in super::operations::V2_INDEXES {
            expected.insert(index.into(), ("index".into(), table.into(), None));
        }
    } else if actual.contains_key(super::proposal::TABLE) {
        expected.insert(
            super::proposal::TABLE.into(),
            (
                "table".into(),
                super::proposal::TABLE.into(),
                Some(super::operations::PROPOSALS_V1.into()),
            ),
        );
        expected.insert(
            "sqlite_autoindex_ext_wallet_proposals_1".into(),
            ("index".into(), super::proposal::TABLE.into(), None),
        );
    }
    if v2 || actual.contains_key(super::pczt_import::TABLE) {
        expected.insert(
            super::pczt_import::TABLE.into(),
            (
                "table".into(),
                super::pczt_import::TABLE.into(),
                Some(super::pczt_import::SQL.into()),
            ),
        );
        expected.insert(
            "sqlite_autoindex_ext_wallet_pczt_artifacts_1".into(),
            ("index".into(), super::pczt_import::TABLE.into(), None),
        );
    }
    if v2 || actual.contains_key(super::pczt_build::TABLE) {
        expected.insert(
            super::pczt_build::TABLE.into(),
            (
                "table".into(),
                super::pczt_build::TABLE.into(),
                Some(super::pczt_build::SQL.into()),
            ),
        );
        expected.insert(
            "sqlite_autoindex_ext_wallet_pczt_1".into(),
            ("index".into(), super::pczt_build::TABLE.into(), None),
        );
    }
    if !v2 && actual.contains_key(super::pczt_finalize::TABLE) {
        expected.insert(
            super::pczt_finalize::TABLE.into(),
            (
                "table".into(),
                super::pczt_finalize::TABLE.into(),
                Some(super::operations::FINALIZED_V1.into()),
            ),
        );
        expected.insert(
            "sqlite_autoindex_ext_wallet_finalized_1".into(),
            ("index".into(), super::pczt_finalize::TABLE.into(), None),
        );
    }
    for (table, sql) in super::payment::DEFINITIONS {
        if v2 || actual.contains_key(table) {
            expected.insert(
                table.into(),
                ("table".into(), table.into(), Some(sql.into())),
            );
            if table != "ext_wallet_submission_meta" {
                expected.insert(
                    format!("sqlite_autoindex_{table}_1"),
                    ("index".into(), table.into(), None),
                );
            }
        }
    }
    if v2 || actual.contains_key(super::proposal::INTENTS) {
        expected.insert(
            super::proposal::INTENTS.into(),
            (
                "table".into(),
                super::proposal::INTENTS.into(),
                Some(super::proposal::INTENTS_SQL.into()),
            ),
        );
        for index in [1, 2] {
            expected.insert(
                format!("sqlite_autoindex_ext_wallet_proposal_intents_{index}"),
                ("index".into(), super::proposal::INTENTS.into(), None),
            );
        }
    }
    if actual.contains_key(super::operations::REBOUND) {
        expected.insert(
            super::operations::REBOUND.into(),
            (
                "table".into(),
                super::operations::REBOUND.into(),
                Some(super::operations::REBOUND_SQL.into()),
            ),
        );
        expected.insert(
            format!("sqlite_autoindex_{}_1", super::operations::REBOUND),
            ("index".into(), super::operations::REBOUND.into(), None),
        );
    }
    // Exact producer text preserves literals and SQLite's indirect rewrites.
    // No view is prepared: legitimate intermediate views can be unselectable.
    if actual != expected {
        return Err(MISMATCH.into());
    }
    if actual.contains_key(super::creation::TABLE) {
        super::creation::validate(conn).map_err(|_| MISMATCH.to_string())?;
    }
    if actual.contains_key(super::revision::TABLE) {
        super::revision::validate(conn).map_err(|_| MISMATCH.to_string())?;
    }
    // Recorded review documents are exact built-in predecessors of the bound one.
    if actual.contains_key(super::operations::REBOUND) {
        let mut statement = conn
            .prepare("SELECT DISTINCT parameters FROM ext_wallet_rebound")
            .map_err(|_| MISMATCH)?;
        let recorded = statement
            .query_map([], |r| r.get::<_, Vec<u8>>(0))
            .and_then(Iterator::collect::<rusqlite::Result<Vec<_>>>)
            .map_err(|_| MISMATCH)?;
        if recorded
            .iter()
            .any(|old| !predecessors(&parameters, genesis).any(|p| p == old.as_slice()))
        {
            return Err(MISMATCH.into());
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Rebinds are direct and unambiguous (#482): each stored document has one successor, no
    // successor is rebound again, and a successor only schedules NU8, which its predecessor
    // left inactive.
    #[test]
    fn preset_rebinds_are_direct_and_only_schedule_nu8() {
        let upgrades = [
            NetworkUpgrade::Overwinter,
            NetworkUpgrade::Sapling,
            NetworkUpgrade::Blossom,
            NetworkUpgrade::Heartwood,
            NetworkUpgrade::Canopy,
            NetworkUpgrade::Nu5,
            NetworkUpgrade::Nu6,
            NetworkUpgrade::Nu6_1,
            NetworkUpgrade::Nu6_2,
            NetworkUpgrade::Nu6_3,
            NetworkUpgrade::Nu7,
        ];
        for (i, (genesis, from, to)) in PRESET_REBINDS.iter().enumerate() {
            let genesis = internal_genesis(genesis);
            assert!(
                PRESET_REBINDS
                    .iter()
                    .enumerate()
                    .all(|(j, (g, f, _))| j == i || f != from || internal_genesis(g) != genesis)
            );
            assert!(PRESET_REBINDS.iter().all(|(_, f, _)| f != to));
            let old = crate::Document::parse(from.as_bytes()).unwrap();
            let new = crate::Document::parse(to.as_bytes()).unwrap();
            for upgrade in upgrades {
                assert_eq!(
                    old.activation_height(upgrade),
                    new.activation_height(upgrade)
                );
            }
            assert_eq!(old.activation_height(NetworkUpgrade::Nu8), None);
            let at = new.activation_height(NetworkUpgrade::Nu8).map(u32::from);
            assert!(at.is_some());
            assert_eq!(successor_nu8(from.as_bytes(), &genesis), at);
            assert!(predecessors(to.as_bytes(), &genesis).any(|p| p == from.as_bytes()));
        }
        // A retired rebind is never offered on open.
        for (g, from, to) in RETIRED_REBINDS {
            assert!(rebind_entry(from.as_bytes(), to.as_bytes(), &internal_genesis(g)).is_none());
        }
        let main = internal_genesis(MAIN_GENESIS);
        assert_eq!(successor_nu8(MAIN_V2.as_bytes(), &main), Some(3_685_000));
        assert_eq!(
            successor_nu8(MAIN_V3_UNSCHEDULED.as_bytes(), &main),
            Some(3_685_000)
        );
        assert_eq!(successor_nu8(MAIN_V3.as_bytes(), &main), None);
        assert_eq!(
            predecessors(MAIN_V3.as_bytes(), &main).collect::<Vec<_>>(),
            [MAIN_V2.as_bytes(), MAIN_V3_UNSCHEDULED.as_bytes()]
        );
        assert_eq!(
            predecessors(MAIN_V3_UNSCHEDULED.as_bytes(), &main).collect::<Vec<_>>(),
            [MAIN_V2.as_bytes()]
        );
        assert_eq!(predecessors(MAIN_V2.as_bytes(), &main).count(), 0);
        assert_eq!(
            predecessors(MAIN_V3.as_bytes(), &internal_genesis(TEST_GENESIS)).count(),
            0
        );
    }
}
