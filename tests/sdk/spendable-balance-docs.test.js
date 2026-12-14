// The documented spendable-balance calculation (docs/api/queries.md) keeps funding sources
// apart and never reports unavailable Bonsai coverage as zero (#455 I9).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { stripTypeScriptTypes } from 'node:module';

const doc = readFileSync(new URL('../../docs/api/queries.md', import.meta.url), 'utf8');
const block = [...doc.matchAll(/^```ts\n([\s\S]*?)^```/gm)].map(m => m[1])
  .find(code => code.includes('export function spendableBySource'));

const load = async () => {
  assert.ok(block, 'queries.md documents spendableBySource');
  const js = stripTypeScriptTypes(block);
  return (await import(`data:text/javascript,${encodeURIComponent(js)}`)).spendableBySource;
};
const buckets = spendable => ({ total: spendable + 1n, spendable, locked: 1n, changePendingConfirmation: 0n, pendingSpendability: 0n, uneconomic: 0n });
const balance = bonsai => ({
  accountId: 'a', scan: { scanComplete: true },
  ...(bonsai === undefined ? {} : { bonsai }),
  amounts: {
    total: 0n, uneconomic: 0n, observedTotal: 0n,
    transparent: { regular: buckets(700n), coinbase: buckets(900n) },
    sapling: buckets(300n), ironwood: buckets(500n), unsupportedLegacy: null,
  },
});
const policy = { spendPools: ['sapling', 'ironwood'], transparent: 'disallow' };

test('mixed Ironwood/Sapling with Bonsai coverage missing: per-source figures, Bonsai unknown', async () => {
  const spendableBySource = await load();
  for (const bonsai of [undefined, { coverage: 'incomplete' }]) {
    assert.deepEqual(spendableBySource(balance(bonsai), policy),
      { policySapling: 300n, policyIronwoodTransparent: 500n, ironwood: 500n, bonsai: null });
  }
  // From NU8 Sapling and Ironwood cannot fund one payment: no figure is their 800n sum.
  assert.ok(!Object.values(spendableBySource(balance(), policy)).includes(800n));
  assert.equal(spendableBySource({ ...balance(), amounts: null }, policy), null);
});

test('complete Bonsai coverage reports its own figure, including a real zero', async () => {
  const spendableBySource = await load();
  const tip = { tipHeight: 1, tipHash: '00', locked: 0n, pending: 0n, total: 0n };
  assert.equal(spendableBySource(balance({ coverage: 'complete', ...tip, spendable: 200n }), policy).bonsai, 200n);
  assert.equal(spendableBySource(balance({ coverage: 'complete', ...tip, spendable: 0n }), policy).bonsai, 0n);
});

test('the default Ironwood-only and transparent policies; coinbase never counts', async () => {
  const spendableBySource = await load();
  const ironwoodOnly = spendableBySource(balance(), { spendPools: ['ironwood'], transparent: 'disallow' });
  assert.equal(ironwoodOnly.policyIronwoodTransparent, 500n);
  assert.equal(ironwoodOnly.policySapling, 0n);
  const all = spendableBySource(balance(), { spendPools: ['sapling', 'ironwood', 'transparent'], transparent: 'allow-owned' });
  assert.equal(all.policyIronwoodTransparent, 1200n);
  assert.equal(all.policySapling, 300n);
  assert.equal(spendableBySource(balance(), { spendPools: ['ironwood', 'transparent'], transparent: 'disallow' }).policyIronwoodTransparent, 500n);
});
