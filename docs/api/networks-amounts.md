# Networks, amounts, and identifiers

## Define the network once

Pass the returned `Network` to every client and viewing operation for that chain. It is an SDK-owned value; do not manufacture one with a TypeScript cast.

```ts
import { defineNetwork } from '@zcashlabs/zcash.js';

const mainnet = await defineNetwork(); // same as defineNetwork('mainnet')
const testnet = await defineNetwork('testnet');
```

The package includes genesis hashes and activation schedules through NU8:
NU7 at mainnet 3543405 and testnet 4465026, NU8 at testnet 4726000. Mainnet NU8 is
not scheduled yet, so the mainnet preset sets `Nu8: null` (inactive). Presets are
version-3 parameter documents.
Upgrades through NU6.3 match the bundled `zcash_protocol` 0.10.6; NU7 uses the
deployed activation heights, which that crate still leaves unset. Presets are release-pinned, not
downloaded or inferred from your endpoint. Future upgrades require an updated
SDK or an explicit matching definition. The normal light-client endpoint form
creates this network for you; reuse `light.network` for the wallet.

Use `getConsensusContext({ network, targetHeight })` to derive the branch ID from
that network's schedule. It is synchronous and makes no network requests. Supply
the intended transaction height; it does not choose a height or inspect PCZT bytes.

For a custom deployment, supply the genesis hash and a complete typed schedule:

```ts
import { blockHash, defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';

import type { NetworkParameters } from '@zcashlabs/zcash.js';

export async function loadNetwork(
  identity: string,
  genesisHash: string,
  parameters: NetworkParameters,
) {
  return defineNetwork({
    identity,
    genesisHash: blockHash(genesisHash),
    ...encodeNetworkParameters(parameters),
  });
}
```

For custom definitions, your application supplies the genesis hash and exact
consensus schedule. `encodeNetworkParameters` accepts fields in any order and produces
the canonical bytes and format tag for `defineNetwork`. Every activation field is
required through `Nu6_3`; the encoder does not infer activation heights. An explicit
`Nu7` field selects version 2 of the document. Omitting it retains the exact legacy
version-1 bytes, with NU7 inactive. An explicit `Nu8` field (which requires `Nu7`)
selects version 3; omitting it retains the exact version-2 bytes, with NU8 inactive. The object's `identity` remains a label, not a preset selector.
Full objects replace the preset; they are not partially merged into mainnet.

Preset provenance: [zcash_protocol 0.10.6 consensus](https://docs.rs/zcash_protocol/0.10.6/src/zcash_protocol/consensus.rs.html)
and [Zcash genesis definitions](https://github.com/zcash/zcash/blob/master/src/chainparams.cpp).

Advanced callers can still provide `parametersFormat: 'zcash-js-network/1'` and
`parameters: Uint8Array` directly. Version 2 uses `parametersFormat: 'zcash-js-network/2'`
and requires `Nu7` after `Nu6_3`, including when its value is `null` (inactive).
Version 3 uses `parametersFormat: 'zcash-js-network/3'` and requires `Nu8` after `Nu7`.
The format tag must match the document; every version retains strict validation.
The parameter document is canonical UTF-8 JSON: `encoding` (`main`, `test`, or `regtest`), followed by `Overwinter`, `Sapling`, `Blossom`, `Heartwood`, `Canopy`, `Nu5`, `Nu6`, `Nu6_1`, `Nu6_2`, and `Nu6_3`, in that order. Each upgrade is a nondecreasing activation height or `null`; no activated upgrade may follow an inactive one. Whitespace, duplicate keys, and extra keys are rejected. Obtain the matching document from your deployment configuration; changing a label does not change consensus rules. The [validator](https://github.com/zcashlabs/zcashjs/blob/main/src/network-parameters.ts) defines the exact format.

A wallet database retains its exact network parameter bytes. Adding `Nu7` to an
existing version-1 definition changes that identity, even with the same genesis
hash; opening that database under the new definition rejects with
`NETWORK_MISMATCH`. This change does not provide an automatic schedule migration.
Keep the original database intact and use the account recovery flow with a new
database when changing a custom schedule.

Built-in presets are the one exception. A wallet created with the version-2 mainnet
or testnet preset reopens under the version-3 preset of the same genesis: on open,
the stored document is rebound once, in the open transaction, only when it is
byte-for-byte the previous built-in preset and the new document is byte-for-byte the
current one. The rebind is one-way (the old document then rejects with
`NETWORK_MISMATCH`) and does not touch notes or balances. Account birthdays record the
document they were created under; in the same transaction, each one that is exactly the
previous preset is rewritten to the new one, so adding or importing accounts keeps
working afterwards. If any stored birthday is not exactly the previous preset, the
rebind is refused with `NETWORK_MISMATCH` and nothing changes. It is also refused if
the wallet already stores blocks at or above the newly added activation height
(testnet 4726000), since those were scanned under the old rules; restore such a wallet
into a new database. And it is refused, before anything changes, while the wallet
retains any payment operation that is neither abandoned nor mined: its proposal,
review and consent are bound to the old document's exact bytes. The one exception is
a finalized payment whose settlement window reaches NU8 activation, described below;
this holds for wallets whose operation storage predates version 2 as well. In every refused case
the wallet stays bound to, and fully usable with, the version-2 document; finish
(until mined) or abandon pending payments under it, then open with the new preset.
`operations.abandon` also accepts retained work that can never mine: a signed or
submitted transaction whose every unmined step expired more than the rewind window
(1000 blocks) below the wallet's synced tip, and an unsigned, unsent PCZT built for a
height the new preset makes NU8 (testnet 4726000 or later), which additionally needs
`confirmNoExternalSignature: true` because a copy may have been signed elsewhere.
Its PCZT, signed bytes and attempt history stay recorded; after the upgrade such an
abandoned PCZT is reported without inspection, as it no longer parses under NU8.
A finalized payment whose expiry plus the rewind window reaches the new preset's NU8
activation could never lapse under the version-2 document, which cannot sync past
activation. The upgrade therefore admits it unresolved, with its exact signed bytes and
attempt history: open with the new preset, sync, and once the synced tip passes its
expiry by the rewind window abandon it (or it completes if mined). Bytes signed for NU7
at a height the new preset makes NU8 are read as signed and never submitted again.
Because the rebind runs in the open transaction, an interrupted or refused upgrade
leaves the wallet unchanged and can simply be retried.

## Bootstrap a local regtest endpoint

`readGenesisHash(transport, { signal? })` reads `getblockhash(0)` before a
`Network` or client exists. It returns a validated `BlockHash` and uses the
transport's headers, retries, timeout, and response limit. No custom `fetch`
helper is needed.

This example assumes your node uses the activation schedule shown below;
replace it with your deployment's exact schedule.

```ts
import {
  createPublicClient, defineNetwork, encodeNetworkParameters, httpTransport, readGenesisHash,
} from '@zcashlabs/zcash.js';

export async function connectRegtest(rpcUrl: string) {
  const transport = httpTransport(rpcUrl, {
    sourceId: 'local-regtest', timeoutMs: 15_000,
    readRetry: { attempts: 2, delayMs: 100 }, maxResponseBytes: 4 * 1024 * 1024,
  });
  const genesisHash = await readGenesisHash(transport);
  const network = await defineNetwork({
    identity: 'local-regtest', genesisHash,
    ...encodeNetworkParameters({
      encoding: 'regtest',
      Overwinter: 1, Sapling: 1, Blossom: 1, Heartwood: 1, Canopy: 1,
      Nu5: 1, Nu6: 1, Nu6_1: 1, Nu6_2: 1, Nu6_3: 1, Nu7: 1,
    }),
  });
  const client = createPublicClient({
    network, transport,
    observation: { pollIntervalMs: 1_000, maxBufferedUpdates: 16 },
  });
  const tip = await client.getTip();
  const header = await client.getBlockHeader({ hash: tip.hash });
  return { client, tip, header };
}
```

Discovery reports the endpoint's identity; it does not authenticate that endpoint
against an independently trusted chain. For a known chain, supply its configured
genesis hash instead (or use the mainnet/testnet presets). The public client still
independently reads and hashes the genesis header on its first query and rejects
a mismatch. Discovery does not infer activation heights or change consensus rules.

## Keep money exact

```ts
import { accountIndex, blockHash, diversifierIndex, formatZec, parseZec, txId } from '@zcashlabs/zcash.js';

export function paymentInputs(zec: string, transactionHex: string, blockHex: string) {
  return {
    amount: parseZec(zec),
    displayAmount: formatZec(parseZec(zec)),
    transaction: txId(transactionHex),
    block: blockHash(blockHex),
    account: accountIndex(0),
    addressIndex: diversifierIndex(0n),
  };
}
```

One ZEC is 100,000,000 zatoshis. Avoid `Number(zec) * 100000000`: floating-point rounding can change a payment. For application JSON, convert bigint fields to decimal strings explicitly; native `JSON.stringify` cannot serialize bigint.

`txId` and `blockHash` validate **display-order** hexadecimal identifiers. Account IDs come from `wallet.accounts` records; an account index is a derivation index, not a database account ID. Address derivation indices are bigint values validated by `diversifierIndex`.

The supported pool names are `transparent`, `sapling`, and `ironwood`. An `orchard` receiver encoding may appear in address inspection; it is not a selectable pool name.
