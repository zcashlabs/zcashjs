// Facade admission for Bonsai calls (#453): `pqOnly` reaches pq_address_call, and the
// wallet's confirmations policy reaches pq_history_call / pq_send_call.
// Run: node --experimental-vm-modules bindings/tests/wallet-bonsai-admission.mjs
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import {copyBytes} from '../bytes.mjs';
let received;
const context=vm.createContext({Object,Array,Number,Uint8Array,TextDecoder,AbortSignal,TypeError,Error,Set,Reflect,JSON,BigInt});
const source=fs.readFileSync(new URL('../views.mjs',import.meta.url),'utf8');
const facade=new vm.SourceTextModule(source,{context});
const bound=source.match(/import \{([^}]*)\} from '\.\/bindings\.js'/)[1].split(',').map(name=>name.trim());
await facade.link(async name=>{
  const pq_address_call=(token,input,mnemonic,passphrase)=>{received={token,input:JSON.parse(input),mnemonic:[...mnemonic],passphrase:[...passphrase]};return '{"accountId":"a","address":"u","fresh":true}';};
  const routed=route=>(token,op,input)=>{received={route,op,input:JSON.parse(input)};return '{}';};
  const exports=name==='./wallet.mjs'?{initializeStorage:()=>{throw Error('unused');}}:name==='./bytes.mjs'?{copyBytes}:{...Object.fromEntries(bound.map(name=>[name,()=>{throw Error('wrong dispatch');}])),pq_address_call,pq_history_call:routed('history'),pq_send_call:routed('send')};
  return new vm.SyntheticModule(Object.keys(exports),function(){for(const [key,value] of Object.entries(exports))this.setExport(key,value);},{context});
});
await facade.evaluate();
const owner={},storage={generation:1,instance:owner,run:fn=>fn(),binding:()=>{}};
const views=facade.namespace.viewsForStorage(storage);
const accountId='00000000-0000-4000-8000-000000000000';
const call=args=>views.call(1,owner,'address_bonsai',args,undefined,new Uint8Array([1]),undefined);
for(const pqOnly of [undefined,false,true]) {
  received=undefined;
  assert.equal(call(pqOnly===undefined?{accountId}:{accountId,pqOnly}).address,'u');
  assert.deepEqual(received.input,pqOnly===undefined?{accountId}:{accountId,pqOnly},'pqOnly is passed through');
  assert.deepEqual(received.mnemonic,[1]);
}
const confirmations={trusted:3,untrusted:3,allowZeroConfirmationShielding:false};
for(const [operation,args,route,op] of [
  ['bonsai_sync',{accountId,replies:'{}',confirmations},'history','sync'],
  ['bonsai_read',{accountId,confirmations},'history','read'],
  ['bonsai_propose',{accountId,to:'t',amount:'1',confirmations},'send','propose'],
]) {
  views.call(1,owner,operation,args);
  assert.deepEqual([received.route,received.op],[route,op]);
  assert.deepEqual(received.input.confirmations,confirmations);
  assert.throws(()=>views.call(1,owner,operation,{...args,confirmations:{...confirmations,extra:1}}),/INVALID_ARGUMENT/);
}
// #455 B6: provisioning alone reaches pq_address_call (Rust and the SDK check its type).
for(const provisionOnly of [false,true]) {
  received=undefined;
  call({accountId,provisionOnly});
  assert.deepEqual(received.input,{accountId,provisionOnly},'provisionOnly is passed through');
}
// #455 I12: a legacy cancel carries the caller's own confirmation, boolean only.
for(const args of [{paymentId:accountId},{paymentId:accountId,confirmNoExternalSignature:false},
  {paymentId:accountId,confirmNoExternalSignature:true}]) {
  received=undefined;
  views.call(1,owner,'bonsai_cancel',args);
  assert.deepEqual([received.route,received.op,received.input],['send','cancel',args]);
}
assert.throws(()=>views.call(1,owner,'bonsai_cancel',{paymentId:accountId,confirmNoExternalSignature:'yes'}),/INVALID_ARGUMENT/);
assert.throws(()=>views.call(1,owner,'bonsai_cancel',{paymentId:accountId,other:true}),/INVALID_ARGUMENT/);
console.log('wallet-bonsai-admission: ok');
