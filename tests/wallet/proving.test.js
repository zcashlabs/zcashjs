import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile,rm,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {ProvingAssets,provingOptions,saplingAssets,installNativeProving,registerNativeProving,nativeResidencyPolicy} from '../../dist/src/wallet/proving-assets.js';
const requirements=saplingAssets.map((asset,i)=>({pool:asset.pool,circuitVersion:asset.circuitVersion,assetId:asset.assetId,format:asset.format,byteLength:asset.byteLength,digest:{algorithm:i?'blake2b512':'sha256',hex:i?asset.blake2b512:asset.sha256}}));
const maximum=saplingAssets.reduce((sum,value)=>sum+value.byteLength,0);
const options=(loadAsset,cache={kind:'memory',maxBytes:maximum})=>({kind:'local',assets:requirements,loadAsset,cache,maxConcurrentProofs:1});
test('proving asset admission and cancellation preserve exact callback authority',async()=>{
  assert.throws(()=>new ProvingAssets({...options(()=>{}),assets:[{...requirements[0],digest:{algorithm:'sha256',hex:'00'.repeat(32)}}]}),{code:'ASSET_INTEGRITY'});
  let calls=0;const small=new ProvingAssets(options(()=>{calls++;},{kind:'memory',maxBytes:1}));
  await assert.rejects(small.sapling(),{code:'RESOURCE_LIMIT'});assert.equal(calls,0);await small.close();
  let started,delivered;const entered=new Promise(resolve=>{started=resolve;});
  const configured=options(function({requirement,signal}){assert.equal(this,configured);assert.ok(Object.isFrozen(requirement));assert.ok(Object.isFrozen(requirement.digest));calls++;started();return new Promise(resolve=>{delivered=resolve;signal.addEventListener('abort',()=>{}, {once:true});});});
  const assets=new ProvingAssets(configured),pending=assets.sapling();await entered;
  const rejection=assert.rejects(pending,{code:'ABORTED'});await assets.close();await rejection;
  delivered(new Uint8Array());await assert.rejects(assets.sapling(),{code:'CLOSED'});
});
test('canonical proving assets are verified on memory and persistent cache retrieval',{skip:!process.env.PCZT_PROVING_PARAMETERS},async()=>{
  const namespace='test-'+crypto.randomUUID();
  const directory=join(homedir(),'.cache','zakura','zakura-proving-'+createHash('sha256').update(namespace).digest('hex'));
  let loads=0;
  const load=async({requirement})=>{loads++;return readFile(join(process.env.PCZT_PROVING_PARAMETERS,requirement.assetId));};
  const memory=new ProvingAssets(options(load));
  try {
    const first=await memory.sapling();assert.equal(first.spend.byteLength,saplingAssets[0].byteLength);
    await memory.sapling();assert.equal(loads,2,'verified memory hits do not reload');
    first.spend[0]^=1;await assert.rejects(memory.sapling(),{code:'ASSET_INTEGRITY'});
  }finally{await memory.close();}
  const cache={kind:'persistent',namespace,maxBytes:maximum};
  const initial=new ProvingAssets(options(load,cache));
  try{await initial.sapling();}finally{await initial.close();}
  const before=loads,reopened=new ProvingAssets(options(()=>{throw Error('unexpected reload');},cache));
  try{await reopened.sapling();assert.equal(loads,before);}finally{await reopened.close();}
  await writeFile(join(directory,saplingAssets[0].sha256),new Uint8Array([1]));
  const corrupt=new ProvingAssets(options(load,cache));
  try{await assert.rejects(corrupt.sapling(),{code:'ASSET_INTEGRITY'});assert.equal(loads,before,'corrupt cache is never parsed or silently accepted');}
  finally{await corrupt.close();await rm(directory,{recursive:true,force:true});}
});

test('unavailable proving assets expose guidance without callback exception text', async () => {
  const assets = new ProvingAssets(options(() => {throw Error('PRIVATE_SENTINEL');}));
  try {
    await assert.rejects(assets.sapling(), error => {
      assert.equal(error.code,'ASSET_UNAVAILABLE'); assert.equal(error.recovery,'configure');
      assert.match(error.message,/location and availability/);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`,/PRIVATE_SENTINEL/); return true;
    });
  } finally {await assets.close();}
});

test('natively loaded parameters are released only when no proof holds them (#285)', async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let unloads = 0;
  const policy = nativeResidencyPolicy(() => { unloads++; }, 20);
  policy.acquire(); policy.pressure();
  assert.equal(unloads, 0, 'never while a proof holds them');
  policy.release();
  assert.equal(unloads, 1, 'memory pressure releases them when the proof ends');
  policy.acquire(); policy.release(); policy.acquire();
  await sleep(60);
  assert.equal(unloads, 1, 'a new proof cancels the idle release');
  policy.release(); policy.release();
  await sleep(60);
  assert.equal(unloads, 2, 'released once idle; extra releases are ignored');
  policy.pressure();
  assert.equal(unloads, 3, 'pressure with nothing held releases at once');

  // ProvingAssets holds the parameters from before the native load until release().
  const events = [];
  let broken = false;
  installNativeProving(path => {
    events.push('load');
    if (broken && path.endsWith('sapling-output.params')) throw 'ASSET_INTEGRITY';
    return new Uint8Array(40);
  }, { acquire: () => events.push('acquire'), release: () => events.push('release') });
  try {
    const configured = options(() => { throw Error('not a native load'); });
    const assets = new ProvingAssets(registerNativeProving(configured, '/params'));
    await assets.sapling();
    assert.deepEqual(events.splice(0), ['acquire', 'load', 'load']);
    assets.release(); assets.release();
    assert.deepEqual(events.splice(0), ['release']);
    broken = true;
    await assert.rejects(assets.sapling(), { code: 'ASSET_INTEGRITY' });
    assert.deepEqual(events.splice(0), ['acquire', 'load', 'load', 'release'], 'a failed load holds nothing');
    broken = false;
    await assets.sapling();
    await assets.close();
    assert.deepEqual(events.splice(0), ['acquire', 'load', 'load', 'release'], 'close releases what is held');
  } finally {
    installNativeProving(undefined);
  }
});

test('nativeProving options keep their directory through the copy createWalletClient makes', async () => {
  const loads = [];
  installNativeProving(path => { loads.push(path); return new Uint8Array(40); });
  try {
    const configured = registerNativeProving(options(() => { throw Error('not a native load'); }), '/params');
    // createWalletClient checks and copies `proving` (provingOptions) before the wallet uses it.
    const assets = new ProvingAssets(provingOptions(provingOptions(configured)));
    try {
      await assets.sapling();
      assert.deepEqual(loads, saplingAssets.map(asset => `/params/${asset.assetId}`));
    } finally { await assets.close(); }
  } finally {
    installNativeProving(undefined);
  }
});
