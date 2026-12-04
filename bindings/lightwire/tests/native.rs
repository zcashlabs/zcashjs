use zakura_lightwire::encode_request;
#[test]
fn balance_is_unary_address_list() {
    assert_eq!(
        encode_request("GetTaddressBalance", r#"{"addresses":["a","bc"]}"#).unwrap(),
        [10, 1, 97, 10, 2, 98, 99]
    );
}
#[test]
fn exact_method_requests() {
    for method in ["GetLatestBlock", "GetLightdInfo", "GetMempoolStream"] {
        assert!(encode_request(method, "{}").unwrap().is_empty());
    }
    assert_eq!(
        encode_request(
            "GetTreeState",
            r#"{"height":"18446744073709551615","hash":"0102"}"#
        )
        .unwrap(),
        [
            8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1, 18, 2, 1, 2
        ]
    );
    assert_eq!(
        encode_request("GetTransaction", r#"{"hash":"aabb"}"#).unwrap(),
        [26, 2, 170, 187]
    );
    assert_eq!(
        encode_request("SendTransaction", r#"{"data":"abcd","height":"0"}"#).unwrap(),
        [10, 2, 171, 205]
    );
    assert_eq!(
        encode_request(
            "GetAddressUtxos",
            r#"{"addresses":["a"],"start_height":"3","max_entries":2}"#
        )
        .unwrap(),
        [10, 1, 97, 16, 3, 24, 2]
    );
    assert_eq!(
        encode_request(
            "GetSubtreeRoots",
            r#"{"start_index":3,"shielded_protocol":2,"max_entries":1}"#
        )
        .unwrap(),
        [8, 3, 16, 2, 24, 1]
    );
    assert_eq!(
        encode_request(
            "GetBlockRange",
            r#"{"start":{"height":"1"},"end":{"height":"2"}}"#
        )
        .unwrap(),
        [10, 2, 8, 1, 18, 2, 8, 2]
    );
    assert_eq!(
        encode_request(
            "GetTaddressTransactions",
            r#"{"address":"a","range":{"start":{"height":"1"},"end":{"height":"2"}}}"#
        )
        .unwrap(),
        [10, 1, 97, 18, 8, 10, 2, 8, 1, 18, 2, 8, 2]
    );
}
#[test]
fn response_and_item_decoding_preserves_wire_values() {
    use zakura_lightwire::{decode_item, decode_response};
    let value = |s: String| serde_json::from_str::<serde_json::Value>(&s).unwrap();
    assert_eq!(
        value(decode_response("GetLatestBlock", &[8, 1, 18, 2, 1, 2]).unwrap())["hash"],
        "0102"
    );
    assert_eq!(
        value(
            decode_response(
                "GetTaddressBalance",
                &[8, 255, 255, 255, 255, 255, 255, 255, 255, 127]
            )
            .unwrap()
        )["value_zat"],
        "9223372036854775807"
    );
    assert_eq!(
        value(
            decode_response(
                "GetTransaction",
                &[16, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1]
            )
            .unwrap()
        )["height"],
        "18446744073709551615"
    );
    for m in [
        "GetLightdInfo",
        "GetAddressUtxos",
        "GetTreeState",
        "SendTransaction",
    ] {
        assert!(decode_response(m, &[]).is_ok(), "{m}");
    }
    for m in [
        "GetSubtreeRoots",
        "GetBlockRange",
        "GetTaddressTransactions",
        "GetMempoolStream",
    ] {
        assert!(decode_item(m, &[]).is_ok(), "{m}");
        assert!(decode_response(m, &[]).is_err());
    }
    assert!(decode_item("GetLatestBlock", &[]).is_err());
}
#[test]
fn hostile_wire_rejected_before_decode() {
    use zakura_lightwire::decode_response;
    for wire in [
        vec![8, 128],
        vec![0],
        vec![15],
        vec![10, 0],
        vec![18, 255, 255, 255, 255, 15],
        vec![8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 2],
        vec![128, 128, 128, 128, 16, 0],
    ] {
        assert!(
            decode_response("GetLatestBlock", &wire).is_err(),
            "{wire:?}"
        );
    }
    assert!(decode_response("GetLightdInfo", &[10, 1, 255]).is_err());
    assert!(decode_response("SendTransaction", &[8, 128, 128, 128, 128, 16]).is_err());
    assert!(decode_response("GetTreeState", &[32, 128, 128, 128, 128, 16]).is_err());
    // Duplicate scalars allocate nothing, so only the byte limit bounds them.
    assert!(decode_response("GetLatestBlock", &[8, 0].repeat(8193)).is_ok());
    assert!(decode_response("GetLatestBlock", &vec![0; 4 * 1024 * 1024 + 1]).is_err());
}
#[test]
fn hostile_dto_rejected_before_encoding() {
    for input in [
        r#"{"height":9007199254740993}"#,
        r#"{"height":"01"}"#,
        r#"{"height":"18446744073709551616"}"#,
        r#"{"height":"-1"}"#,
        r#"{"hash":"AA"}"#,
        r#"{"hash":"a"}"#,
        r#"{"height":"1","height":"2"}"#,
        r#"{"unknown":true}"#,
        "null",
        "[]",
    ] {
        assert!(encode_request("GetTreeState", input).is_err(), "{input}");
    }
    let many = format!("{{\"addresses\":[{}]}}", vec!["\"a\""; 8193].join(","));
    assert!(encode_request("GetTaddressBalance", &many).is_err());
    let large = format!("{{\"data\":\"{}\"}}", "aa".repeat(2_000_001));
    assert!(encode_request("SendTransaction", &large).is_err());
    assert!(encode_request("GetTaddressBalanceStream", "{}").is_err());
}
#[test]
fn forward_fields_and_nested_resource_limits() {
    use zakura_lightwire::{decode_item, decode_response};
    // Unknown varint, fixed64, length-delimited, group, fixed32: valid protobuf.
    for tail in [
        vec![160, 6, 1],
        vec![161, 6, 0, 0, 0, 0, 0, 0, 0, 0],
        vec![162, 6, 2, 255, 255],
        vec![163, 6, 8, 1, 164, 6],
        vec![165, 6, 0, 0, 0, 0],
    ] {
        assert!(decode_response("GetLatestBlock", &tail).is_ok(), "{tail:?}");
        for end in 1..tail.len() {
            assert!(
                decode_response("GetLatestBlock", &tail[..end]).is_err(),
                "{tail:?} at {end}"
            );
        }
    }
    assert!(decode_response("GetLatestBlock", &[163, 6, 172, 6]).is_err());
    // Uint32 must not truncate; nested compact block -> transaction -> input.
    assert!(decode_item("GetBlockRange", &[58, 8, 58, 6, 16, 128, 128, 128, 128, 16]).is_err());
    assert!(encode_request("GetBlockRange", r#"{"start":[]}"#).is_err());
    // Valid negative int64 and signed int32 remain exact protocol values.
    let negative = [8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1];
    assert!(
        decode_response("SendTransaction", &negative)
            .unwrap()
            .contains("-1")
    );
    assert!(
        decode_response("GetTaddressBalance", &negative)
            .unwrap()
            .contains("\"-1\"")
    );
}
#[test]
fn independently_generated_python_vectors() {
    use zakura_lightwire::{decode_item, decode_response};
    let fixtures: serde_json::Value = serde_json::from_str(include_str!("golden.json")).unwrap();
    for f in fixtures.as_array().unwrap() {
        let method = f["method"].as_str().unwrap();
        let hex = f["hex"].as_str().unwrap();
        let wire: Vec<u8> = hex
            .as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u8::from_str_radix(std::str::from_utf8(c).unwrap(), 16).unwrap())
            .collect();
        match f["direction"].as_str().unwrap() {
            "request" => assert_eq!(
                encode_request(method, &f["dto"].to_string()).unwrap(),
                wire,
                "{method}"
            ),
            kind => {
                let json = if kind == "item" {
                    decode_item(method, &wire)
                } else {
                    decode_response(method, &wire)
                }
                .unwrap();
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&json).unwrap(),
                    f["dto"],
                    "{method}"
                );
            }
        }
    }
}
#[test]
fn independent_malformed_prefixes() {
    use zakura_lightwire::{decode_item, decode_response};
    let fixtures: serde_json::Value = serde_json::from_str(include_str!("malformed.json")).unwrap();
    let mut count = 0;
    for f in fixtures.as_array().unwrap() {
        let method = f["method"].as_str().unwrap();
        let wire: Vec<u8> = f["hex"]
            .as_str()
            .unwrap()
            .as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u8::from_str_radix(std::str::from_utf8(c).unwrap(), 16).unwrap())
            .collect();
        for end in f["cuts"].as_array().unwrap() {
            let bytes = &wire[..end.as_u64().unwrap() as usize];
            let result = if f["direction"] == "item" {
                decode_item(method, bytes)
            } else {
                decode_response(method, bytes)
            };
            assert!(result.is_err(), "{method} prefix {end}");
            count += 1;
        }
    }
    assert_eq!(count, 1638);
}
#[test]
fn duplicated_nested_messages_cannot_amplify_without_a_bound() {
    use zakura_lightwire::{decode_item, decode_response};
    // Each empty transaction allocates a message even though its encoded body is empty, so it
    // charges the smallest whole transaction (60 bytes) against the 2,000,000-byte block after
    // the 140-byte header: exactly 33,331 fit.
    assert!(decode_item("GetBlockRange", &[58, 0].repeat(33_331)).is_ok());
    assert!(decode_item("GetBlockRange", &[58, 0].repeat(33_332)).is_err());
    // Duplicate singular chain metadata messages merge, preserving earlier distinct fields.
    let v: serde_json::Value =
        serde_json::from_str(&decode_item("GetBlockRange", &[66, 2, 8, 1, 66, 2, 16, 2]).unwrap())
            .unwrap();
    assert_eq!(v["chain_metadata"]["sapling_commitment_tree_size"], 1);
    assert_eq!(v["chain_metadata"]["orchard_commitment_tree_size"], 2);
    // Merging allocates nothing more, so duplicates cost only their bytes.
    assert!(decode_item("GetBlockRange", &[66, 2, 8, 1].repeat(4097)).is_ok());
    // Unknown nested groups count toward the same recursion/field budgets.
    let mut groups = [163, 6].repeat(17);
    groups.extend([164, 6].repeat(17));
    assert!(decode_response("GetLatestBlock", &groups).is_err());
}

#[test]
fn tree_state_response_encoding_preserves_pinned_fields_and_bounds() {
    use zakura_lightwire::{decode_response, encode_tree_state};
    let vectors: serde_json::Value = serde_json::from_str(include_str!("golden.json")).unwrap();
    let vector = vectors
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["method"] == "GetTreeState" && v["direction"] == "response")
        .unwrap();
    let bytes = encode_tree_state(&vector["dto"].to_string()).unwrap();
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, vector["hex"].as_str().unwrap());
    let decoded: serde_json::Value =
        serde_json::from_str(&decode_response("GetTreeState", &bytes).unwrap()).unwrap();
    assert_eq!(decoded, vector["dto"]);
    for text in [
        r#"{"height":"01"}"#,
        r#"{"height":1}"#,
        r#"{"time":4294967296}"#,
        r#"{"orchard_tree":null}"#,
        r#"{"time":1,"time":2}"#,
        r#"{"unknown":0}"#,
        "[]",
    ] {
        assert!(encode_tree_state(text).is_err(), "{text}");
    }
    assert!(
        encode_tree_state(&format!(
            "{{\"orchard_tree\":\"{}\"}}",
            "a".repeat(1024 * 1024 + 1)
        ))
        .is_err()
    );
}

// Protobuf builders for the synthetic blocks below.
fn varint(mut n: u64, out: &mut Vec<u8>) {
    while n > 127 {
        out.push((n as u8 & 127) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}
fn scalar(tag: u64, n: u64, out: &mut Vec<u8>) {
    if n != 0 {
        varint(tag << 3, out);
        varint(n, out);
    }
}
fn nested(tag: u64, body: &[u8], out: &mut Vec<u8>) {
    varint(tag << 3 | 2, out);
    varint(body.len() as u64, out);
    out.extend_from_slice(body);
}
/// A compact transaction shaped like lightwalletd's: index, txid, then Sapling spends (a
/// nullifier) and outputs (cmu, ephemeral key, 52-byte ciphertext prefix).
fn shielded_tx(index: u64, spends: usize, outputs: usize) -> Vec<u8> {
    let mut tx = Vec::new();
    scalar(1, index, &mut tx);
    nested(2, &[3; 32], &mut tx);
    let mut spend = Vec::new();
    nested(1, &[4; 32], &mut spend);
    let mut output = Vec::new();
    nested(1, &[5; 32], &mut output);
    nested(2, &[6; 32], &mut output);
    nested(3, &[7; 52], &mut output);
    for _ in 0..spends {
        nested(4, &spend, &mut tx);
    }
    for _ in 0..outputs {
        nested(5, &output, &mut tx);
    }
    tx
}
fn block(height: u64, time: u64, metadata: (u64, u64), txs: &[Vec<u8>]) -> Vec<u8> {
    let mut block = Vec::new();
    scalar(2, height, &mut block);
    nested(3, &[1; 32], &mut block);
    nested(4, &[2; 32], &mut block);
    scalar(5, time, &mut block);
    for tx in txs {
        nested(7, tx, &mut block);
    }
    let mut meta = Vec::new();
    scalar(1, metadata.0, &mut meta);
    scalar(2, metadata.1, &mut meta);
    nested(8, &meta, &mut block);
    block
}
fn outputs(json: &str) -> usize {
    let v: serde_json::Value = serde_json::from_str(json).unwrap();
    v["vtx"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tx| tx["outputs"].as_array().unwrap().len())
        .sum()
}

#[test]
fn spam_era_mainnet_block_shapes_decode() {
    use zakura_lightwire::decode_item;
    // Mainnet 1800051 as zec.rocks serves it: five transactions, each one spend and 344, 310,
    // 295, 483 and 648 outputs (2,080), and the same encoded length, with synthetic bytes. Its
    // 8,350+ protobuf items stopped sync under the old fixed 8,192-item cap (#429).
    let txs: Vec<_> = [(9, 344), (10, 310), (11, 295), (12, 483), (13, 648)]
        .iter()
        .map(|&(index, n)| shielded_tx(index, 1, n))
        .collect();
    let wire = block(1_800_051, 1_662_533_937, (52_370_298, 4_523_511), &txs);
    assert_eq!(wire.len(), 258_390);
    assert_eq!(
        outputs(&decode_item("GetBlockRange", &wire).unwrap()),
        2_080
    );
    // Mainnet 1750000: two coinbase-like single-output transactions and 20 spam transactions,
    // 2,024 outputs and about 10,000 items.
    let mut txs = vec![shielded_tx(12, 0, 1), shielded_tx(13, 0, 1)];
    for (k, n) in [
        104, 102, 98, 102, 100, 99, 100, 99, 99, 102, 98, 103, 103, 98, 101, 101, 104, 99, 99, 111,
    ]
    .into_iter()
    .enumerate()
    {
        txs.push(shielded_tx(21 + k as u64, 1, n));
    }
    let wire = block(1_750_000, 1_658_762_619, (17_067_001, 1_571_843), &txs);
    assert_eq!(wire.len(), 252_643);
    assert_eq!(
        outputs(&decode_item("GetBlockRange", &wire).unwrap()),
        2_024
    );
}

#[test]
fn every_consensus_sized_block_decodes_and_one_more_element_fails() {
    use zakura_lightwire::decode_item;
    // A 948-byte Sapling output: 140 header bytes, a 10-byte transaction frame and 2,109
    // outputs fit a 2,000,000-byte block; 2,110 cannot, so their compact block is refused.
    let full = block(1, 0, (0, 0), &[shielded_tx(1, 0, 2_109)]);
    assert_eq!(
        outputs(&decode_item("GetBlockRange", &full).unwrap()),
        2_109
    );
    let over = block(1, 0, (0, 0), &[shielded_tx(1, 0, 2_110)]);
    assert!(decode_item("GetBlockRange", &over).is_err());
    // The cheapest valid element is a 9-byte transparent output (value, empty script). One
    // transaction may fill the block, so its compact form (2 MB, 666,000+ items) is a nested
    // field far over 1 MiB and still decodes.
    let txout = |n: usize| {
        let mut tx = Vec::new();
        nested(2, &[3; 32], &mut tx);
        for _ in 0..n {
            nested(8, &[8, 1, 18, 3, 0x51, 0x51, 0x51], &mut tx);
        }
        block(1, 0, (0, 0), &[tx])
    };
    let fits = txout(222_205);
    assert!(fits.len() > 1024 * 1024);
    let json = decode_item("GetBlockRange", &fits).unwrap();
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["vtx"][0]["vout"].as_array().unwrap().len(), 222_205);
    assert!(decode_item("GetBlockRange", &txout(222_206)).is_err());
    // An adversary's cheapest allocation, empty transactions, is bounded the same way above;
    // byte fields stay capped at the largest transaction (a 2,000,001-byte header fails).
    let mut header = Vec::new();
    nested(6, &vec![0; 2_000_001], &mut header);
    assert!(decode_item("GetBlockRange", &header).is_err());
}

#[test]
fn every_consensus_sized_transaction_round_trips() {
    use zakura_lightwire::decode_response;
    // Consensus caps a transaction at 2,000,000 bytes since Sapling. A 1.5 MB one (spam-era
    // transactions with 1,100+ Sapling outputs pass 1 MiB) and one at the cap are sent and
    // fetched unchanged; one byte more is no valid transaction and fails cleanly.
    for size in [1_500_000, 2_000_000] {
        let hex = "ab".repeat(size);
        let sent = encode_request("SendTransaction", &format!("{{\"data\":\"{hex}\"}}")).unwrap();
        let mut wire = Vec::new();
        nested(1, &vec![0xab; size], &mut wire);
        scalar(2, 1_800_051, &mut wire);
        assert_eq!(sent, wire[..sent.len()]);
        let fetched: serde_json::Value =
            serde_json::from_str(&decode_response("GetTransaction", &wire).unwrap()).unwrap();
        assert_eq!(fetched["data"].as_str().unwrap(), hex);
        assert_eq!(fetched["height"], "1800051");
    }
    let over = "ab".repeat(2_000_001);
    assert!(encode_request("SendTransaction", &format!("{{\"data\":\"{over}\"}}")).is_err());
    let mut wire = Vec::new();
    nested(1, &vec![0xab; 2_000_001], &mut wire);
    assert!(decode_response("GetTransaction", &wire).is_err());
    // Strings keep their own 1 MiB limit.
    let mut text = Vec::new();
    nested(1, &vec![b'a'; 1024 * 1024 + 1], &mut text);
    assert!(decode_response("GetLightdInfo", &text).is_err());
}
