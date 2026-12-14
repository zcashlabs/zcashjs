// Revision 2 Bonsai address shape check used for the wallet's own discovery reads (#453).
import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePqAddress} from '../../dist/src/clients/pq-address.js';

// Revision 2 transparent-including UA from the pinned zakura-core/common zcash_keys tests.
const main='tu1r0mmsjhr8raag8v774g46ljx6vl2sh2ums9n25v2622l46d2hhw4964fzkzmy0ue4eaamwl2npfyda2e307ewnqqe95avepukumuvqts32vt3pt8slnherdpf2zrf5k337p5ghy9qz0';

test('admits only checksummed Revision 2 tu addresses of the wallet network',()=>{
  assert.equal(validatePqAddress(main,'main'),main);
  for(const [value,family] of [[main,'test'],[main,'regtest'],[main.slice(0,-1)+'q','main'],[main.toUpperCase(),'main'],
    ['u1'+main.slice(3),'main'],[main.replace('r0m','b0m'),'main'],['tu1','main'],[7,'main'],[main+'q'.repeat(400),'main']])
    assert.throws(()=>validatePqAddress(value,family),{code:'INVALID_ARGUMENT'},String(value).slice(0,12)+family);
});
