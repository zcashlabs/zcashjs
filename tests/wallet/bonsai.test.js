// Bonsai (ZIP 333) receive through the public wallet API (#453). Only runtime acquisition is
// substituted: the real queue, worker protocol, wallet factory and discovery driver run.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {MessageChannel} from 'node:worker_threads';
import { clearStorageKey, runtimeOptions, walletStorage } from '../../dist/src/runtime/wallet.js';
import {defineNetwork} from '../../dist/src/network.js';
import {networkDefinition} from '../sdk/light-client-fixture.js';
import {attachWalletWorker} from '../../dist/src/wallet/host.js';
import {installWalletWorker} from '../../dist/src/wallet/worker.js';

const accountId='00000000-0000-4000-8000-000000000001';
const address='turegtest1synthetic';
const hash=height=>height.toString(16).padStart(2,'0').repeat(32);

test('wallet.bonsai sync and read through the wallet API',async()=>{
  if(!mock.module){execFileSync(process.execPath,['--experimental-test-module-mocks',import.meta.filename],{stdio:'pipe',env:{...process.env,NODE_TEST_CONTEXT:''}});return;}
  const network=await defineNetwork(networkDefinition());
  const calls=[];let stored=null;
  // Stands in for native pq_history_call: asks for the info, a block range and one receiver.
  const native=(command,args)=>{
    calls.push({command,args});
    if(command==='payment_list')return {revision:'1',highWater:'0',observationPosition:'0',items:[]};
    if(command==='account_list')return [];
    // The wallet's configured confirmations (createWalletClient below) reach native (#453).
    if(command.startsWith('bonsai_'))assert.deepEqual(args.confirmations,{trusted:1,untrusted:3,allowZeroConfirmationShielding:false});
    if(command==='bonsai_read')return stored??{balance:null,history:[]};
    if(command!=='bonsai_sync')throw Error(command);
    assert.equal(args.accountId,accountId);
    const replies=JSON.parse(args.replies);
    const need=[{id:'info',method:'getLightdInfo'},{id:'range:5:6',method:'getBlockRange',start:5,end:6},
      {id:`taddr:${address}:5:6`,method:'getTaddressTransactions',address,start:5,end:6}].filter(r=>!Object.hasOwn(replies,r.id));
    if(need.length)return {status:'needs',requests:need};
    assert.deepEqual(replies['range:5:6'],[{height:5,hash:hash(5),prevHash:hash(4)},{height:6,hash:hash(6),prevHash:hash(5)}]);
    assert.deepEqual(replies[`taddr:${address}:5:6`],[{height:6,data:'0a0b'}]);
    stored={balance:{tipHeight:6,tipHash:hash(6),spendable:'5000',locked:'0',pending:'0',total:'5000'},
      history:[{txid:'aa'.repeat(32),outputIndex:0,keyIndex:0,value:'5000',minedHeight:6,spentBy:null}]};
    return {status:'complete',...stored};
  };
  mock.module('../../dist/src/runtime/wallet.js',{namedExports:{clearStorageKey,runtimeOptions,walletStorage,openWalletRuntime:async()=>{
    const channel=new MessageChannel();
    installWalletWorker({generation:1,instance:'bonsai',close(){},call:(_g,_i,command,args)=>native(command,args)},channel.port2);
    const session=attachWalletWorker(channel.port1,async()=>channel.port2.close(),{maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536},{jobs:0,bytes:0,active:false,wake:new Set(),signers:new Map(),proving:{capacity:128*1024*1024,bytes:0,active:false,cleanup:new Set()}});
    return {session,owner:{check(){session.check();}},close:()=>session.close()};
  }}});
  const {createWalletClient}=await import('../../dist/src/index.js');
  let pq=false;const reads=[];
  const display=hex=>hex.match(/../g).reverse().join('');
  const light={network,
    getServerInfo:async()=>({networkIdentity:network.identity,vendor:'v',version:'1',protocolRevision:'v0.6.0',chainName:'regtest',pqTransparentSupport:pq,sourceId:'s',observedAt:new Date().toISOString()}),
    async *streamCompactBlocks({fromHeight,toHeight}){reads.push(['blocks',fromHeight,toHeight]);for(let h=fromHeight;h<=toHeight;h++)yield {point:{height:h,hash:display(hash(h))},previousHash:display(hash(h-1)),encoded:new Uint8Array(),sourceId:'s',observedAt:''};},
    async *streamAddressTransactions(args){reads.push(['taddr',args.address,args.fromHeight,args.toHeight]);yield {txid:'aa'.repeat(32),raw:Uint8Array.of(10,11),observation:{state:'mined',inclusion:{height:6}},sourceId:'s',observedAt:''};},
  };
  for(const method of ['getTip','getTransaction','getAddressUtxos','getAddressBalance','getTreeState','getSubtreeRoots','streamMempool','broadcastTransaction'])light[method]=()=>{throw Error(method);};
  const wallet=await createWalletClient({network,light,storage:{kind:'memory'},runtime:{baseline:{manifestUrl:'https://example.test/manifest.json',manifestSha256:'01'.repeat(32)},threading:{mode:'baseline'},maxMemoryBytes:1024**3,maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536,scanBatchSize:8},confirmations:{trusted:1,untrusted:3,allowZeroConfirmationShielding:false},observation:{pollIntervalMs:5,maxBufferedUpdates:2},recovery:{mode:'offline'}});
  try {
    assert.deepEqual(await wallet.bonsai.read({accountId}),{balance:null,history:[]});
    // A server without pqTransparentSupport learns no receiver and no native round runs.
    await assert.rejects(wallet.bonsai.sync({accountId}),{code:'METHOD_NOT_SUPPORTED'});
    assert.equal(calls.filter(c=>c.command==='bonsai_sync').length,0);assert.deepEqual(reads,[]);
    pq=true;
    const synced=await wallet.bonsai.sync({accountId});
    assert.equal(synced.status,'complete');assert.equal(synced.balance.total,5000n);assert.equal(synced.history[0].value,5000n);
    assert.equal(calls.filter(c=>c.command==='bonsai_sync').length,2,'one round fetches, the next completes');
    assert.deepEqual(reads,[['blocks',5,6],['taddr',address,5,6]]);
    const read=await wallet.bonsai.read({accountId});
    assert.equal(read.balance.spendable,5000n);assert.equal(read.history[0].minedHeight,6);
    await assert.rejects(wallet.bonsai.sync({accountId:7}),{code:'INVALID_ARGUMENT'});
    await assert.rejects(wallet.bonsai.sync({accountId,signal:AbortSignal.abort()}),{code:'ABORTED'});
  } finally {await wallet.close();}
});
