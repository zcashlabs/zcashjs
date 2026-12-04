# Contributing

Use Node 22.23.4 (pinned in `.nvmrc`). Install the [source-build prerequisites](docs/api/building-locally.md).

## Workflow

Sync local `main` before starting work, create a focused branch, and open a separate PR for each issue. Describe the behavior changed, the checks run, and any remaining limitations. Link a resolved issue with `Closes #...`.

```sh
npm ci
npm run check
npm run docs:typecheck
npm run docs:check-recovery
npm run docs:build
npm run docs:validate   # after docs:build
```

Run checks relevant to the change. [tests/README.md](https://github.com/zcashlabs/zcashjs/blob/main/tests/README.md) explains native fixtures, actual browser runners, and optional runtime/proving workloads. Keep experiments and logs in ignored scratch directories. Do not use real funds or live private wallet data as test fixtures.

## Rust and JavaScript together

The Rust core lives in `bindings/` and builds with the SDK, so a binding change and the
JavaScript that uses it land in one pull request. Commit `bindings/` changes before
building: the native build names its exact source tree. See
[Work on the Rust workspace](docs/api/building-locally.md#work-on-the-rust-workspace).

CI runs by path:

| Workflow | Runs for | Checks |
| --- | --- | --- |
| `sdk.yml` | everything except `docs/**` | lint, build, Node tests; Node storage on macOS and Windows |
| `bindings.yml` | `bindings/**` | xtask tests, codec generation, one Zakura version, cargo-deny (licenses, advisories, sources), core and native tests, C ABI, native/WebAssembly parity, owner lease on Linux, macOS and Windows |
| `react-native.yml` | everything except `docs/**` | Hermes-like simulation and the real Hermes run; the C++ module compiled against React Native 0.79 (the minimum) and 0.88 headers; native builds and example apps only for changes that can reach a device (`bindings/` crates, xtask or lockfile, every `packages/react-native*` package, `src/runtime`, the example app, React Native build scripts) |
| `reproducible.yml` | weekly and on demand | two clean builds produce byte-identical WebAssembly |
| `docs.yml` | every pull request | guide typecheck, build and link validation |

Run the React Native checks locally with `npm run test:react-native` (Hermes-like, against
the native host library) and `npm run test:hermes` (the Hermes engine through the JSI
module). Parity and the C ABI test run from `bindings/`, as described in
[`bindings/BUILDING.md`](https://github.com/zcashlabs/zcashjs/blob/main/bindings/BUILDING.md).

## API and documentation

`src/index.ts` owns package exports; `src/types.ts` owns shared contracts. The developer guide lives in `docs/api` and uses `SUMMARY.md` for VitePress sidebar navigation. Update usage examples alongside API changes. Displayed TypeScript fences are checked against the actual package entry by `npm run docs:typecheck`.

Use `npm run docs:dev` to edit the guide and `npm run docs:preview` to preview its build at `http://127.0.0.1:4173/`. The older host specifications and example files are retained for internal reference. Planning/research record historical decisions, not alternate current APIs or standing deployment instructions.

## Review standards

Prefer deletion and direct code over extra forwarding layers. Preserve input ownership, cancellation, resource limits, completion receipts, and payment durability. Existing tests should protect observable behavior; avoid tests that merely duplicate implementation structure or assert documentation wording.

## Sensitive reports

Keep mnemonics, passphrases, spending/viewing keys, wallet databases, PCZTs, credentials, and private account/transaction data out of issues, logs, and screenshots. Reproduce problems with synthetic data and sanitized error codes. Contact the repository maintainers privately before sharing sensitive security details.

## Distribution

Maintainers handle publication. Retain the MIT license and third-party notices when distributing artifacts.
