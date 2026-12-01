// Shielded coin-holder voting over Valar Group's zcash_voting, run inside the
// wallet's own native engine (the voting build of @zcashlabs/zcash.js-native).
// The engine opens no connections: every request it makes is performed here
// with fetch, on this thread, while the round driver runs on the owner thread.
const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
const encoder = new TextEncoder();
let decoder;

// Argument and result encoding of the native call transport.
function encodeArgs(args) {
  const chunks = [];
  const u32 = (tag, n) => { const b = new Uint8Array(5); b[0] = tag; new DataView(b.buffer).setUint32(1, n, true); chunks.push(b); };
  for (const v of args) {
    if (v === undefined || v === null) chunks.push(Uint8Array.of(0));
    else if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new TypeError('INVALID_ARGUMENT');
      u32(1, v);
    } else if (typeof v === 'string') { const s = encoder.encode(v); u32(2, s.length); chunks.push(s); }
    else if (v instanceof Uint8Array) { u32(3, v.length); chunks.push(v.slice()); }
    else throw new TypeError('INVALID_ARGUMENT');
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
function decodeResult(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) throw failure('PROTOCOL_MISMATCH');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let value;
  switch (bytes[1]) {
    case 0: value = undefined; break;
    case 1: value = view.getUint32(2, true); break;
    case 2: value = (decoder ??= new TextDecoder('utf-8', { fatal: true })).decode(bytes.subarray(6, 6 + view.getUint32(2, true))); break;
    case 3: value = bytes.slice(6, 6 + view.getUint32(2, true)); break;
    case 4: value = bytes[2] === 1; break;
    default: throw failure('PROTOCOL_MISMATCH');
  }
  if (bytes[0] === 0) return value;
  throw failure(typeof value === 'string' ? value : 'RUNTIME_PANIC');
}

function failure(code, message = code) {
  const known = /^[A-Z_]+$/.test(code);
  return Object.assign(new Error(known ? message : code), { code: known ? code : 'VOTING_FAILED' });
}
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const unhex = text => Uint8Array.from(text.match(/../g) ?? [], b => parseInt(b, 16));
const json = text => JSON.parse(text);

/** Fetches bytes from `url`, refusing anything but a 2xx response. */
async function bytesFrom(fetchImpl, url, signal) {
  const response = await fetchImpl(url, { signal, redirect: 'error' });
  if (!response.ok) throw failure('TRANSPORT_ERROR', `${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** An AbortSignal that fires after `ms` (Hermes has no AbortSignal.timeout). */
function timeout(ms) {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** Performs one request for the engine and reports how it ended. */
async function perform(fetchImpl, request) {
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body ? { body: unhex(request.body) } : {}),
      // The engine classifies redirects itself: never follow one.
      redirect: 'manual',
      signal: timeout(request.timeoutMs),
    });
  } catch (error) {
    // fetch cannot say whether bytes left before it failed.
    return { failure: 'after', message: String(error?.message ?? error) };
  }
  try {
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.length > request.maxResponseBytes) return { failure: 'read', message: 'response body exceeds the limit' };
    return { status: response.status, headers: [...response.headers.entries()], body: hex(body) };
  } catch (error) {
    return { failure: 'read', message: String(error?.message ?? error) };
  }
}

/**
 * Voting bound to `wallet`, which must run on the voting build of the native engine:
 * on React Native, @zcashlabs/zcash.js-native's voting build; on Node, the engine
 * from `@zcashlabs/zcash.js-voting/engine`, passed as the wallet's `runtime.engine`
 * and here as `options.engine`.
 */
// Per-process count of advance() runs; each run's request channel is named after it.
let runs = 0;

export async function createVoting(wallet, options) {
  const engine = wallet?.[ENGINE];
  const transport = options?.engine ?? globalThis.__zakuraNative;
  if (!engine || !transport) throw failure('RUNTIME_UNAVAILABLE', 'Voting needs a wallet running on the voting engine.');
  // Every call is asynchronous: in browsers the engine lives in a worker.
  const call = async (name, args) => decodeResult(await transport.start(0, name, encodeArgs(args)));
  const identity = json(await call('identity', []));
  if (identity.voting !== true) throw failure('RUNTIME_UNAVAILABLE', 'The native engine was built without voting.');
  const { config: source, network, path, walletId, fetch: fetchImpl = globalThis.fetch, signal } = options ?? {};
  if (typeof source !== 'string' || !['mainnet', 'testnet', 'regtest'].includes(network)
    || (path !== undefined && typeof path !== 'string') || typeof walletId !== 'string' || !walletId) throw failure('INVALID_ARGUMENT');
  const owned = async (name, args) => decodeResult(await transport.start(engine.runtime, name, encodeArgs(args)));

  // Static config (pinned by its source), then the first dynamic mirror that resolves.
  const staticUrl = source.split('?')[0];
  const staticBytes = await bytesFrom(fetchImpl, staticUrl, signal);
  const resolvedStatic = json(await call('voting_config_static', [source, staticBytes]));
  let dynamicBytes, config, lastError;
  for (const url of resolvedStatic.dynamic_config_urls) {
    try {
      dynamicBytes = await bytesFrom(fetchImpl, url, signal);
      config = json(await call('voting_config_resolve', [source, staticBytes, dynamicBytes, null]));
      break;
    } catch (error) { lastError = error; }
  }
  if (!config) throw lastError ?? failure('TRANSPORT_ERROR');
  // No path: voting.db in the wallet's directory, encrypted with the wallet's key when it is.
  const database = await owned('voting_open', [path ?? '', walletId, engine.generation]);
  const rounds = new Map();
  let closed = false;
  const open = () => { if (closed) throw failure('CLOSED'); };

  async function roundResponse(roundId) {
    open();
    if (rounds.has(roundId)) return rounds.get(roundId);
    let lastFailure;
    for (const server of config.vote_servers) {
      try {
        const response = await bytesFrom(fetchImpl, `${server.url.replace(/\/$/, '')}/shielded-vote/v1/round/${roundId}`, signal);
        const round = json(await call('voting_round_trusted', [source, staticBytes, dynamicBytes, roundId, response]));
        await owned('voting_round_ensure', [database, network, source, staticBytes, dynamicBytes, roundId, response, round.title || roundId]);
        rounds.set(roundId, { response, round });
        return rounds.get(roundId);
      } catch (error) { lastFailure = error; }
    }
    throw lastFailure ?? failure('TRANSPORT_ERROR');
  }
  // The delegation pipeline's request: the account, at the round's snapshot.
  const pipelineArgs = async (roundId, { accountId, treeState, generation = engine.generation }) => {
    const { round } = await roundResponse(roundId);
    return [generation, database, JSON.stringify({
      network, roundParams: round.roundParams, roundName: round.title || roundId, anchorTreeState: hex(treeState), accountUuid: accountId,
    })];
  };
  const roundArgs = async (roundId, last) => {
    const { response } = await roundResponse(roundId);
    return [database, network, source, staticBytes, dynamicBytes, roundId, response, last];
  };

  return Object.freeze({
    /** Rounds the signed config authenticates: `[{ roundId, eaPk }]`. */
    rounds: () => config.authenticated_rounds.map(r => Object.freeze({ roundId: r.round_id, eaPk: r.ea_pk })),
    /** A round's metadata from the vote chain, bound to the signed config, and registered locally. */
    round: async roundId => (await roundResponse(roundId)).round,
    /** A new voting hotkey. Keep `secret` in secure storage, as you keep a mnemonic. */
    generateHotkey: async () => {
      const hotkey = json(await call('voting_hotkey_generate', [network]));
      return Object.freeze({ secret: unhex(hotkey.secret), address: unhex(hotkey.address) });
    },
    /** Records the voter's choices: `[{ proposalId, option }]`, `option: null` to skip. */
    ballot: async (roundId, choices) => { open(); await owned('voting_ballot', await roundArgs(roundId, JSON.stringify(choices))); },
    /** Whether `accountId` can vote in the round, given the snapshot `treeState` (TreeState protobuf bytes). */
    eligibility: async (roundId, input) => json(await owned('voting_eligibility', await pipelineArgs(roundId, input))),
    /**
     * Splits the account's eligible notes at the snapshot into the round's bundles,
     * which the round driver then delegates (see `advance`). Returns the layout.
     */
    setupBundles: async (roundId, input) => { open(); return json(await owned('voting_setup_bundles', await pipelineArgs(roundId, input))); },
    /**
     * Runs the round until only the app can make progress, serving the engine's
     * network requests meanwhile, and returns why it stopped (`report.quiescence`).
     * Pass `hotkeySecret` once votes may be cast, and `delegation` to delegate.
     */
    advance: async (roundId, { hotkeySecret, delegation, nowSeconds } = {}) => {
      // This run's own request channel: another voter's advance() never performs its
      // requests through its own fetch, and the reverse (#109). It only has to be unique in
      // this process, so a counter does; Hermes has no Web Crypto to draw on.
      const channel = `run-${++runs}`;
      const context = JSON.stringify({
        channel,
        ...(nowSeconds === undefined ? {} : { nowSeconds }),
        ...(hotkeySecret ? { hotkeySecret: hex(hotkeySecret) } : {}),
        ...(delegation ? { delegation: {
          generation: engine.generation, accountUuid: delegation.accountId, signerToken: delegation.signerToken,
          roundName: delegation.roundName ?? roundId, anchorTreeState: hex(delegation.treeState),
        } } : {}),
      });
      let done = false;
      const run = owned('voting_advance', await roundArgs(roundId, context));
      // Handled at once: a driver failure while the loop below sleeps or fetches must
      // reject advance(), not surface as an unhandled rejection that ends the process (#101).
      run.then(() => { done = true; }, () => { done = true; });
      while (!done) {
        const next = await call('voting_host_next', [channel]);
        if (next === undefined) { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
        const request = json(next);
        const reply = await perform(fetchImpl, request);
        await call('voting_host_reply', [channel, String(request.id), JSON.stringify(reply)]);
      }
      return json(await run);
    },
    /**
     * The signing authority for `accountId`, re-derived from the app's mnemonic on
     * the wallet's engine and bound to the account (which checks it covers the
     * account's viewing key). Pass the token as `delegation.signerToken`.
     */
    signer: async (accountId, mnemonic, passphrase = '') => {
      open();
      const restored = json(await owned('signer_create_account', [engine.generation, 'account_restore_signer',
        JSON.stringify({ accountId }), encoder.encode(mnemonic), encoder.encode(passphrase)]));
      await owned('signer_bind', [restored.signerToken, engine.generation, accountId]);
      return restored.signerToken;
    },
    close: async () => { if (!closed) { closed = true; await owned('voting_close', [database]); } },
  });
}
