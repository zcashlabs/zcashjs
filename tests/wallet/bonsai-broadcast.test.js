// Bonsai (ZIP 333) broadcast through the public wallet API (#453). Only runtime acquisition is
// substituted: the real queue, worker protocol, wallet factory and send module run. The
// native side stands in for upstream's checked step: it lists the index reads it needs,
// then answers the stored signed bytes, which must reach broadcastTransaction unchanged.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {MessageChannel} from 'node:worker_threads';
import { clearStorageKey, runtimeOptions, walletStorage } from '../../dist/src/runtime/wallet.js';
import {defineNetwork} from '../../dist/src/network.js';
import {failure} from '../../dist/src/errors.js';
import {networkDefinition} from '../sdk/light-client-fixture.js';
import {attachWalletWorker} from '../../dist/src/wallet/host.js';
import {installWalletWorker} from '../../dist/src/wallet/worker.js';

const paymentId='00000000-0000-4000-8000-0000000000aa';
const unknownPayment='00000000-0000-4000-8000-0000000000bb';
const signedTx='0700008085202f89'+'5a'.repeat(40);
const txid='c3'.repeat(32);
const tipHash='0f'.repeat(31)+'01';
const fundingTxid='ab'.repeat(32);
const hex=b=>Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');
const reverse=h=>h.match(/../g).reverse().join('');

test('wallet.bonsai.broadcast checks over the light client, submits the exact bytes, and retries only on request',async()=>{
  if(!mock.module){execFileSync(process.execPath,['--experimental-test-module-mocks',import.meta.filename],{stdio:'pipe',env:{...process.env,NODE_TEST_CONTEXT:''}});return;}
  const network=await defineNetwork(networkDefinition());
  const rounds=[];
  let latest=()=>({height:120,hash:tipHash});
  let pqSupport=true; // the wallet captures the client's methods, so vary answers here
  const native=(command,args)=>{
    if(command==='payment_list')return {revision:'1',highWater:'0',observationPosition:'0',items:[]};
    if(command==='account_list')return [];
    if(command!=='bonsai_broadcast')throw Error(command);
    if(args.paymentId===unknownPayment)throw Error('NOT_FOUND');
    const replies=JSON.parse(args.replies); // views.mjs parses this text before Rust
    rounds.push(structuredClone(replies));
    const needs=[];
    for(const r of [{id:'info',method:'getLightdInfo'},{id:'latest',method:'getLatestBlock'},
      {id:'utxos:tmFunding',method:'getAddressUtxos',addresses:['tmFunding']},{id:'tx:'+fundingTxid,method:'getTransaction',txid:fundingTxid},
      // Upstream re-reads the tip after the funding reads (#453 B3): a distinct request.
      {id:'latest@tx:'+fundingTxid,method:'getLatestBlock'}]) {
      if(!(r.id in replies))needs.push(r);
    }
    if(needs.length)return {status:'needs',requests:needs.slice(0,2)};
    // Upstream's checks: the index's block must be the wallet's discovery tip.
    if(replies.latest.hash!==reverse(tipHash))throw Error('SYNC_REQUIRED');
    if(replies['latest@tx:'+fundingTxid].hash!==replies.latest.hash)throw Error('SYNC_REQUIRED');
    return {status:'ready',paymentId,txid,tx:signedTx};
  };
  mock.module('../../dist/src/runtime/wallet.js',{namedExports:{clearStorageKey,runtimeOptions,walletStorage,openWalletRuntime:async()=>{
    const channel=new MessageChannel();
    installWalletWorker({generation:1,instance:'bonsai-broadcast',close(){},call:(_g,_i,command,args)=>native(command,args)},channel.port2);
    const session=attachWalletWorker(channel.port1,async()=>channel.port2.close(),{maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536},{jobs:0,bytes:0,active:false,wake:new Set(),signers:new Map(),proving:{capacity:128*1024*1024,bytes:0,active:false,cleanup:new Set()}});
    return {session,owner:{check(){session.check();}},close:()=>session.close()};
  }}});
  const {createWalletClient}=await import('../../dist/src/index.js');
  const submitted=[];
  let submit=async()=>({txid,outcome:'acknowledged',diagnosticCode:null,sourceId:'s',observedAt:'t'});
  const light={network,
    getServerInfo:async()=>({pqTransparentSupport:pqSupport,chainName:'regtest'}),
    getTip:async()=>latest(),
    getAddressUtxos:async({addresses})=>({items:[{txid:reverse(fundingTxid),outputIndex:1,address:addresses[0],value:5000n,script:Uint8Array.of(0x76,0xa9),minedHeight:100}],tip:null,sourceId:'s',observedAt:''}),
    getTransaction:async({txid:t})=>({txid:t,raw:Uint8Array.of(1,2,3),observation:{state:'mined',inclusion:{height:100}},sourceId:'s',observedAt:''}),
    broadcastTransaction:async({bytes})=>{submitted.push(hex(bytes));return submit();},
  };
  for(const method of ['streamCompactBlocks','streamAddressTransactions','getAddressBalance','getTreeState','getSubtreeRoots','streamMempool'])light[method]=()=>{throw Error(method);};
  const wallet=await createWalletClient({network,light,storage:{kind:'memory'},runtime:{baseline:{manifestUrl:'https://example.test/manifest.json',manifestSha256:'01'.repeat(32)},threading:{mode:'baseline'},maxMemoryBytes:1024**3,maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536,scanBatchSize:8},confirmations:{trusted:1,untrusted:3,allowZeroConfirmationShielding:false},observation:{pollIntervalMs:5,maxBufferedUpdates:2},recovery:{mode:'offline'}});
  try {
    // Success: every listed read is fetched, then the exact stored bytes are submitted once.
    assert.deepEqual(await wallet.bonsai.broadcast({paymentId}),{paymentId,txid,outcome:'acknowledged',sourceId:'s',observedAt:'t'});
    assert.deepEqual(submitted,[signedTx]);
    assert.equal(rounds.length,4);
    const answers=rounds.at(-1);
    assert.deepEqual(answers.info,{pqTransparentSupport:true,chainName:'regtest'});
    assert.deepEqual(answers.latest,{height:120,hash:reverse(tipHash)},'hashes go to upstream in protocol order');
    assert.deepEqual(answers['utxos:tmFunding'],[{address:'tmFunding',txid:fundingTxid,index:1,script:'76a9',valueZat:5000,height:100}]);
    assert.deepEqual(answers['tx:'+fundingTxid],{data:'010203',height:100});
    assert.deepEqual(answers['latest@tx:'+fundingTxid],answers.latest);

    // Transport failure: the error surfaces, nothing is re-submitted automatically.
    submitted.length=0;
    submit=async()=>{throw failure('TRANSPORT_UNAVAILABLE','transport','retry','down',true);};
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'TRANSPORT_UNAVAILABLE',retryable:true});
    assert.deepEqual(submitted,[signedTx]);
    // Retry by calling again: the checks run again and the same bytes go out.
    submit=async()=>({txid,outcome:'unknown',diagnosticCode:null,sourceId:'s',observedAt:'t'});
    assert.equal((await wallet.bonsai.broadcast({paymentId})).outcome,'unknown');
    submit=async()=>({txid,outcome:'acknowledged',diagnosticCode:null,sourceId:'s',observedAt:'t'});
    assert.equal((await wallet.bonsai.broadcast({paymentId})).outcome,'acknowledged');
    assert.deepEqual(submitted,[signedTx,signedTx,signedTx]);

    // A rejection is final for this call.
    submit=async()=>({txid,outcome:'rejected',diagnosticCode:'x',sourceId:'s',observedAt:'t'});
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'SUBMISSION_REJECTED'});
    // A server answering for other bytes is refused.
    submit=async()=>({txid:'00'.repeat(32),outcome:'acknowledged',diagnosticCode:null,sourceId:'s',observedAt:'t'});
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'PROTOCOL_MISMATCH'});

    // Failing pre-broadcast checks submit nothing.
    submitted.length=0;
    latest=()=>({height:120,hash:'ee'.repeat(32)});
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'SYNC_REQUIRED'});
    // The chain moves between the first tip read and the re-read after the funding reads:
    // the re-read is fetched fresh, not served the first answer, and nothing is submitted.
    let reads=0;
    latest=()=>({height:120,hash:reads++===0?tipHash:'ee'.repeat(32)});
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'SYNC_REQUIRED'});
    assert.equal(reads,2);
    latest=()=>({height:120,hash:tipHash});
    pqSupport=false;
    await assert.rejects(wallet.bonsai.broadcast({paymentId}),{code:'METHOD_NOT_SUPPORTED'});
    pqSupport=true;
    await assert.rejects(wallet.bonsai.broadcast({paymentId:unknownPayment}),{code:'NOT_FOUND'});
    await assert.rejects(wallet.bonsai.broadcast({paymentId:'nope'}),{code:'INVALID_ARGUMENT'});
    assert.deepEqual(submitted,[]);
    // The wallet is still usable after every refusal.
    submit=async()=>({txid,outcome:'acknowledged',diagnosticCode:null,sourceId:'s',observedAt:'t'});
    assert.equal((await wallet.bonsai.broadcast({paymentId})).outcome,'acknowledged');
  } finally {await wallet.close();}
});

test('wallet.bonsai.broadcast without a light client refuses before the native call',async()=>{
  const {bonsaiSend}=await import('../../dist/src/wallet/bonsai-send.js');
  let called=false;
  const send=bonsaiSend({broadcast:async()=>{called=true;return {};}},undefined);
  await assert.rejects(send.broadcast({paymentId}),{code:'OBSERVATION_UNAVAILABLE'});
  assert.equal(called,false);
});
