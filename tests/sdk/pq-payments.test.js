// Post-quantum (Bonsai / Ironwood v7) payments through the public wallet operations (#459).
// Only runtime acquisition is substituted: the real queue, worker protocol, wallet factory,
// routing and journal code run against a scripted native owner.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {MessageChannel} from 'node:worker_threads';
import {clearStorageKey,runtimeOptions,walletStorage} from '../../dist/src/runtime/wallet.js';
import {defineNetwork} from '../../dist/src/network.js';
import {networkDefinition} from './light-client-fixture.js';
import {attachWalletWorker} from '../../dist/src/wallet/host.js';
import {installWalletWorker,errorInfo} from '../../dist/src/wallet/worker.js';

const accountId='00000000-0000-4000-8000-000000000001';
const op='ab'.repeat(32), other='cd'.repeat(32), txid='ef'.repeat(32);
const confirmations={trusted:1,untrusted:3,allowZeroConfirmationShielding:false};
const pcztHeader=version=>{const b=new Uint8Array(12);b.set([0x50,0x43,0x5a,0x54]);new DataView(b.buffer).setUint32(4,version,true);return b;};
const hex=b=>Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');
const review=(funding,extra={})=>({version:1,kind:'pq',origin:'proposal',operationId:op,accountId,
  route:funding==='ironwood'?'ironwood-bonsai':'bonsai-ironwood',funding,
  recipient:funding==='ironwood'?{address:'utest1bonsai',receiver:'bonsai',visibility:'transparent'}:{address:'utest1iron',receiver:'ironwood',visibility:'shielded'},
  recipientValue:'5000',fee:'15000',change:{pool:funding,amount:'80000'},txVersion:7,pcztVersion:3,branchId:0x42e13092,
  targetHeight:11,expiryHeight:51,lockExpiryHeight:51,maxFee:null,requestSha256:'00'.repeat(32),restricted:false,revision:'r2',
  steps:[{index:0,dependsOn:[],expiryHeight:51}],reviewCommitment:'99'.repeat(32),proposalId:'88'.repeat(32),...extra});
const state=(signed,pq={})=>({state:{operationId:op,revision:'r2',accountIds:[accountId],lockExpiryHeight:51,
  phase:signed?'ready':'proposed',missing:signed?[]:['authority'],
  steps:[{index:0,dependsOn:[],txid:signed?txid:null,exactBytesSha256:signed?'11'.repeat(32):null,attempts:[],inclusion:null,observation:null,
    expiry:{height:51,reached:false,confirmedUnminedAt:null},blockedBy:[]}],
  pq:{route:'bonsai-ironwood',funding:'bonsai',exposure:'none',restricted:false,routeKnown:true,expired:false,recoverable:false,engine:{present:true},...pq}},
  observationSequence:'1',observationSequences:['1']});

test('native PQ operation tags map to public codes, keep their detail and never invalidate the wallet',()=>{
  for(const [tag,command,code,recovery] of [
    ['RECIPIENT_CONSENT_REQUIRED','pq_propose','INVALID_ARGUMENT','correct-input'],
    ['UNSUPPORTED_ROUTE','pq_propose','UNSUPPORTED_POOL','correct-input'],
    ['CONFIRMATION_REQUIRED','pq_cancel','INVALID_ARGUMENT','correct-input'],
    ['EXTERNAL_SIGNING_UNSUPPORTED','pq_export','METHOD_NOT_SUPPORTED','configure'],
    ['METHOD_NOT_SUPPORTED','bonsai_sync','METHOD_NOT_SUPPORTED','configure'],
    ['FUNDING_EVIDENCE_REQUIRED','pq_sign_bonsai','SYNC_REQUIRED','sync'],
    ['FUNDING_EVIDENCE_REQUIRED','pq_export','SYNC_REQUIRED','sync'],
    ['STALE_REVISION','pq_propose','STALE_PROPOSAL','review-new-proposal'],
    ['ALREADY_SIGNED','pq_cancel','ALREADY_SIGNED','correct-input'],
    ['ROLE_PRECONDITION','pq_sign','ROLE_PRECONDITION','correct-input'],
    ['TRANSACTION_EXPIRED','pq_sign_bonsai','TRANSACTION_EXPIRED','correct-input'],
    ['OPERATION_NOT_FOUND','pq_get','OPERATION_NOT_FOUND','correct-input'],
    ['IDEMPOTENCY_CONFLICT','pq_propose','IDEMPOTENCY_CONFLICT','correct-input'],
    ['FEE_LIMIT_EXCEEDED','pq_propose','FEE_LIMIT_EXCEEDED','correct-input'],
    ['INVALID_ADDRESS','pq_propose','INVALID_ARGUMENT','correct-input'],
    ['SIGNER_MISMATCH','pq_sign_bonsai','SIGNER_MISMATCH','correct-input'],
    ['SIGNER_MISMATCH','pq_sign','SIGNER_MISMATCH','correct-input'],
    ['STALE_PROPOSAL','pq_import','STALE_PROPOSAL','review-new-proposal'],
    ['SYNC_REQUIRED','pq_broadcast','SYNC_REQUIRED','sync'],
    ['RECOVERY_REQUIRED','pq_broadcast','RECOVERY_REQUIRED','correct-input'],
    ['PCZT_ASSOCIATION_MISMATCH','pq_import','PCZT_ASSOCIATION_MISMATCH',undefined],
    ['PCZT_ASSOCIATION_MISMATCH','pq_sign','PCZT_ASSOCIATION_MISMATCH',undefined],
    ['PCZT_ASSOCIATION_MISMATCH','pq_export','PCZT_ASSOCIATION_MISMATCH',undefined],
    ['PAYMENT_BLOCKED','pq_broadcast','PAYMENT_BLOCKED',undefined],
    ['RESOURCE_LIMIT','pq_broadcast','RESOURCE_LIMIT',undefined],
    ['INVALID_ARGUMENT','pq_lookup_intent','INVALID_ARGUMENT',undefined],
    ['INVALID_ARGUMENT','pq_payment_operation','INVALID_ARGUMENT',undefined],
    ['IDEMPOTENCY_CONFLICT','pq_lookup_intent','IDEMPOTENCY_CONFLICT',undefined],
    ['NETWORK_MISMATCH','pq_import','NETWORK_MISMATCH',undefined],
  ]) {
    const {error,invalid}=errorInfo(Error(tag),command);
    assert.equal(error.code,code,`${tag} on ${command}`);
    assert.equal(invalid,false,tag);
    if(recovery!==undefined)assert.equal(error.recovery,recovery,`${tag} recovery`);
    if(tag!==code)assert.equal(error.detail,tag,`${tag} keeps its tag`);
  }
  // A stale signer token is the token's problem, not a damaged wallet.
  assert.equal(errorInfo(Error('STALE_HANDLE'),'pq_sign').invalid,false);
  // Runtime invariants still close the wallet.
  for(const tag of ['DOMAIN_INVALID','INTERNAL','BACKEND_ERROR'])assert.equal(errorInfo(Error(tag),'pq_broadcast').invalid,true,tag);
});

async function harness(t,{policy=true,light=false,lightMethods={},script}={}) {
  const network=await defineNetwork(networkDefinition());
  const calls=[];const secrets=[];
  const native=(command,args,_seed,mnemonic,passphrase)=>{
    calls.push({command,args:structuredClone(args)});
    if(mnemonic)secrets.push(mnemonic,passphrase);
    if(command==='payment_list'&&script?.(command,args)!==undefined)return script(command,args);
    if(command==='payment_list')return {revision:'1',highWater:'0',observationPosition:'0',items:[]};
    if(command==='account_list')return [];
    if(command==='scan_state')return {revision:'r1',tipHeight:10,fullyScannedHeight:10,maxScannedHeight:10,scanComplete:true,progress:null};
    if(command==='enhancement_requests')return {revision:'r1',requests:[]};
    const answer=script?.(command,args,mnemonic);
    if(answer!==undefined)return answer;
    throw Error(`UNSCRIPTED_${command}`);
  };
  mock.module('../../dist/src/runtime/wallet.js',{namedExports:{clearStorageKey,runtimeOptions,walletStorage,openWalletRuntime:async()=>{
    const channel=new MessageChannel();
    installWalletWorker({generation:1,instance:'pq',close(){},call:(_g,_i,command,args,seed,mnemonic,passphrase)=>native(command,args,seed,mnemonic,passphrase)},channel.port2);
    const session=attachWalletWorker(channel.port1,async()=>channel.port2.close(),{maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536},{jobs:0,bytes:0,active:false,wake:new Set(),signers:new Map(),proving:{capacity:128*1024*1024,bytes:0,active:false,cleanup:new Set()}});
    return {session,owner:{check(){session.check();}},close:()=>session.close()};
  }}});
  const {createWalletClient}=await import('../../dist/src/index.js');
  const lightClient=light?{network}:undefined;
  if(lightClient)for(const method of ['getServerInfo','streamCompactBlocks','streamAddressTransactions','getTip','getTransaction','getAddressUtxos','getAddressBalance','getTreeState','getSubtreeRoots','streamMempool','broadcastTransaction'])lightClient[method]=lightMethods[method]??(()=>{throw Error(method);});
  const wallet=await createWalletClient({network,storage:{kind:'memory'},
    runtime:{baseline:{manifestUrl:'https://example.test/manifest.json',manifestSha256:'01'.repeat(32)},threading:{mode:'baseline'},maxMemoryBytes:1024**3,maxQueuedJobs:8,maxQueuedBytes:1<<20,maxPcztBytes:65536,scanBatchSize:8},
    confirmations,observation:{pollIntervalMs:5,maxBufferedUpdates:2},recovery:{mode:'offline'},
    ...(lightClient?{light:lightClient,...(lightMethods.broadcastTransaction?{broadcaster:lightClient}:{})}:{}),
    ...(policy?{transactionPolicy:{spendPools:['ironwood'],transparent:'disallow',changePool:'ironwood',feeRule:'zip317-standard',confirmations,expiry:{kind:'offset',blocks:40},lockExpiryBlocks:20,shieldingThreshold:10000n,freshness:{mode:'require-synced',maxLagBlocks:0}}}:{})});
  t.after(()=>wallet.close());
  const count=command=>calls.filter(c=>c.command===command).length;
  return {wallet,calls,count,secrets};
}
// The engine's journal reader (payment.rs list): the (afterSequence, highWater] window of
// operation ids (sequence s holds ids[s-1]), oldest first unless newestFirst.
function journal(ids,args) {
  const high=args.highWater===undefined?ids.length:Number(args.highWater);
  const seqs=[];for(let s=Number(args.afterSequence)+1;s<=high;s++)seqs.push(s);
  if(args.newestFirst)seqs.reverse();
  return {revision:'1',highWater:String(high),observationPosition:'0',
    items:seqs.slice(0,args.limit).map(s=>({sequence:String(s),operationId:ids[s-1]}))};
}
function reexec(t) {
  if(mock.module)return false;
  execFileSync(process.execPath,['--experimental-test-module-mocks','--test-name-pattern',t.name,import.meta.filename],{stdio:'pipe',env:{...process.env,NODE_TEST_CONTEXT:''}});
  return true;
}

test('propose routes only on explicit funding; ordinary arguments reach the planner untouched',async t=>{
  if(reexec(t))return;
  const ordinary=[];
  const {wallet,count}=await harness(t,{script(command,args){
    if(command==='proposal_create'){ordinary.push(args);throw Error('INSUFFICIENT_FUNDS');}
    if(command==='pq_propose'){
      assert.equal(args.revision,'r1');
      return review(args.funding);
    }
  }});
  await assert.rejects(wallet.propose({accountId,to:'utest1iron',amount:5000n}),{code:'INSUFFICIENT_FUNDS'});
  await assert.rejects(wallet.propose({accountId,to:'utest1iron',amount:5000n,funding:'policy'}),{code:'INSUFFICIENT_FUNDS'});
  assert.equal(ordinary.length,2);
  assert.deepEqual(ordinary[1],ordinary[0],'funding: policy is the ordinary planner, byte for byte');
  assert.equal('funding' in ordinary[0],false);
  assert.equal(count('pq_propose'),0,'an ordinary payment never reaches the PQ executor');
  // Consent without PQ funding is refused, never ignored; nothing reaches the runtime.
  for(const args of [{allowBonsaiRecipient:true},{funding:'policy',allowTransparentRecipient:true},{funding:'pq'},{funding:'Ironwood'}]) {
    await assert.rejects(wallet.propose({accountId,to:'utest1iron',amount:5000n,...args}),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(ordinary.length,2);
  const proposal=await wallet.propose({accountId,to:'utest1bonsai',amount:5000n,funding:'ironwood',allowBonsaiRecipient:true});
  assert.equal(proposal.kind,'pq');assert.equal(proposal.operationId,op);assert.equal(proposal.route,'ironwood-bonsai');
  assert.equal(proposal.funding,'ironwood');assert.deepEqual(proposal.recipient,{address:'utest1bonsai',receiver:'bonsai',visibility:'transparent'});
  assert.equal(proposal.recipientValue,5000n);assert.equal(proposal.totalFee,15000n);assert.deepEqual(proposal.change,{pool:'ironwood',amount:80000n});
  assert.equal(proposal.transactionVersion,7);assert.equal(proposal.pcztVersion,3);assert.deepEqual(proposal.accountIds,[accountId]);
  assert.ok(Object.isFrozen(proposal));
  assert.equal(count('pq_propose'),1);
});

test('PQ intents are validated before the runtime and carry the wallet confirmations',async t=>{
  if(reexec(t))return;
  const seen=[];
  const {wallet,count}=await harness(t,{policy:false,script(command,args){
    if(command==='pq_propose'){seen.push(args);return review(args.funding);}
  }});
  const base={accountId,to:'utest1iron',funding:'bonsai'};
  for(const args of [{amount:0n},{amount:-1n},{amount:1n<<63n},{amount:5000},{amount:'5000'},
    {amount:5000n,memo:{text:'hi'}},{amount:5000n,payments:[{to:'x',amount:1n}]},{amount:5000n,allowBonsaiRecipient:'yes'},
    {amount:5000n,maxFee:-1n},{amount:5000n,idempotencyKey:''},{amount:5000n,kind:'shield'}]) {
    await assert.rejects(wallet.propose({...base,...args}),{code:'INVALID_ARGUMENT'},JSON.stringify(args,(_,v)=>typeof v==='bigint'?`${v}n`:v));
  }
  assert.equal(count('pq_propose'),0);
  // A wallet without a transaction policy still proposes PQ payments, gated on a synced wallet.
  await wallet.propose({...base,amount:'max',allowTransparentRecipient:true,maxFee:20000n});
  assert.deepEqual({...seen[0]},{accountId,to:'utest1iron',amount:'max',funding:'bonsai',allowTransparentRecipient:true,
    confirmations,maxFee:'20000',revision:'r1'});
});

test('an idempotency key returns the committed PQ review without selecting again',async t=>{
  if(reexec(t))return;
  const keys=new Set();const revisions=[];
  const {wallet}=await harness(t,{script(command,args){
    if(command==='pq_lookup_intent'){
      assert.equal('revision' in args,false,'a lookup reads no revision');
      revisions.push('lookup');return keys.has(args.idempotencyKey)?review(args.funding):null;
    }
    if(command!=='pq_propose')return;
    revisions.push(args.revision);
    keys.add(args.idempotencyKey);return review(args.funding);
  }});
  const intent={accountId,to:'utest1bonsai',amount:5000n,funding:'ironwood',allowBonsaiRecipient:true,idempotencyKey:'invoice-1'};
  const first=await wallet.propose(intent);
  assert.deepEqual(revisions,['lookup','r1']);
  const again=await wallet.propose(intent);
  assert.deepEqual(revisions,['lookup','r1','lookup'],'a retry stops at the key lookup');
  assert.equal(again.operationId,first.operationId);assert.equal(again.reviewCommitment,first.reviewCommitment);
});

test('send signs a Bonsai-funded payment with the phrase once, then uses the shared submission journal',async t=>{
  if(reexec(t))return;
  let signed=false;
  const {wallet,calls,secrets}=await harness(t,{script(command,args,mnemonic){
    if(command==='pq_propose')return review('bonsai');
    if(command==='payment_get')return state(signed);
    if(command==='pq_get')return {review:review('bonsai'),payment:state(signed)};
    if(command==='pq_sign_bonsai'){
      assert.deepEqual({...args},{operationId:op,proposalId:'88'.repeat(32),reviewCommitment:'99'.repeat(32)},'the phrase never travels in the JSON input; the signature is bound to the review');
      if(new TextDecoder().decode(mnemonic)==='wrong words')throw Error('SIGNER_MISMATCH');
      signed=true;return {operationId:op,txid,exactBytesSha256:'11'.repeat(32),revision:'r3'};
    }
    if(command==='payment_reconcile')return state(signed);
  }});
  const mnemonic=new TextEncoder().encode('abandon words');
  await assert.rejects(wallet.send({accountId,to:'utest1iron',amount:5000n,funding:'bonsai',bonsaiSigner:{mnemonic:new TextEncoder().encode('wrong words')}}),
    {code:'SIGNER_MISMATCH'});
  // No submission route is configured: the signed operation is retained and named.
  const error=await wallet.send({accountId,to:'utest1iron',amount:5000n,funding:'bonsai',bonsaiSigner:{mnemonic}}).then(()=>null,e=>e);
  assert.equal(error.code,'OBSERVATION_UNAVAILABLE');assert.equal(error.operationId,op);
  assert.ok(mnemonic.some(b=>b!==0),'the caller keeps its own buffer');
  for(const secret of secrets.filter(Boolean))assert.ok(secret.every(b=>b===0),'worker copy of a secret is zeroized');
  const order=calls.map(c=>c.command).filter(c=>!['payment_list','account_list','scan_state','enhancement_requests'].includes(c));
  // Each failure is enriched with the retained operation's state (the trailing payment_get).
  assert.deepEqual(order,['pq_propose','payment_get','pq_sign_bonsai','payment_get',
    'pq_propose','payment_get','pq_sign_bonsai','payment_reconcile','payment_get']);
  // A signed operation is never signed again.
  const before=calls.filter(c=>c.command==='pq_sign_bonsai').length;
  await assert.rejects(wallet.send({proposal:await wallet.propose({accountId,to:'utest1iron',amount:5000n,funding:'bonsai'}),bonsaiSigner:{mnemonic}}),{code:'OBSERVATION_UNAVAILABLE'});
  assert.equal(calls.filter(c=>c.command==='pq_sign_bonsai').length,before);
  // Bonsai funding without a phrase signer, or with a PCZT Signer, is refused before signing.
  signed=false;
  await assert.rejects(wallet.send({accountId,to:'utest1iron',amount:5000n,funding:'bonsai'}),{code:'SIGNER_REQUIRED'});
  await assert.rejects(wallet.send({accountId,to:'utest1iron',amount:5000n,funding:'bonsai',signer:{}}),{code:'METHOD_NOT_SUPPORTED'});
  assert.equal(calls.filter(c=>c.command==='pq_sign_bonsai').length,before);
  // A PQ proposal whose stored review differs is stale, never signed.
  const proposal=await wallet.propose({accountId,to:'utest1iron',amount:5000n,funding:'bonsai'});
  await assert.rejects(wallet.send({proposal:{...proposal,reviewCommitment:'00'.repeat(32)},bonsaiSigner:{mnemonic}}),{code:'STALE_PROPOSAL'});
});

test('Ironwood-funded payments sign only with a memory signer; others are refused before disclosure',async t=>{
  if(reexec(t))return;
  const {wallet,count}=await harness(t,{script(command){
    if(command==='pq_propose')return review('ironwood');
    if(command==='pq_get')return {review:review('ironwood'),payment:state(false)};
    if(command==='payment_get')return state(false,{route:'ironwood-bonsai',funding:'ironwood'});
  }});
  const intent={accountId,to:'utest1bonsai',amount:5000n,funding:'ironwood',allowBonsaiRecipient:true};
  await assert.rejects(wallet.send(intent),{code:'SIGNER_REQUIRED'});
  const external={getCapabilities:async()=>({}),authorize:async()=>({})};
  const error=await wallet.send({...intent,signer:external}).then(()=>null,e=>e);
  assert.equal(error.code,'METHOD_NOT_SUPPORTED');assert.equal(error.detail,'EXTERNAL_SIGNING_UNSUPPORTED');
  assert.equal(error.operationId,op);
  await assert.rejects(wallet.send({...intent,bonsaiSigner:{mnemonic:new Uint8Array(4)}}),{code:'INVALID_ARGUMENT'});
  assert.equal(count('pq_sign'),0);assert.equal(count('pq_export'),0);
});

test('external PCZT export and import dispatch PQ operations by kind',async t=>{
  if(reexec(t))return;
  const request=hex(pcztHeader(3));
  const {wallet,calls,count}=await harness(t,{script(command,args){
    if(command==='pq_propose')return review('bonsai');
    if(command==='pq_export')return {operationId:args.operationId,pczt:request,funding:[txid],txVersion:7,pcztVersion:3,coinType:1};
    if(command==='pq_import'){
      if(args.operationId===other)throw Error('OPERATION_NOT_FOUND');
      return {operationId:args.operationId,txid,exactBytesSha256:'22'.repeat(32),revision:'r4'};
    }
  }});
  const proposal=await wallet.propose({accountId,to:'utest1iron',amount:5000n,funding:'bonsai'});
  const exported=await wallet.pczt.export({proposal});
  assert.deepEqual(exported.bytes,pcztHeader(3));assert.deepEqual(exported.funding,[txid]);
  assert.equal(exported.operationId,op);assert.equal(exported.pcztVersion,3);assert.equal(exported.transactionVersion,7);
  const signed=await wallet.pczt.import({operationId:op,bytes:exported.bytes,kind:'pq'});
  assert.deepEqual(signed,{operationId:op,txid,exactBytesSha256:'22'.repeat(32)});
  assert.equal(calls.find(c=>c.command==='pq_import').args.pczt,request);
  for(const [bytes,code] of [[pcztHeader(2),'UNSUPPORTED_VERSION'],[pcztHeader(4),'UNSUPPORTED_VERSION'],[new Uint8Array(12),'INVALID_PCZT']]) {
    await assert.rejects(wallet.pczt.import({operationId:op,bytes,kind:'pq'}),{code});
  }
  await assert.rejects(wallet.pczt.import({operationId:op,bytes:exported.bytes,kind:'v6'}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(wallet.pczt.import({operationId:other,bytes:exported.bytes,kind:'pq'}),{code:'OPERATION_NOT_FOUND'});
  assert.equal(count('pq_import'),2);
});

test('operations.abandon cancels a PQ operation through the engine, confirming exported requests explicitly',async t=>{
  if(reexec(t))return;
  const {wallet,calls}=await harness(t,{script(command,args){
    if(command==='payment_abandon')throw Error('ROLE_PRECONDITION');
    if(command==='payment_get')return state(false,{exposure:'external'});
    if(command==='pq_cancel'){
      if(args.confirmNoExternalSignature!==true)throw Error('CONFIRMATION_REQUIRED');
      const s=state(false,{exposure:'external'});s.state.phase='abandoned';s.state.missing=[];return s;
    }
  }});
  const refused=await wallet.operations.abandon({operationId:op}).then(()=>null,e=>e);
  assert.equal(refused.code,'INVALID_ARGUMENT');assert.equal(refused.detail,'CONFIRMATION_REQUIRED');
  const done=await wallet.operations.abandon({operationId:op,confirmNoExternalSignature:true});
  assert.equal(done.phase,'abandoned');assert.equal(done.pq.exposure,'external');
  assert.deepEqual(calls.filter(c=>c.command==='pq_cancel').map(c=>c.args.confirmNoExternalSignature),[undefined,true]);
  await assert.rejects(wallet.operations.abandon({operationId:op,confirmNoExternalSignature:'yes'}),{code:'INVALID_ARGUMENT'});
});

test('getBalance adds Bonsai only when asked, and never reports missing coverage as zero',async t=>{
  if(reexec(t))return;
  let stored=null;
  const ordinary={accountId,scan:{revision:'r1',tipHeight:10,fullyScannedHeight:10,maxScannedHeight:10,scanComplete:true},amounts:null};
  const {wallet,count}=await harness(t,{script(command,args){
    if(command==='account_balance')return ordinary;
    if(command==='bonsai_read'){assert.deepEqual({...args},{accountId,confirmations});return {balance:stored,history:[]};}
  }});
  const plain=await wallet.getBalance({accountId});
  assert.equal('bonsai' in plain,false);assert.equal(count('bonsai_read'),0);
  assert.equal('bonsai' in await wallet.getBalance({accountId,bonsai:false}),false);
  assert.deepEqual((await wallet.getBalance({accountId,bonsai:true})).bonsai,{coverage:'incomplete'});
  stored={tipHeight:9,tipHash:'aa'.repeat(32),spendable:'70000',locked:'0',pending:'30000',total:'100000'};
  const withBonsai=await wallet.getBalance({accountId,bonsai:true});
  assert.deepEqual(withBonsai.bonsai,{coverage:'complete',tipHeight:9,tipHash:'aa'.repeat(32),spendable:70000n,locked:0n,pending:30000n,total:100000n});
  assert.equal(withBonsai.amounts,null,'the ordinary projection is unchanged');
  await assert.rejects(wallet.getBalance({accountId,bonsai:'yes'}),{code:'INVALID_ARGUMENT'});
});

test('sync runs Bonsai discovery only on an explicit public-discovery request',async t=>{
  if(reexec(t))return;
  const {wallet,count}=await harness(t,{});
  for(const bonsai of [{accounts:[accountId]},{accounts:[accountId],discovery:'private'},{accounts:[],discovery:'public'},
    {accounts:[accountId,accountId],discovery:'public'},{accounts:accountId,discovery:'public'}]) {
    await assert.rejects(wallet.sync({bonsai}),{code:'INVALID_ARGUMENT'});
  }
  // Without a light client the request fails explicitly; it never silently skips discovery.
  await assert.rejects(wallet.sync({bonsai:{accounts:[accountId],discovery:'public'}}),{code:'OBSERVATION_UNAVAILABLE'});
  assert.equal(count('bonsai_sync'),0);
});

test('deprecated wallet.bonsai sends map onto the journal: operation ids use the PQ operations',async t=>{
  if(reexec(t))return;
  const request=hex(pcztHeader(3));
  const {wallet,calls,count}=await harness(t,{script(command,args){
    if(command==='pq_propose')return review('bonsai',{route:'bonsai-bonsai',recipient:{address:'utest1bonsai',receiver:'bonsai',visibility:'transparent'},change:{pool:'bonsai',amount:'500'},recipientValue:'4000',fee:'500'});
    if(command==='pq_export')return {operationId:args.operationId,pczt:request,funding:[txid],txVersion:7,pcztVersion:3,coinType:1};
    if(command==='pq_sign_bonsai')return {operationId:op,txid,exactBytesSha256:'11'.repeat(32),revision:'r3'};
    if(command==='pq_import')return {operationId:op,txid,exactBytesSha256:'11'.repeat(32),revision:'r3'};
    if(command==='pq_cancel'){const s=state(false,{exposure:'external'});s.state.phase='abandoned';return s;}
  }});
  const statusReads=count('enhancement_requests');
  const payment=await wallet.bonsai.propose({accountId,to:'utest1bonsai',amount:4000n});
  // The old method's implied consent and funding, made explicit; no freshness gate, as before.
  assert.deepEqual({...calls.find(c=>c.command==='pq_propose').args},{accountId,to:'utest1bonsai',amount:'4000',funding:'bonsai',
    allowBonsaiRecipient:true,allowTransparentRecipient:true,confirmations,revision:'r1'});
  assert.equal(count('enhancement_requests'),statusReads);
  assert.equal(payment.paymentId,op);assert.deepEqual(payment.pczt,pcztHeader(3));assert.deepEqual(payment.funding,[txid]);
  assert.equal(payment.recipientValue,4000n);assert.equal(payment.changeValue,500n);assert.equal(payment.fee,500n);
  assert.equal(payment.txVersion,7);assert.equal(payment.pcztVersion,3);
  const mnemonic=new TextEncoder().encode('abandon words');
  assert.deepEqual(await wallet.bonsai.sign({paymentId:op,funding:payment.funding,mnemonic}),{paymentId:op,status:'signed'});
  assert.deepEqual(await wallet.bonsai.importPczt({paymentId:op,pczt:pcztHeader(3),funding:payment.funding}),{paymentId:op,status:'signed'});
  await assert.rejects(wallet.bonsai.importPczt({paymentId:op,pczt:pcztHeader(2),funding:[]}),{code:'UNSUPPORTED_VERSION'});
  const exported=await wallet.bonsai.exportPczt({paymentId:op});
  assert.deepEqual(exported,{paymentId:op,pczt:pcztHeader(3),funding:[txid]});
  // The exported request is released only on the caller's own confirmation (#455 I12).
  assert.deepEqual(await wallet.bonsai.cancel({paymentId:op}),{cancelled:true});
  assert.equal(calls.filter(c=>c.command==='pq_cancel').at(-1).args.confirmNoExternalSignature,false);
  assert.deepEqual(await wallet.bonsai.cancel({paymentId:op,confirmNoExternalSignature:true}),{cancelled:true});
  assert.equal(calls.filter(c=>c.command==='pq_cancel').at(-1).args.confirmNoExternalSignature,true);
  const cancels=count('pq_cancel');
  await assert.rejects(wallet.bonsai.cancel({paymentId:op,confirmNoExternalSignature:'yes'}),{code:'INVALID_ARGUMENT'});
  assert.equal(count('pq_cancel'),cancels);
  await assert.rejects(wallet.bonsai.sign({paymentId:op,funding:'x',mnemonic}),{code:'INVALID_ARGUMENT'});
  assert.equal(count('bonsai_propose')+count('bonsai_sign')+count('bonsai_export')+count('bonsai_import')+count('bonsai_cancel'),0);
});

test('operations.proposal rebuilds a PQ proposal from the stored review, with no idempotency key',async t=>{
  if(reexec(t))return;
  let restricted=false;
  const {wallet,count}=await harness(t,{script(command,args){
    if(command==='pq_get'){
      if(args.operationId===other)return null;
      return {review:review('bonsai',restricted?{restricted:true}:{}),payment:state(false)};
    }
    if(command==='payment_get')return state(false);
  }});
  const proposal=await wallet.operations.proposal({operationId:op});
  assert.equal(proposal.kind,'pq');assert.equal(proposal.operationId,op);assert.equal(proposal.route,'bonsai-ironwood');
  assert.equal(proposal.reviewCommitment,'99'.repeat(32));assert.equal(proposal.totalFee,15000n);
  assert.equal(count('pq_propose'),0,'nothing is proposed again');
  await assert.rejects(wallet.operations.proposal({operationId:other}),{code:'OPERATION_NOT_FOUND'});
  await assert.rejects(wallet.operations.proposal({operationId:'nope'}),{code:'INVALID_ARGUMENT'});
  restricted=true;
  await assert.rejects(wallet.operations.proposal({operationId:op}),{code:'ROLE_PRECONDITION'});
});

test('getHistory adds Bonsai movements only when asked, apart from the ordinary amounts',async t=>{
  if(reexec(t))return;
  let stored=null;
  const spend='aa'.repeat(32),receipt='bb'.repeat(32);
  const entry={accountId,txid:spend,balanceDelta:-5000n,totalReceived:0n,totalSpent:5000n,fee:1000n,minedHeight:9,transactionIndex:1,
    blockTime:null,expiryHeight:null,expiredAtMaxScannedHeight:null,isShielding:false,poolCrossing:true,pools:['ironwood'],unsupportedLegacy:null};
  const page={items:[entry],nextCursor:'c1',scan:{revision:'r1',tipHeight:10,fullyScannedHeight:10,maxScannedHeight:10,scanComplete:true},historyComplete:'unknown'};
  let history=false;
  const {wallet,count}=await harness(t,{script(command,args){
    if(command==='wallet_history')return page;
    // The journal: one PQ payment (whose txid is the ordinary entry) and one ordinary operation.
    if(command==='payment_list'&&history)return journal([op,other],args);
    if(command==='wallet_transaction')return null;
    if(command==='pq_get'&&history)return args.operationId===op
      ?{review:review('ironwood'),payment:{...state(true),state:{...state(true).state,steps:[{...state(true).state.steps[0],txid:spend}]}}}:null;
    if(command==='bonsai_read'){assert.deepEqual({...args},{accountId,confirmations});return {balance:stored,history:stored?[
      {txid:receipt,outputIndex:0,keyIndex:0,value:'7000',minedHeight:5,spentBy:spend},
      {txid:receipt,outputIndex:1,keyIndex:1,value:'3000',minedHeight:5,spentBy:null}]:[]};}
  }});
  const plain=await wallet.getHistory({accountId});
  assert.equal('bonsai' in plain,false);assert.equal(count('bonsai_read'),0);
  history=true;
  const sent=[{operationId:op,txid:spend,phase:'ready',route:'ironwood-bonsai',funding:'ironwood',
    recipient:{address:'utest1bonsai',receiver:'bonsai',visibility:'transparent'},recipientValue:5000n,totalFee:15000n,inOrdinaryHistory:true}];
  assert.deepEqual((await wallet.getHistory({accountId,bonsai:true})).bonsai,{coverage:'incomplete',sent,sentTruncated:false});
  stored={tipHeight:10,tipHash:'cc'.repeat(32),total:'3000',spendable:'3000',locked:'0',pending:'0'};
  const merged=await wallet.getHistory({accountId,bonsai:true});
  assert.deepEqual(merged.items,page.items,'ordinary entries and amounts are unchanged');
  assert.deepEqual(merged.bonsai,{coverage:'complete',items:[
    {txid:receipt,pool:'bonsai',received:10000n,spent:0n,minedHeight:5,inOrdinaryHistory:false},
    {txid:spend,pool:'bonsai',received:0n,spent:7000n,minedHeight:null,inOrdinaryHistory:true}].sort((a,b)=>(b.minedHeight??Infinity)-(a.minedHeight??Infinity)),
    sent,sentTruncated:false});
  const reads=count('bonsai_read');
  assert.equal('bonsai' in await wallet.getHistory({accountId,bonsai:true,cursor:'c1'}),false,'later pages carry no Bonsai section');
  assert.equal(count('bonsai_read'),reads);
  await assert.rejects(wallet.getHistory({accountId,bonsai:'yes'}),{code:'INVALID_ARGUMENT'});
});

test('getHistory lists the newest PQ payments first across a journal of more than 1000 operations',async t=>{
  if(reexec(t))return;
  const n=1205,ids=Array.from({length:n},(_,i)=>(i+1).toString(16).padStart(64,'0'));
  const tx=id=>'f'+id.slice(1);
  const page={items:[],nextCursor:'c1',scan:{revision:'r1',tipHeight:10,fullyScannedHeight:10,maxScannedHeight:10,scanComplete:true},historyComplete:'unknown'};
  const elsewhere={accountId,txid:tx(ids[n-1]),balanceDelta:-5000n,totalReceived:0n,totalSpent:5000n,fee:1000n,minedHeight:9,transactionIndex:1,
    blockTime:null,expiryHeight:null,expiredAtMaxScannedHeight:null,isShielding:false,poolCrossing:true,pools:['ironwood'],unsupportedLegacy:null};
  let history=false; // startup recovery sees an empty journal
  const {wallet,calls}=await harness(t,{script(command,args){
    if(command==='wallet_history')return page;
    if(command==='payment_list'&&history)return journal(ids,args);
    if(command==='bonsai_read')return {balance:null,history:[]};
    if(command==='pq_get'){const s={...state(true).state,operationId:args.operationId,
      steps:[{...state(true).state.steps[0],txid:tx(args.operationId)}]};
      return {review:{...review('ironwood'),operationId:args.operationId},payment:{...state(true),state:s}};}
    // The newest payment is in the account's ordinary history on a later page; the next
    // one only in another account's.
    if(command==='wallet_transaction'){
      if(args.txid===tx(ids[n-1]))return {txid:args.txid,raw:null,accounts:[elsewhere],outputs:[],scan:page.scan};
      if(args.txid===tx(ids[n-2]))return {txid:args.txid,raw:null,accounts:[{...elsewhere,accountId:'00000000-0000-4000-8000-000000000002'}],outputs:[],scan:page.scan};
      return null;
    }
  }});
  history=true;
  const {sent,sentTruncated}=(await wallet.getHistory({accountId,bonsai:true})).bonsai;
  assert.equal(sentTruncated,true);
  assert.equal(sent.length,1000);
  assert.deepEqual(sent.map(e=>e.operationId),ids.slice(n-1000).reverse(),'the newest 1000, newest first, none twice');
  assert.equal(sent[0].inOrdinaryHistory,true,'ordinary history beyond the first page counts');
  assert.equal(sent[1].inOrdinaryHistory,false,'another account\'s history does not');
  const lists=calls.filter(c=>c.command==='payment_list'&&c.args.newestFirst!==undefined).map(c=>c.args);
  assert.equal(lists.length,5,'five pages of 200 reach the bound');
  assert.ok(lists.every(a=>a.accountId===accountId&&a.newestFirst===true));
  assert.ok(lists.slice(1).every(a=>a.highWater!==undefined),'later pages read strictly below the last');
});

test('a legacy Bonsai payment id backfilled into a PQ operation submits through the journal, not the old path',async t=>{
  if(reexec(t))return;
  const legacy='00000000-0000-4000-8000-0000000000aa';
  const {wallet,calls}=await harness(t,{script(command,args){
    if(command==='pq_payment_operation'){assert.deepEqual({...args},{paymentId:legacy});return {operationId:op};}
    if(command==='payment_get'||command==='payment_reconcile')return state(true);
  }});
  // No broadcaster here: the journal names the operation it would submit.
  const error=await wallet.bonsai.broadcast({paymentId:legacy}).then(()=>null,e=>e);
  assert.equal(error?.code,'OBSERVATION_UNAVAILABLE');
  assert.equal(calls.some(c=>c.command==='bonsai_broadcast'),false,'the legacy checked broadcast is not used');
  assert.ok(calls.some(c=>c.command==='payment_reconcile'&&c.args.operationId===op),'the journal reads the operation');
});

test('signed PQ send uses only per-call sender consent and never retries a lost broadcast reply',async t=>{
  if(reexec(t))return;
  const {scalar,bytesField,concat}=await import('../clients/light-chain-reads-fixtures.js');
  const hash='34'.repeat(32),source={sourceId:'source',observedAt:new Date().toISOString()};
  const retained=state(true);
  const step=retained.state.steps[0];
  let covered=false;
  const dispatched=[];
  const {wallet,count}=await harness(t,{light:true,lightMethods:{
    getServerInfo(){return {pqTransparentSupport:true,chainName:'regtest'};},
    getTip(){return {...source,height:10,hash};},
    getTransaction(){return null;},
    getTreeState({height}){
      const block=height===0?this.network.genesisHash:hash;
      return {...source,network:this.network,point:{height,hash:block},sapling:null,ironwood:null,
        encoded:concat(scalar(2,height),bytesField(3,new TextEncoder().encode(block)))};
    },
    broadcastTransaction({bytes}){
      dispatched.push([...bytes]);
      throw Error('lost reply');
    },
  },script(command,args){
    if(command==='pq_propose')return review('bonsai');
    if(command==='pq_get')return {review:review('bonsai'),payment:retained};
    if(command==='payment_get'||command==='payment_reconcile')return retained;
    if(command==='scan_block_hash')return {revision:'r1',point:{height:10,hash}};
    if(command==='scan_plan')return {revision:'r1',ranges:[]};
    if(command==='scan_complete')return {};
    if(command==='payment_observe'){step.observation=args.observation;return retained;}
    if(command==='bonsai_sync'){
      assert.equal(args.accountId,accountId);
      covered=true;
      return {status:'complete',history:[],balance:{tipHeight:10,tipHash:hash,spendable:'0',locked:'5000',pending:'0',total:'5000'}};
    }
    if(command==='pq_broadcast'){
      if(!covered)throw Object.assign(Error('SYNC_REQUIRED'),{commit:'none'});
      step.attempts.push({attemptId:'0:1',outcome:'started',sourceId:'source',startedAt:args.wallTimeMs,completedAt:null,diagnosticCode:null});
      retained.state.phase='observing';
      return {status:'ready',attemptId:'0:1',bytes:new Uint8Array([1,2,3]),txid};
    }
    if(command==='payment_attempt_finish'){
      Object.assign(step.attempts[0],{outcome:args.outcome,completedAt:args.wallTimeMs});
      return retained;
    }
  }});
  const proposal=await wallet.propose({accountId,to:'utest1iron',amount:5000n,funding:'bonsai'});
  for(const accounts of [[other],[accountId,other]]){
    await assert.rejects(wallet.send({proposal,bonsai:{accounts,discovery:'public'}}),{code:'INVALID_ARGUMENT'});
  }
  await assert.rejects(wallet.send({proposal}),e=>e.code==='SYNC_REQUIRED'&&e.operationId===op&&e.paymentState.phase==='ready');
  assert.equal(count('bonsai_sync'),0);
  const pending=await wallet.send({proposal,bonsai:{accounts:[accountId],discovery:'public'}});
  assert.equal(pending.operationId,op);
  assert.deepEqual(dispatched,[[1,2,3]]);
  assert.deepEqual(step.attempts.map(a=>a.outcome),['unknown']);
  assert.equal(count('bonsai_sync'),1);
  assert.equal(count('pq_broadcast'),3);
  assert.equal(count('pq_propose'),1);
  assert.equal(count('pq_sign_bonsai'),0);
});
