//! Allocation-free framing checks run before prost. Limits are codec policy, not consensus,
//! except the decode budget, which is derived from consensus so every valid block fits.
pub const MAX_MESSAGE: usize = 4 * 1024 * 1024;
/// A string field (addresses, tree states, server text).
pub const MAX_STRING: usize = 1024 * 1024;
/// A byte field. The largest is a whole transaction (`RawTransaction.data`), which consensus
/// caps at the block size since Sapling (`MAX_TX_SIZE_AFTER_SAPLING`), so every valid
/// transaction can be fetched and sent (#429). The 4 MiB message limit still bounds the total.
pub const MAX_BYTES: usize = MAX_BLOCK_BYTES;
/// Request DTOs only: no block ever passes through the JSON entry points.
pub const MAX_DTO_ITEMS: usize = 8192;
pub const MAX_DEPTH: usize = 16;

// Decode budget (#429).
//
// prost allocates a struct for every element of a repeated message field, however few bytes
// encode it: an empty `CompactTx` is 2 wire bytes but about 300 bytes of struct and JSON. A
// fixed item cap (8,192) bounded that, but real blocks exceed it: mainnet 1800051 has 2,080
// Sapling outputs, 8,495 items. So each allocated element is charged the minimum number of
// bytes the thing it represents occupies in a full block, and a message may charge at most
// `MAX_BLOCK_BYTES`, the consensus block size limit. Every compact block of a valid block fits,
// since each charge is a lower bound on bytes of that block that no other charge covers. Memory
// stays bounded by bytes: the cheapest element per charged byte, an empty `TxOut` (about 70
// bytes of struct and JSON for 9 charged), keeps decoding under about 8 x 2 MB, plus the
// copied byte fields, which the 4 MiB message limit already bounds.

/// Consensus `MAX_BLOCK_SIZE`: no Zcash block, header and transactions, exceeds it.
pub const MAX_BLOCK_BYTES: usize = 2_000_000;
/// Header fields before the Equihash solution: version, three hashes, time, bits, nonce.
const BLOCK_HEADER: usize = 4 + 32 + 32 + 32 + 4 + 4 + 32;
/// Fields of every transaction format outside its inputs, outputs and bundles: a 4-byte
/// header, the two transparent counts and a 4-byte lock time (v1 has no more).
const TX_FIXED: usize = 4 + 1 + 1 + 4;
/// Smallest whole transaction: v1 with one input with an empty script and one output with an
/// empty script. Later formats add fields; one that has no transparent input carries a
/// shielded spend or JoinSplit instead, which is larger. A coinbase has an input too.
const TX_MIN: usize = TX_FIXED + TXIN_MIN + TXOUT_MIN;
/// Outpoint (32 + 4), script length, empty script, sequence.
const TXIN_MIN: usize = 32 + 4 + 1 + 4;
/// Value, script length, empty script.
const TXOUT_MIN: usize = 8 + 1;
/// v5 Sapling spend: cv, nullifier, rk, Groth16 proof, spend authorization signature (v4 adds
/// its own 32-byte anchor).
const SAPLING_SPEND: usize = 32 + 32 + 32 + 192 + 64;
/// Sapling output: cv, cmu, ephemeral key, 580-byte note and 80-byte outgoing ciphertexts,
/// Groth16 proof. The same in v4 and v5.
const SAPLING_OUTPUT: usize = 32 + 32 + 32 + 580 + 80 + 192;
/// Orchard-protocol action (Orchard and Ironwood bundles share the serialization): cv,
/// nullifier, rk, cmx, ephemeral key, both ciphertexts, and its spend authorization signature.
/// The bundle's proof adds more per action; it is left out so the bound needs no proof rule.
const ACTION: usize = 32 + 32 + 32 + 32 + 32 + 580 + 80 + 64;
/// Elements that are not parts of one block (a UTXO list's entries, a request's strings): about
/// 8,192 fit, as under the old fixed cap.
const UNPRICED: usize = MAX_BLOCK_BYTES / 8192;

/// What one element of `kind` charges: at least `minimum`, and at least `fixed` plus what its
/// own elements charge. Both are lower bounds on the bytes of the block it comes from.
fn charge(kind: &str) -> (usize, usize) {
    match kind {
        "CompactBlock" => (BLOCK_HEADER, 0),
        "CompactTx" => (TX_FIXED, TX_MIN),
        "CompactTxIn" => (0, TXIN_MIN),
        "TxOut" => (0, TXOUT_MIN),
        "CompactSaplingSpend" => (0, SAPLING_SPEND),
        "CompactSaplingOutput" => (0, SAPLING_OUTPUT),
        "CompactOrchardAction" => (0, ACTION),
        _ => (0, UNPRICED),
    }
}
pub struct Field {
    pub tag: u32,
    pub name: &'static str,
    pub kind: &'static str,
    pub repeated: bool,
}
include!("schema.rs");
fn err<T>() -> Result<T, String> {
    Err("invalid or resource-limited protobuf".into())
}
fn varint(b: &[u8], p: &mut usize) -> Result<u64, String> {
    let mut n = 0;
    for i in 0..10 {
        let c = *b.get(*p).ok_or("truncated varint")?;
        *p += 1;
        if i == 9 && c > 1 {
            return err();
        }
        n |= u64::from(c & 127) << (i * 7);
        if c < 128 {
            return Ok(n);
        }
    }
    err()
}
fn take<'a>(b: &'a [u8], p: &mut usize, n: usize) -> Result<&'a [u8], String> {
    let end = p.checked_add(n).ok_or("length overflow")?;
    let part = b.get(*p..end).ok_or("truncated field")?;
    *p = end;
    Ok(part)
}
fn scalar(kind: &str, n: u64) -> Result<(), String> {
    match kind {
        "uint32" if n > u32::MAX as u64 => err(),
        "int32" if n > i32::MAX as u64 && n < (i32::MIN as i64) as u64 => err(),
        _ => Ok(()),
    }
}
fn is_scalar(k: &str) -> bool {
    matches!(k, "uint32" | "uint64" | "int32" | "int64" | "bool")
}
/// Validates one message body and returns what its elements charge (see `charge`).
fn walk(
    b: &[u8],
    p: &mut usize,
    name: &str,
    depth: usize,
    group: Option<u32>,
) -> Result<usize, String> {
    if depth > MAX_DEPTH {
        return err();
    }
    let mut charged = 0usize;
    while *p < b.len() {
        let key = varint(b, p)?;
        let tag = key >> 3;
        let wire = key & 7;
        if tag == 0 || tag > 0x1fff_ffff {
            return err();
        }
        if wire == 4 {
            return if group == Some(tag as u32) {
                Ok(charged)
            } else {
                err()
            };
        }
        let f = fields(name).iter().find(|f| u64::from(f.tag) == tag);
        if let Some(f) = f {
            let expected = if is_scalar(f.kind) { 0 } else { 2 };
            if wire != expected && !(wire == 2 && expected == 0 && f.repeated) {
                return err();
            }
        }
        match wire {
            0 => {
                let n = varint(b, p)?;
                if let Some(f) = f {
                    scalar(f.kind, n)?;
                }
            }
            1 => {
                take(b, p, 8)?;
            }
            2 => {
                let n = usize::try_from(varint(b, p)?).map_err(|_| "length overflow")?;
                // A nested message is bounded by the message limit and the decode budget: one
                // transaction may fill a 2 MB block, so its compact form can exceed MAX_BYTES.
                let limit = match f.map(|f| f.kind) {
                    Some("string") => MAX_STRING,
                    Some(k) if !is_scalar(k) && k != "bytes" => MAX_MESSAGE,
                    _ => MAX_BYTES,
                };
                if n > limit {
                    return err();
                }
                let part = take(b, p, n)?;
                if let Some(f) = f {
                    if f.kind == "string" {
                        std::str::from_utf8(part).map_err(|_| "invalid UTF-8")?;
                    } else if is_scalar(f.kind) {
                        let mut q = 0;
                        while q < part.len() {
                            scalar(f.kind, varint(part, &mut q)?)?;
                        }
                    } else if f.kind != "bytes" {
                        let inner = walk(part, &mut 0, f.kind, depth + 1, None)?;
                        // A repeated element allocates; a repeated singular message merges.
                        charged += if f.repeated {
                            element(f.kind, inner)
                        } else {
                            inner
                        };
                    }
                    if f.repeated && matches!(f.kind, "bytes" | "string") {
                        charged += UNPRICED;
                    }
                }
            }
            3 if f.is_none() => {
                charged += walk(b, p, "", depth + 1, Some(tag as u32))?;
            }
            5 => {
                take(b, p, 4)?;
            }
            _ => return err(),
        }
        // Each term is at most the budget, so checking here also rules out overflow.
        if charged > MAX_BLOCK_BYTES {
            return err();
        }
    }
    if group.is_some() { err() } else { Ok(charged) }
}
fn element(kind: &str, inner: usize) -> usize {
    let (fixed, minimum) = charge(kind);
    (fixed + inner).max(minimum)
}
pub fn wire(bytes: &[u8], name: &str) -> Result<(), String> {
    if bytes.len() > MAX_MESSAGE {
        return err();
    }
    let inner = walk(bytes, &mut 0, name, 0, None)?;
    if element(name, inner) > MAX_BLOCK_BYTES {
        return err();
    }
    Ok(())
}
/// Bound JSON before serde allocates strings, vectors or trees.
pub fn json(text: &str, name: &str) -> Result<(), String> {
    if text.len() > MAX_MESSAGE * 2 || !text.trim_start().starts_with('{') {
        return Err("expected bounded DTO record".into());
    }
    let (mut quoted, mut escaped, mut len, mut depth, mut items) =
        (false, false, 0usize, 0usize, 0usize);
    for c in text.bytes() {
        if quoted {
            len += 1;
            if len > MAX_BYTES * 2 + 1 {
                return Err("DTO string limit".into());
            }
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if c == b'"' {
                quoted = false;
            }
        } else {
            match c {
                b'"' => {
                    quoted = true;
                    len = 0;
                }
                b'{' | b'[' => {
                    depth += 1;
                    items += 1;
                    if depth > MAX_DEPTH {
                        return Err("DTO depth limit".into());
                    }
                }
                b'}' | b']' => {
                    depth = depth.saturating_sub(1);
                }
                b',' => items += 1,
                _ => {}
            }
            if items > MAX_DTO_ITEMS {
                return Err("DTO item limit".into());
            }
        }
    }
    let value: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    record(&value, name)
}
fn record(value: &serde_json::Value, name: &str) -> Result<(), String> {
    let map = value.as_object().ok_or("expected DTO record")?;
    for (key, value) in map {
        let f = fields(name)
            .iter()
            .find(|f| f.name == key)
            .ok_or("unknown DTO field")?;
        if f.repeated {
            for item in value.as_array().ok_or("expected DTO array")? {
                field(item, f.kind)?;
            }
        } else if value.is_null() && !is_scalar(f.kind) && f.kind != "bytes" && f.kind != "string" {
        } else {
            field(value, f.kind)?;
        }
    }
    Ok(())
}
fn field(v: &serde_json::Value, k: &str) -> Result<(), String> {
    if k == "bytes" || k == "string" {
        let s = v.as_str().ok_or("expected DTO string")?;
        if s.len()
            > if k == "bytes" {
                MAX_BYTES * 2
            } else {
                MAX_STRING
            }
        {
            return Err("DTO field limit".into());
        }
        Ok(())
    } else if is_scalar(k) {
        Ok(())
    } else {
        record(v, k)
    }
}
