// A JS reload with a wallet open and native calls in flight (#279, #280), on Hermes
// through the real JSI module: zakura-hermes-host --reload runs this script in one JS
// runtime (phase "first"), destroys that runtime without running its pending
// CallInvoker work, then runs it again in a new runtime on the same JS-thread queue
// (phase "second"). The second runtime must reopen the wallet (the first one's native
// runtime was destroyed and released it), and the first runtime's late results must
// not reach it. The native objects the first runtime left on runtime 0 (a viewing-key
// handle it never freed) must be gone too (#350). Calls on a native runtime go through
// native.start, as the SDK makes them: the blocking native.call refuses them (#376).
// Plain script, no bundling: only __zakuraNative and host globals.
(function () {
  var native = globalThis.__zakuraNative;
  var PARAMS = '{"encoding":"regtest","Overwinter":10,"Sapling":20,"Blossom":30,"Heartwood":40,"Canopy":50,'
    + '"Nu5":60,"Nu6":70,"Nu6_1":80,"Nu6_2":90,"Nu6_3":100}';

  function utf8(text) {
    var out = [];
    for (var i = 0; i < text.length; i++) out.push(text.charCodeAt(i) & 0x7f);
    return out;
  }
  function u32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }
  function tagged(tag, bytes) { return [tag].concat(u32(bytes.length), bytes); }
  function encode(values) {
    var out = [];
    values.forEach(function (value) { out = out.concat(value); });
    return new Uint8Array(out);
  }
  var str = function (text) { return tagged(2, utf8(text)); };
  var bytes = function (list) { return tagged(3, list); };
  var number = function (n) { return [1].concat(u32(n)); };
  var none = [0];
  function generation(result) {
    if (result[0] !== 0 || result[1] !== 1) throw new Error('open failed: ' + String.fromCharCode.apply(null, result.slice(6)));
    return result[2] | (result[3] << 8) | (result[4] << 16) | (result[5] << 24);
  }
  function open(runtime) {
    var genesis = [];
    for (var i = 0; i < 32; i++) genesis.push(3);
    var key = [];
    for (var j = 0; j < 32; j++) key.push(7);
    return native.start(runtime, 'storage_initialize_native', encode([
      str(globalThis.__hostScratch + '/reload-wallet'), str('zcash-js-network/1'), bytes(utf8(PARAMS)), bytes(genesis),
      bytes(key)])).then(generation);
  }
  function fail(error) {
    globalThis.__hostError = String(error && error.message || error);
    globalThis.__hostDone = false;
  }

  // A viewing-key handle on runtime 0, a native object only JavaScript frees.
  var UFVK = 'uviewregtest144wz2yp95kwgdp70ehmf0krq47ftkjqj5x4d66uxluw2fga0qg7ryd49yxzdm64uewephagsfz98uar3h73xa3zpl8d2wwykhwmxeu8w4ypff6nk23r9d706t9gxaqn5js8wpd7f3g2wgvm2xdf5t3kvwgd7u0ng45n7z9t7jwsru3tfpxm4r5csa20u3z8ys9gjh4hv5wjldlwf4f8uec5dhv7awvwjwrqcu96d85lyp836u7z6vksj62d5tarzzhl2ldeh7jf7zszy4g024frgdlyek8nw8k0dmjxnwtyky932qta7sfw7mwhx59kle0n9hfp25lpgtr3fg99snygqydz7qc3flmtuemn9vt30lzywx3uujw8jk8rt6hz6vtrelaywtzrxsmv600lnuwsw7hfcrvfvtumm2232zvk0y6neud887jaluzqrs9nppza8dfjl4dvk93lwndj6u5naf2cdke43f2d9xzmcn0w24d4c7s8xfrf0';
  function objects() {
    var result = native.call(0, 'object_count', new Uint8Array(0));
    if (result[0] !== 0 || result[1] !== 1) throw new Error('object_count failed');
    return result[2] | (result[3] << 8) | (result[4] << 16) | (result[5] << 24);
  }

  try {
    if (globalThis.__hostPhase === 'second' && objects() !== 0) {
      throw new Error('the reloaded runtime\'s native objects were not released');
    }
    if (globalThis.__hostPhase === 'first') {
      var viewing = native.call(0, 'viewing_open', encode([bytes(utf8(PARAMS)), str('ufvk'), str(UFVK),
        str('["transparent","sapling","ironwood"]')]));
      if (viewing[0] !== 0 || objects() !== 1) throw new Error('viewing_open failed');
    }
    var runtime = native.createRuntime();
    open(runtime).then(function (wallet) {
      if (globalThis.__hostPhase === 'first') {
        // Owner-thread calls still queued or running when the JS runtime goes away.
        for (var k = 0; k < 500; k++) {
          native.start(runtime, 'storage_binding', encode([number(wallet)]));
        }
        globalThis.__hostDone = true;
        return undefined;
      }
      return native.start(runtime, 'storage_binding', encode([number(wallet)])).then(function (result) {
        if (!(result instanceof Uint8Array) || result[0] !== 0) throw new Error('storage_binding failed');
        return native.start(runtime, 'storage_close', encode([number(wallet)]));
      }).then(function (result) {
        if (!(result instanceof Uint8Array) || result[0] !== 0) throw new Error('storage_close failed');
        native.destroyRuntime(runtime);
        globalThis.__hostDone = true;
      });
    }).catch(fail);
  } catch (error) {
    fail(error);
  }
})();
