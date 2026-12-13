// Bonsai (ZIP 333) sends through the public wallet API (#453). Only runtime acquisition is
// substituted: the real queue, worker protocol, wallet factory and send module run.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {MessageChannel} from 'node:worker_threads';
import { clearStorageKey, runtimeOptions, walletStorage } from '../../dist/src/runtime/wallet.js';
import {defineNetwork} from '../../dist/src/network.js';
import {networkDefinition} from '../sdk/light-client-fixture.js';
import {attachWalletWorker} from '../../dist/src/wallet/host.js';
import {installWalletWorker,errorInfo} from '../../dist/src/wallet/worker.js';

const accountId='00000000-0000-4000-8000-000000000001';
const paymentId='00000000-0000-4000-8000-0000000000aa';
const otherPayment='00000000-0000-4000-8000-0000000000bb';
const operationId='aa'.repeat(32);
const fundingTxid='ab'.repeat(32);
const pcztHeader=version=>{const b=new Uint8Array(12);b.set([0x50,0x43,0x5a,0x54]);new DataView(b.buffer).setUint32(4,version,true);return b;};
const hex=b=>Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');

test('native error tags of Bonsai sends map to public codes without invalidating the wallet',()=>{
  for(const [tag,command,code] of [['BONSAI_SEND_REQUIRED','proposal_create','BONSAI_SEND_REQUIRED'],
    ['NOT_FOUND','bonsai_export','NOT_FOUND'],['ALREADY_SIGNED','bonsai_cancel','ALREADY_SIGNED'],
    ['INPUT_UNAVAILABLE','bonsai_sign','INPUT_UNAVAILABLE'],['SIGNATURE_INVALID','bonsai_import','SIGNATURE_INVALID'],
    ['UNSUPPORTED_VERSION','bonsai_import','UNSUPPORTED_VERSION'],['CHANGE_UNAVAILABLE','bonsai_propose','CHANGE_UNAVAILABLE'],
    ['INVALID_PCZT','bonsai_import','INVALID_PCZT'],['NOT_FINALIZED','bonsai_import','NOT_FINALIZED'],
    ['SIGNER_MISMATCH','bonsai_sign','SIGNER_MISMATCH'],['NETWORK_MISMATCH','bonsai_import','NETWORK_MISMATCH'],
    ['INVALID_ADDRESS','bonsai_propose','INVALID_ARGUMENT']]) {
    const {error,invalid}=errorInfo(Error(tag),command);
    assert.equal(error.code,code,tag);assert.equal(invalid,false,tag);
    assert.ok(error.message.length>0);
  }
  assert.equal(errorInfo(Error('INPUT_UNAVAILABLE'),'bonsai_sign').error.recovery,'sync');
  // Outside Bonsai sends the tag keeps its account meaning.
  assert.equal(errorInfo(Error('SIGNER_MISMATCH'),'account_import_mnemonic_signer').error.code,'ACCOUNT_KEY_MISMATCH');
});

test('wallet.bonsai propose, sign, export, import and cancel through the wallet API',async()=>{
  if(!mock.module){execFileSync(process.execPath,['--experimental-test-module-mocks',import.meta.filename],{stdio:'pipe',env:{...process.env,NODE_TEST_CONTEXT:''}});return;}
  const network=await defineNetwork(networkDefinition());
  const calls=[];const secrets=[];
  const pczt=hex(pcztHeader(3));
  // Stands in for native pq_send_call / pq_send_sign over one saved payment.
  const native=(command,args,_seed,mnemonic,passphrase)=>{
    calls.push({command,args:structuredClone(args)});
    if(command==='payment_list')return {revision:'1',highWater:'0',observationPosition:'0',items:[]};
    if(command==='account_list')return [];
    if(command==='scan_state')return {revision:'r1',tipHeight:10,fullyScannedHeight:10,maxScannedHeight:10,scanComplete:true,progress:null};
    if(command==='pq_propose'){
      // The deprecated propose is a Bonsai-funded PQ operation (#459) with the consent it
      // always implied; the wallet's configured confirmations travel with it (#453).
      assert.deepEqual({...args},{accountId,to:'utest1bonsai',amount:args.amount,funding:'bonsai',
        allowBonsaiRecipient:true,allowTransparentRecipient:true,revision:'r1',
        confirmations:{trusted:1,untrusted:3,allowZeroConfirmationShielding:false}});
      return {version:1,kind:'pq',origin:'proposal',operationId,accountId,route:'bonsai-bonsai',funding:'bonsai',
        recipient:{address:'utest1bonsai',receiver:'bonsai',visibility:'transparent'},recipientValue:'4000',fee:'500',
        change:{pool:'bonsai',amount:'500'},txVersion:7,pcztVersion:3,branchId:0x42e13092,targetHeight:11,expiryHeight:51,
        lockExpiryHeight:51,restricted:false,revision:'r2',reviewCommitment:'99'.repeat(32),proposalId:'88'.repeat(32)};
    }
    if(command==='pq_export')return {operationId,pczt,funding:[fundingTxid],txVersion:7,pcztVersion:3,coinType:1};
    if(args.paymentId===otherPayment)throw Error('NOT_FOUND');
    if(command==='bonsai_export')return {paymentId,pczt,funding:[fundingTxid]};
    if(command==='bonsai_sign'){
      assert.equal('mnemonic' in args,false,'the phrase never travels in the JSON input');
      secrets.push(mnemonic,passphrase);
      if(new TextDecoder().decode(mnemonic)==='wrong words')throw Error('SIGNER_MISMATCH');
      assert.deepEqual(args.funding,['0a0b0c']);
      return {paymentId,status:'signed'};
    }
    if(command==='bonsai_import'){
      if(args.pczt.endsWith('ff'))throw Error('NETWORK_MISMATCH'); // another wallet's reply
      assert.deepEqual(args.funding,['0a0b0c']);
      return {paymentId,status:'signed'};
    }
    if(command==='bonsai_cancel')return {cancelled:true};
    throw Error(command);
  };
  mock.module('../../dist/src/runtime/wallet.js',{namedExports:{clearStorageKey,runtimeOptions,walletStorage,openWalletRuntime:async()=>{
    const channel=new MessageChannel();
    installWalletWorker({generation:1,instance:'bonsai-send',close(){},call:(_g,_i,command,args,seed,mnemonic,passphrase)=>native(command,args,seed,mnemonic,passphrase)},channel.port2);
    const session=attachWalletWorker(channel.port1,async()=>channel.port2.close(),{maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536},{jobs:0,bytes:0,active:false,wake:new Set(),signers:new Map(),proving:{capacity:128*1024*1024,bytes:0,active:false,cleanup:new Set()}});
    return {session,owner:{check(){session.check();}},close:()=>session.close()};
  }}});
  const {createWalletClient}=await import('../../dist/src/index.js');
  const fetched=[];
  const light={network,
    getTransaction:async({txid})=>{fetched.push(txid);return txid===fundingTxid?{txid,raw:Uint8Array.of(10,11,12),observation:{state:'mined'},sourceId:'s',observedAt:''}:null;},
  };
  for(const method of ['getServerInfo','streamCompactBlocks','streamAddressTransactions','getTip','getAddressUtxos','getAddressBalance','getTreeState','getSubtreeRoots','streamMempool','broadcastTransaction'])light[method]=()=>{throw Error(method);};
  const wallet=await createWalletClient({network,light,storage:{kind:'memory'},runtime:{baseline:{manifestUrl:'https://example.test/manifest.json',manifestSha256:'01'.repeat(32)},threading:{mode:'baseline'},maxMemoryBytes:1024**3,maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536,scanBatchSize:8},confirmations:{trusted:1,untrusted:3,allowZeroConfirmationShielding:false},observation:{pollIntervalMs:5,maxBufferedUpdates:2},recovery:{mode:'offline'}});
  const count=command=>calls.filter(c=>c.command===command).length;
  try {
    // propose
    const payment=await wallet.bonsai.propose({accountId,to:'utest1bonsai',amount:4000n});
    assert.equal(calls.find(c=>c.command==='pq_propose').args.amount,'4000');
    // Its paymentId is the journal operation id, so operations and recovery see it.
    assert.equal(payment.paymentId,operationId);
    assert.deepEqual(payment.pczt,pcztHeader(3));
    assert.equal(payment.recipientValue,4000n);assert.equal(payment.changeValue,500n);assert.equal(payment.fee,500n);
    assert.deepEqual(payment.funding,[fundingTxid]);assert.equal(payment.txVersion,7);assert.equal(payment.pcztVersion,3);
    assert.equal('coinType' in payment,false);
    await wallet.bonsai.propose({accountId,to:'utest1bonsai',amount:'max'});
    assert.equal(calls.filter(c=>c.command==='pq_propose')[1].args.amount,'max');
    for(const amount of [0n,-1n,1n<<63n,4000,'4000'])await assert.rejects(wallet.bonsai.propose({accountId,to:'utest1bonsai',amount}),{code:'INVALID_ARGUMENT'});
    assert.equal(count('pq_propose'),2);
    assert.equal(count('bonsai_propose'),0);

    // sign: the host fetches funding over the light client; the phrase is zeroized after use.
    const mnemonic=new TextEncoder().encode('abandon words');
    const passphrase=new TextEncoder().encode('pass');
    assert.deepEqual(await wallet.bonsai.sign({paymentId,funding:payment.funding,mnemonic,passphrase}),{paymentId,status:'signed'});
    assert.deepEqual(fetched,[fundingTxid]);
    assert.equal(secrets.length,2);
    for(const secret of secrets){assert.ok(secret.length>0);assert.ok(secret.every(b=>b===0),'worker copy of a secret is zeroized');}
    assert.ok(mnemonic.some(b=>b!==0),'the caller keeps its own buffer');
    await assert.rejects(wallet.bonsai.sign({paymentId,funding:payment.funding,mnemonic:new TextEncoder().encode('wrong words')}),{code:'SIGNER_MISMATCH'});
    assert.ok(secrets.at(-2).every(b=>b===0),'zeroized after a refused sign too');
    await assert.rejects(wallet.bonsai.sign({paymentId,funding:['cd'.repeat(32)],mnemonic}),{code:'INPUT_UNAVAILABLE'});
    await assert.rejects(wallet.bonsai.sign({paymentId,funding:payment.funding,mnemonic:'abandon'}),{code:'INVALID_ARGUMENT'});
    await assert.rejects(wallet.bonsai.sign({paymentId:'nope',funding:[],mnemonic}),{code:'INVALID_ARGUMENT'});
    assert.equal(count('bonsai_sign'),2);

    // export / import for an external signer
    const exported=await wallet.bonsai.exportPczt({paymentId});
    assert.deepEqual(exported.pczt,pcztHeader(3));assert.deepEqual(exported.funding,[fundingTxid]);
    await assert.rejects(wallet.bonsai.exportPczt({paymentId:otherPayment}),{code:'NOT_FOUND'});
    assert.deepEqual(await wallet.bonsai.importPczt({paymentId,pczt:exported.pczt,funding:exported.funding}),{paymentId,status:'signed'});
    // v2 and v4 PCZTs, and non-PCZT bytes, are refused before reaching the wallet.
    const before=count('bonsai_import');
    await assert.rejects(wallet.bonsai.importPczt({paymentId,pczt:pcztHeader(2),funding:[]}),{code:'UNSUPPORTED_VERSION'});
    await assert.rejects(wallet.bonsai.importPczt({paymentId,pczt:pcztHeader(4),funding:[]}),{code:'UNSUPPORTED_VERSION'});
    await assert.rejects(wallet.bonsai.importPczt({paymentId,pczt:new Uint8Array(12),funding:[]}),{code:'INVALID_PCZT'});
    assert.equal(count('bonsai_import'),before);
    // Another wallet's (or another chain's) reply does not combine with the saved payment.
    const foreign=pcztHeader(3);foreign[11]=0xff;
    await assert.rejects(wallet.bonsai.importPczt({paymentId,pczt:foreign,funding:exported.funding}),{code:'NETWORK_MISMATCH'});
    await assert.rejects(wallet.bonsai.importPczt({paymentId:otherPayment,pczt:exported.pczt,funding:[]}),{code:'NOT_FOUND'});

    // cancel, and the wallet is still usable after every refusal above.
    assert.deepEqual(await wallet.bonsai.cancel({paymentId}),{cancelled:true});
    await assert.rejects(wallet.bonsai.cancel({paymentId,signal:AbortSignal.abort()}),{code:'ABORTED'});
  } finally {await wallet.close();}
});

test('wallet.bonsai.sign without a light client cannot fetch funding',async()=>{
  // Covered through the send module directly: the factory requires a light client for sync.
  const {bonsaiSend}=await import('../../dist/src/wallet/bonsai-send.js');
  const send=bonsaiSend({sign:async()=>({paymentId,status:'signed'})},undefined);
  await assert.rejects(send.sign({paymentId,funding:[fundingTxid],mnemonic:new Uint8Array(1)}),{code:'OBSERVATION_UNAVAILABLE'});
  assert.deepEqual(await send.sign({paymentId,funding:[],mnemonic:new Uint8Array(1)}),{paymentId,status:'signed'});
});
