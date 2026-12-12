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
