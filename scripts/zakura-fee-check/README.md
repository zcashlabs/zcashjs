# Zakura relay fee check

An opt-in check, outside the SDK build and the bindings workspace: the post-quantum
transactions the native engine finalizes must pass the mempool fee policy of the Zakura
release that activates NU8 on mainnet (v1.10.0). It runs Zakura's own code
(`zakura-chain`'s `zip317::unpaid_actions` and `zip317::mempool_checks`, as its transaction
verifier applies them to a v7 transaction's stated fee), not a copy of the formula. It also
shows that the pinned Common's v7 encoding parses under Zakura's.

From `bindings/`, write the fixture with the core test, then run the check on it:

```sh
WALLET_TEST_ROOT=$(mktemp -d) PCZT_PROVING_PARAMETERS=$PWD/../.cache/proving \
  ZAKURA_FEE_FIXTURE=$PWD/../.cache/fee-fixture.json \
  cargo test --locked -p zcashjs-bindings-core --features wallet-storage --lib -- pq_fee_quotes_are_the_finalized_fees
cargo run --locked --release --manifest-path ../scripts/zakura-fee-check/Cargo.toml -- ../.cache/fee-fixture.json
```

The fixture holds synthetic regtest transactions only. The check prints each route's quoted
fee, the fee the transaction states, Zakura's conventional actions and minimum fee, and
fails on any refusal or on a stated fee that differs from the quote.
