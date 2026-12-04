# Running tests

For development use Node ^22.13.0 or >=24, as required by ESLint, and the
[source-build prerequisites](../docs/api/building-locally.md). From a fresh checkout:

```sh
npm ci
npm run check
```

`check` runs lint, builds `dist/`, and runs `tests/*/*.test.js` with four files
at a time. `npm test` omits lint; `npm run test:sdk` runs only SDK tests.
The first build compiles Rust; later builds reuse verified native output.
No live blockchain endpoint is needed.
The `SDK regression` workflow runs this command on Linux for pull requests and
main-branch pushes. Fork workflows may need maintainer approval before running.

The network-parameter tests also migrate genuine RC4 databases containing
prepared and finalized payments; see [fixture provenance](fixtures/nu7/README.md).

Native integration tests execute the pinned WASM in [fixtures/](fixtures/README.md).
Missing or modified fixtures fail rather than silently skipping native coverage.
All source-under-test imports use the current repository's `dist/` directory.
When invoking a test file directly, run `npm run build` first.

`tests/wallet/bundled.test.js` also opens the shipped runtime and verifies the
included proving files offline, without explicit runtime or asset-loader options.
The packed Node consumer rejects missing/corrupted installed WASM.

For a fresh, genuinely installed Node/Vite/Firefox consumer, run:

```sh
npm run test:package:browser
```

This installs the tarball and npm dependencies in a new sibling project, builds
a nested-base Vite application, checks lazy network loading and OPFS persistence
for both legacy `/1` and NU7 `/2` network documents,
and retains `result.json`, asset sizes, a tarball digest and Node memory snapshots.
It needs registry access, Firefox and geckodriver. This is not a live-chain test;
the separate [testnet application](../examples/testnet/README.md) requires funding
and the appropriate network endpoint. Publication and live acceptance status are
tracked in [the release report](../docs/planning/single-import-release.md).

For an opt-in runtime recovery check, close a testnet wallet containing an
observed finalized payment, let it fall behind the chain, then run:

```sh
node tests/wallet/runtime-recovery-live.js /absolute/path/to/closed-wallet revision
node tests/wallet/runtime-recovery-live.js /absolute/path/to/closed-wallet source-change
```

Each run locks and copies the database into a private temporary directory, then
tests the bundled native runtime without submitting a payment or changing the
original wallet. `revision` records a real native observation between planning
and ingest, verifies stale-plan rejection, and requires successful replanning.
`source-change` injects one synthetic changed predecessor into a live source and
requires a fresh validated pass. Both retain transaction identity and attempts;
the latter is not a simulated consensus reorg. The temporary copy is removed on
exit. These checks require the public testnet endpoint, not recovery material.

`node --test --test-force-exit tests/wallet/testnet-scan-budget.check.js` syncs two fresh testnet wallets
across heights 4683842 and 4688444, whose busy blocks overrun the native per-batch
note-commitment budget (#355), and requires each to reach its target. It needs the
public testnet endpoint (or `ZCASHJS_TESTNET_ENDPOINT`).

`npm run test:package:node` runs only the clean installed Node portion, without
building or launching the browser application. To compare the same installed
engine loaded locally versus externally, run
`node scripts/compare-wallet-memory.js CONSUMER CERT KEY` with that retained
consumer and a locally trusted TLS certificate/key. The child processes trust
only the supplied additional CA; certificate verification is not disabled.

## React Native checks

`npm run test:react-native` (after `npm run build`) builds the pinned native library
for the host. It runs the shared viewing, birthday, PCZT and signer checks, native
wallets and the example app's device checks against `dist/react-native` with
WebAssembly, workers, WebCrypto, `structuredClone`, `TextDecoder`, `AbortSignal.any`
and `JSON.parse` source text removed. It also opens an encrypted Node wallet natively
and back (`tests/react-native/*.check.js`).

`npm run test:hermes` runs `dist/react-native` on the Hermes engine React Native pins,
through the real JSI module and React Native's Babel preset. It needs `npm run build`,
the Rust toolchain (it builds the native host library, as `test:react-native` does),
cmake, make, g++, git, ICU (`libicu-dev`) and network access; the first run clones and
builds Hermes under `build/hermes-check/` and reuses it later.

Reload safety (#279, #280) is covered by `test:hermes` (`tests/react-native/hermes/reload.js`),
which destroys and recreates the JS runtime itself. In an app it can only be exercised in
a Debug build: in a Release build `DevSettings.reload()` does nothing, and the example
app's Maestro flows in CI are Release builds, so they never reload. A device check of
reloading mid-sync or mid-vote must run a Debug build (#432).

## Voting checks

`npm run test:voting` (after `npm run build`) runs `@zcashlabs/zcash.js-voting` against
fixtures of Valar's staging config and round: on the React Native build with the host
voting library (`tests/react-native/voting.check.js`), on Node with the WASI voting engine
(`tests/voting/node.check.js`), and in headless Firefox (`tests/voting/browser.check.js`).
It builds the host and WASI voting engines from `bindings/` on first use, so it needs the
Rust toolchain and a C compiler, plus Firefox and a compatible geckodriver on PATH (or
`GECKODRIVER`). The unit tests in `tests/voting/*.test.js` run with `npm test`.

`test:voting` also runs the guide's copyable React Native modules
(`tests/react-native/guide-modules.check.js`): `MobileWallet` from
`docs/api/react-native-wallet.md`, `VotingSession` from `docs/api/voting.md` and
`ForegroundWallet` from `docs/api/platforms.md`, compiled from the markdown and run offline
on the host voting library, with stand-ins for the Expo modules and `AppState`. With
`ZCASHJS_GUIDE_LIVE=1` it also restores and creates a `MobileWallet` account on testnet
through `testnet.zec.rocks` and syncs both to the tip; no funds are needed.

Those checks stop where the round needs the wallet's notes (`needs_bundle_setup`): the rest
of the pipeline needs notes at a snapshot, a PIR fleet over the chain's nullifiers and a vote
chain. Without them, `cargo test --release -p zcashjs-bindings-voting --test proofs` (in
`bindings/`) proves a delegation (ZKP1) for a real note, appends its vote authority note to
a vote commitment tree and proves a vote (ZKP2) from it, with the circuits the engine proves
with, and checks both against their verifiers and pinned public inputs.

### Live voting run (opt-in)

`npm run test:voting:live` (after `npm run build`) runs the whole flow through the public
API against a live stack: it imports a funded account, syncs it to an open round's snapshot,
delegates its notes (ZKP1, with private PIR queries), votes the round's first proposal (ZKP2,
the others skipped), casts on the vote chain and runs the round until at least one share is
delivered to a helper. It runs on Node with the WASI voting engine and in the simulated React
Native environment with the voting host library (built on first use, as `test:voting` does).
Every test is skipped unless these are set:

| Variable | Value |
| --- | --- |
| `ZCASHJS_VOTING_LIVE_CONFIG` | The static voting config URL, pinned with `?checksum=sha256:...`. Its dynamic config must authenticate an open round. |
| `ZCASHJS_VOTING_LIVE_LIGHTWALLETD` | A lightwalletd endpoint for the round's network, such as `https://testnet.zec.rocks:443`. |
| `ZCASHJS_VOTING_LIVE_MNEMONIC_FILE` | A file holding the funded wallet's mnemonic. It is read, never printed. |
| `ZCASHJS_VOTING_LIVE_BIRTHDAY` | A height at or before the account's first funding. |

Optional: `ZCASHJS_VOTING_LIVE_NETWORK` (`testnet` by default), `ZCASHJS_VOTING_LIVE_ROUND`
(a round id; by default the first `ACTIVE` round the config authenticates),
`ZCASHJS_VOTING_LIVE_PLATFORMS` (`node,react-native` by default) and
`ZCASHJS_VOTING_LIVE_ACCOUNTS` (the account index each platform uses, in the same order;
`0,1` by default). Each account must hold notes at the snapshot and must not have delegated
in the round yet, because a note's weight is delegated once per round.
`ZCASHJS_VOTING_LIVE_STATE_DIR` keeps the wallets and voting hotkeys between runs (a rerun
then resumes the round with the same hotkey instead of syncing again); by default each run
uses a temporary directory and removes it. `ZCASHJS_VOTING_LIVE_BUDGET_SECONDS` bounds the
round passes (1800 by default). For a vote chain or PIR server behind a locally trusted
certificate, pass it with `NODE_EXTRA_CA_CERTS`.

The run asserts that the account was eligible, that its delegation fetched nullifier proofs
from the PIR server, that a delegation and vote were cast (`delegate-and-cast-vote-batch` or
the separate delegation and cast routes), that at least one share reached a helper, and that
the round ended with nothing left to do but delayed share work. Delayed shares are released
by one more pass with `nowSeconds` near the round's end.

## Optional browser and TLS tests

The Node suite includes mocked browser-runner lifecycle checks and a VM bundle
check. Those do not claim real browser coverage. Actual browser runners require
Linux, Firefox, and a compatible geckodriver on PATH. Set `GECKODRIVER` to choose
another driver executable; let that driver select its Firefox executable.

```sh
npm run test:sdk:real-firefox
npm run build
node tests/clients/grpc-web-browser.js
node tests/clients/public-chain-reads-browser.js
node tests/clients/public-block-reads-browser.js
node tests/clients/public-transaction-reads-browser.js
node tests/clients/light-chain-reads-browser.js
node tests/clients/light-transparent-reads-browser.js
node tests/clients/light-server-observation-browser.js
node tests/wallet/host-browser.js
```

These use local fixture servers and write logs/profiles under the ignored
`.local/tests/` directory by default. Existing per-runner `*_LOGS` and `*_SCRATCH`
environment variables override output locations only. Build overrides have been
removed so a runner cannot accidentally test a stale SDK build.

The artifact HTTPS test explicitly skips unless `ARTIFACT_TLS_CERT` and
`ARTIFACT_TLS_KEY` name local certificate/key files. To run it, provide those
variables and trust the test certificate for that Node process with
`NODE_EXTRA_CA_CERTS`. Never commit the private key. The artifact browser runner
also requires `ARTIFACT_WEBDRIVER` and a Firefox profile that trusts the certificate;
it does not disable certificate validation. See its entrypoint in
`runtime/artifacts-browser.js` for the optional hostname/profile variables.

The proving-cache test skips unless `PCZT_PROVING_PARAMETERS` names a directory
containing the canonical Sapling parameters. After building, run it with:

```sh
PCZT_PROVING_PARAMETERS="$PWD/.cache/proving" node --test tests/wallet/proving.test.js
```

Documentation checks remain available as `npm run docs:typecheck`,
`npm run docs:check-recovery`, `npm run docs:build` and `npm run docs:validate`. Run
`docs:validate` after `docs:build`: it checks the existing `docs/.vitepress/dist`.

Advanced wallet runtime runners accept explicitly supplied runtime packages and proving
parameters through `WALLET_*` variables. Those optional runs are separate from the
self-contained Node suite and default OPFS bridge test; TLS runs also require
`WALLET_TLS_KEY` and `WALLET_TLS_CERT`.

Advanced signer runs read `bundle/tests/signer-fixture.json` from the supplied
native packet, or `WALLET_SIGNER_FIXTURE`; its original receipt hash is still required.

For native Regtest lifecycle and real external wallet coverage, see [Native Regtest tests](../docs/api/testing.md). `tests/testing/` uses a disposable loopback CLI fixture; the optional `tests/integration/ths-testing.mjs` needs an installed native THS runtime.
