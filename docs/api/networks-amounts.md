# Networks, amounts, and identifiers

## Define the network once

Pass the returned `Network` to every client and viewing operation for that chain. It is an SDK-owned value; do not manufacture one with a TypeScript cast.

```ts
import { defineNetwork } from '@zcashlabs/zcash.js';

const mainnet = await defineNetwork(); // same as defineNetwork('mainnet')
const testnet = await defineNetwork('testnet');
```

The package includes genesis hashes and activation schedules through NU8:
NU7 at mainnet 3543405 and testnet 4465026, NU8 (branch `0x42e13092`) at mainnet
3685000 and testnet 4726000. The mainnet height is the one Zakura v1.10.0 schedules
(expected around 17 December 2026, 03:15 UTC); activation follows the height, not the
date. Presets are version-3 parameter documents. Ordinary Ironwood wallets need this
schedule too: from 3685000, a light server correctly on NU8 reports branch `42e13092`,
which an earlier mainnet preset refuses with `NETWORK_MISMATCH`, and transactions for
heights from 3685000 must carry the NU8 branch.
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

Built-in presets are the one exception. A wallet stored under an earlier built-in
preset reopens under the current preset of the same genesis. There are three such
earlier documents: the version-2 mainnet and testnet presets, and the 2.0.0 mainnet
preset (version 3 with `Nu8: null`). Each rebinds directly to the current preset (mainnet
NU8 3685000, testnet 4726000). On open, the stored document is rebound once, in the open
transaction, only when it is byte-for-byte one of those documents and the new document is
byte-for-byte the current preset. The rebind is one-way (the old document then rejects
with `NETWORK_MISMATCH`) and does not touch notes, balances or history. Account birthdays record the
document they were created under; in the same transaction, each one that is exactly the
stored preset is rewritten to the new one, so adding or importing accounts keeps
working afterwards. If any stored birthday is not exactly the stored preset, the
rebind is refused with `NETWORK_MISMATCH` and nothing changes. It is also refused if
the wallet already stores blocks at or above the newly added activation height
(mainnet 3685000, testnet 4726000), since those were scanned under the old rules; restore
such a wallet into a new database. And it is refused, before anything changes, while the wallet
retains any payment operation that is neither abandoned nor mined: its proposal,
review and consent are bound to the old document's exact bytes. The exceptions are
retained payment work only the new preset can settle, described below;
this holds for wallets whose operation storage predates version 2 as well. In every refused case
the wallet stays bound to, and fully usable with, its earlier document; finish
(until mined) or abandon pending payments under it, then open with the new preset.
Since the current SDK's presets name the new schedule, open the wallet under the earlier
document with an explicit definition of exactly its bytes. For a wallet from 2.0.0 on
mainnet:

```ts
import { defineNetwork, encodeNetworkParameters } from '@zcashlabs/zcash.js';

// The 2.0.0 mainnet preset, byte for byte: the current schedule with NU8 inactive.
export async function mainnetBefore201() {
  const mainnet = await defineNetwork('mainnet');
  return defineNetwork({
    identity: 'zcash-mainnet-2.0.0',
    genesisHash: mainnet.genesisHash,
    ...encodeNetworkParameters({
      encoding: 'main', Overwinter: 347500, Sapling: 419200, Blossom: 653600,
      Heartwood: 903000, Canopy: 1046400, Nu5: 1687104, Nu6: 2726400, Nu6_1: 3146400,
      Nu6_2: 3364600, Nu6_3: 3428143, Nu7: 3543405, Nu8: null,
    }),
  });
}
```

For a version-2 wallet, omit the `Nu8` field (a version-2 document). Such a wallet
cannot sync past NU8 activation, and a light server already on NU8 refuses its handshake;
use it only to resolve its pending payments offline.
`operations.abandon` also accepts retained work that can never mine: a signed or
submitted transaction whose every unmined step expired more than the rewind window
(1000 blocks) below the wallet's synced tip, and an unsigned, unsent PCZT built for a
height the new preset makes NU8 (mainnet 3685000 or later, testnet 4726000 or later),
which additionally needs `confirmNoExternalSignature: true` because a copy may have been
signed elsewhere. This now includes wallets stored under the 2.0.0 mainnet preset, whose
successor schedules NU8.
Its PCZT, signed bytes and attempt history stay recorded; after the upgrade such an
abandoned PCZT is reported without inspection, as it no longer parses under NU8.
A wallet under an earlier document cannot sync past NU8 activation, so a wallet that was closed
before its own tip passed a payment's settlement window can no longer resolve that
payment under the earlier document. The upgrade therefore admits, unresolved, a
payment with signed bytes for every step, each with a nonzero expiry height (however
far before activation its settlement window ends), and unfinished retained work (an
unsigned PCZT or partial signing) built for a height below activation, which has the
same consensus branch under both documents. Signed bytes with expiry height 0 are not
admitted. An unsigned PCZT is admitted without checking its expiry; if that expiry is
0 it never lapses, so after the upgrade it can only be resolved by being mined. The exact
signed bytes, PCZTs, attempt history and input reservations are kept. Open with the
new preset and sync: the payment completes if mined, and once the synced tip passes
its expiry by the rewind window it can be abandoned (no confirmation is accepted
before then, since a stored PCZT may have been signed elsewhere). Admitted signed
bytes are never submitted at a height whose consensus branch differs from the one
they were signed for, nor after their expiry: bytes signed before activation for a
height below it may still be submitted, unchanged, until the next block is NU8. Nothing
is rebuilt or re-signed. The rebind records which document each stored operation was
reviewed under, and the operation keeps that review: the same operation ID, proposal,
`reviewCommitment` and reviewed branch (NU7 for bytes signed for a height the new preset
makes NU8). Work reviewed under the earlier document is never extended under the new one:
signing, proving or exporting its PCZT, building or importing one, finalizing it, and the
native `send` all fail with `STALE_PROPOSAL` before reaching a signer. Its signed bytes stay
submittable under the rules above, and submission consent given before the upgrade still
authorizes their recovery through the same endpoint. An unsigned PCZT for a height the new
preset makes NU8 is still refused; abandon it under the earlier document as above.
An identical keyed retry finds an operation committed under any earlier built-in
document of the wallet, including both mainnet predecessors, and returns its original
review; a different intent still conflicts. For a mainnet wallet that 2.0.0 already
rebound once, operations from before that first rebind keep the review 2.0.0 gave them.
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
