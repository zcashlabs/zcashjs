// Shielded coin-holder voting over Valar Group's zcash_voting, run inside the
// wallet's own native engine (the voting build of @zcashlabs/zcash.js-native).
// The round driver runs on a thread of its own. On React Native the engine performs
// the driver's requests itself (#346), and the config, round and round-list fetches
// (#371); elsewhere (and with options.fetch) each is performed here with fetch, its
// body passed as bytes, never as text.
const ENGINE = Symbol.for('@zcashlabs/zcash.js/native-engine');
// Every error voting rejects with is a VotingError made here or by the engine entries (#332).
import { engineError, isVotingError } from './engine/failure.js';

export { isVotingError };
// Made on first use, not at import: on React Native the SDK installs TextEncoder, and an
// app may import this package before the SDK (#300).
let encoder, decoder;
const utf8 = text => (encoder ??= new TextEncoder()).encode(text);

// Argument and result encoding of the native call transport.
function encodeArgs(args) {
  const chunks = [];
  const u32 = (tag, n) => { const b = new Uint8Array(5); b[0] = tag; new DataView(b.buffer).setUint32(1, n, true); chunks.push(b); };
  args.forEach((v, i) => {
    if (v === undefined || v === null) chunks.push(Uint8Array.of(0));
    else if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw failure('INVALID_ARGUMENT', `Engine argument ${i} is not a u32.`);
      u32(1, v);
    } else if (typeof v === 'string') { const s = utf8(v); u32(2, s.length); chunks.push(s); }
    else if (v instanceof Uint8Array) { u32(3, v.length); chunks.push(v); } // concat copies it
    else throw failure('INVALID_ARGUMENT', `Engine argument ${i} is not a number, string or Uint8Array.`);
  });
  return concat(chunks);
}
function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
function decodeResult(bytes, passthrough = false) {
  const malformed = () => failure('PROTOCOL_MISMATCH', 'Malformed engine result.');
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) throw malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // A value's length must match the frame exactly: never read past it or ignore a rest.
  const sized = length => {
    if (bytes.length !== (length ?? (bytes.length >= 6 ? 6 + view.getUint32(2, true) : -1))) throw malformed();
    return bytes.subarray(6);
  };
  let value;
  switch (bytes[1]) {
    case 0: sized(2); value = undefined; break;
    case 1: sized(6); value = view.getUint32(2, true); break;
    case 2: try { value = (decoder ??= new TextDecoder('utf-8', { fatal: true })).decode(sized()); } catch { throw malformed(); } break;
    case 3: value = sized().slice(); break;
    case 4: sized(3); value = bytes[2] === 1; break;
    default: throw malformed();
  }
  if (bytes[0] === 0) return value;
  throw engineFailure(typeof value === 'string' ? value : 'RUNTIME_PANIC', passthrough);
}

/**
 * A VotingError with `code`. `message` is fixed package text: never a supplied URL, server or
 * engine text, or a secret (#332). Such text, when there is any, is in `cause`.
 */
function failure(code, message, cause, extra) {
  return engineError(code, message, cause, extra);
}
// The codes voting rejects with (docs/api/voting.md#errors), the same on every platform (#300).
const CODES = new Set(['INVALID_ARGUMENT', 'TRANSPORT_ERROR', 'CONFIG_INVALID', 'PROTOCOL_MISMATCH', 'NETWORK_MISMATCH',
  'RUNTIME_UNAVAILABLE', 'ASSET_UNAVAILABLE', 'STORAGE_ERROR', 'STORAGE_BUSY', 'RESOURCE_LIMIT', 'ABORTED', 'CLOSED',
  'WORKER_CRASHED', 'RUNTIME_PANIC', 'DOMAIN_INVALID', 'NOT_ELIGIBLE', 'VOTING_FAILED',
  // The wallet is not scanned to the round's snapshot; a busy database or a briefly unavailable server (#348).
  'SYNC_REQUIRED', 'RETRY_LATER',
  // The vote servers that answered describe a round's proposals differently (#425).
  'SERVERS_DISAGREE']);
// Engine codes with a documented meaning under another name.
const ALIASES = {
  // A handle the engine closed: the voting database, closed with its wallet, or the wallet itself.
  STALE_HANDLE: 'CLOSED',
  // The voting database is encrypted with another key than the wallet's.
  KEY_MISMATCH: 'STORAGE_ERROR',
};
// Fixed messages for failures the engine reports; its own text is the error's `cause` (#332).
const ENGINE_MESSAGES = {
  INVALID_ARGUMENT: 'The voting engine refused an argument.',
  CONFIG_INVALID: 'The voting config failed to decode or validate.',
  PROTOCOL_MISMATCH: 'The voting engine reported a protocol mismatch.',
  NETWORK_MISMATCH: 'The voting data is for another network.',
  RUNTIME_UNAVAILABLE: 'The voting engine is unavailable.',
  TRANSPORT_ERROR: 'A voting request failed.',
  STORAGE_ERROR: 'The voting database could not be opened or written.',
  STORAGE_BUSY: 'The voting database is open in another owner.',
  RESOURCE_LIMIT: 'The voting engine has too many calls or runtimes open.',
  ABORTED: 'The voting call was aborted.',
  CLOSED: 'Voting, the wallet or the engine is closed.',
  WORKER_CRASHED: 'The voting engine crashed: close it and create a new one.',
  RUNTIME_PANIC: 'The native voting engine panicked: close voting and the wallet, then open both again.',
  DOMAIN_INVALID: 'The wallet runtime panicked earlier: close voting and the wallet, then open both again.',
  NOT_ELIGIBLE: 'The account has no eligible notes at the snapshot.',
  VOTING_FAILED: 'The voting engine failed.',
  SYNC_REQUIRED: 'The wallet is not synced to the round\'s snapshot height: sync it, then call again.',
  RETRY_LATER: 'The voting database or a server is briefly unavailable: call again later.',
  SERVERS_DISAGREE: 'The vote servers describe the round\'s proposals differently.',
  // The wallet's own codes, which signer() and deriveHotkey() pass through (#347).
  SIGNER_REQUIRED: 'The signer token is not bound to this account: call signer() for it first.',
  STALE_HANDLE: 'The signer token or the wallet is closed: open the wallet and call signer() again.',
};
/**
 * An engine failure (`CODE`, `CODE: detail` or plain text) as a documented code, with a fixed
 * message and the engine's text as `cause`. Any other engine code becomes VOTING_FAILED (or the
 * documented code it means), the engine's own code kept as `engineCode`. `passthrough` keeps the
 * wallet's codes (signer()).
 */
function engineFailure(text, passthrough = false, cause = new Error(text)) {
  const [, tag] = /^([A-Z_]+)(?::|$)/.exec(text) ?? [];
  const code = tag && (passthrough || CODES.has(tag)) ? tag : ALIASES[tag] ?? 'VOTING_FAILED';
  const message = ENGINE_MESSAGES[code] ?? 'The wallet refused the signer or hotkey call.';
  return failure(code, message, cause, tag && tag !== code ? { engineCode: tag } : undefined);
}
/** The bytes `start()` (a `transport.start` call) resolves, decoded; a rejection that is not a VotingError becomes one. */
async function started(start, passthrough = false) {
  let bytes;
  try { bytes = await start(); } catch (error) {
    if (isVotingError(error)) throw error;
    // A transport error with a documented `code`, or (React Native's) the code as its message.
    // Read without invoking getters: it is a foreign value.
    const own = key => { try { return Object.getOwnPropertyDescriptor(error, key)?.value; } catch { return undefined; } };
    const tag = [own('code'), own('message')].find(value => typeof value === 'string' && /^[A-Z_]+$/.test(value));
    throw engineFailure(tag ?? 'VOTING_FAILED', passthrough, error);
  }
  return decodeResult(bytes, passthrough);
}
const invalid = message => failure('INVALID_ARGUMENT', message);
// What a voter sees of a bound round's proposals, in order, as one comparable string (#425): each
// proposal's id and title, and its options' indexes, labels and descriptions (so their count too).
const proposalsKey = round => JSON.stringify((round?.proposals ?? []).map(p => [p?.id, p?.title,
  (p?.options ?? []).map(o => [o?.index, o?.label, o?.description ?? ''])]));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
/** Hex of a byte input, refusing anything but a Uint8Array (of `length` bytes, when given). */
function hexOf(field, value, length) {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.length !== length)) {
    throw failure('INVALID_ARGUMENT', `${field} must be a Uint8Array${length === undefined ? '' : ` of ${length} bytes`}.`);
  }
  return hex(value);
}
/** `text` parsed as JSON, or PROTOCOL_MISMATCH naming what it came from. */
function json(raw, what = 'engine result') {
  try { return JSON.parse(raw); }
  catch (error) { throw failure('PROTOCOL_MISMATCH', `Malformed ${what}: not JSON.`, error); }
}
/** An optional options object: `{}` when omitted, INVALID_ARGUMENT naming `field` when not an object. */
function optionsOf(field, value) {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null) throw invalid(`${field} must be an object.`);
  return value;
}
/** A UTF-8 Uint8Array secret (as the SDK's accounts.import takes) or a string, as bytes, or INVALID_ARGUMENT naming its type (#213). */
function secretBytes(field, value, required = false) {
  const bytes = typeof value === 'string' ? utf8(value) : value instanceof Uint8Array ? value : undefined;
  if (!bytes) {
    const type = value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value === 'object' ? value.constructor?.name ?? 'an object' : typeof value;
    throw invalid(`${field} must be a string or a UTF-8 Uint8Array, not ${type}.`);
  }
  if (required && !bytes.length) throw invalid(`${field} must not be empty.`);
  return bytes;
}
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Standard padded base64 as bytes, or INVALID_ARGUMENT naming `field` (Hermes may lack atob). */
function base64Bytes(field, value) {
  if (value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw invalid(`${field} must be standard base64 or a Uint8Array.`);
  const bits = Array.from(value.replace(/=+$/, ''), c => BASE64.indexOf(c).toString(2).padStart(6, '0')).join('');
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], b => parseInt(b, 2));
}
const isU32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const ROUND_ID = /^[0-9a-f]{64}$/;
/** A non-empty string, or INVALID_ARGUMENT naming `field`. */
function text(field, value) {
  if (typeof value !== 'string' || !value) throw invalid(`${field} must be a non-empty string.`);
  return value;
}

// React Native's fetch follows redirects whatever `redirect` says, and its responses
// have no `redirected`: a final URL other than the one requested gives it away.
const redirected = (response, url) => response.redirected ?? (!!response.url && response.url !== url);

/** `list`, a config field that must name at least one entry. */
function entries(list, field) {
  if (!Array.isArray(list) || !list.length) throw failure('PROTOCOL_MISMATCH', `The voting config lists no ${field}.`);
  return list;
}

/**
 * Options on every request: no cookies or HTTP authentication sent or stored (a shared cookie jar would
 * link a device's helper posts to each other and to its other traffic), and no referrer (#300).
 */
const PRIVATE = Object.freeze({ credentials: 'omit', referrerPolicy: 'no-referrer' });

/** How long one config, round or PIR request may take, body included, before it fails (#197). */
const FETCH_TIMEOUT_MS = 30_000;
/** How long openRounds() reuses the vote chain's round list before fetching it again (#348). */
const ROUND_LIST_TTL_MS = 60_000;
/** Whether `bytes` start, after whitespace, as a JSON object. */
const isJsonObject = bytes => {
  for (const b of bytes) if (b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09) return b === 0x7b;
  return false;
};

/** `signal`, when given, must be an AbortSignal. */
function signalOf(field, signal) {
  if (signal !== undefined && typeof signal?.addEventListener !== 'function') throw invalid(`${field} must be an AbortSignal.`);
  return signal;
}
const checkAborted = (signal, what) => {
  if (signal?.aborted) throw failure('ABORTED', `${what} was aborted.`, signal.reason);
};

/**
 * Fetches bytes from `url`, refusing anything but a 2xx response. Fails with ABORTED when
 * `signal` aborts and TRANSPORT_ERROR past FETCH_TIMEOUT_MS, even if `fetchImpl` ignores its signal.
 */
async function bytesFrom(fetchImpl, url, signal) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  const timer = setTimeout(() => { timedOut = true; abort(); }, FETCH_TIMEOUT_MS);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort);
  const aborted = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  aborted.catch(() => {});
  // No URL in the messages (#332): the platform's own error is the `cause`.
  const failed = error => timedOut ? failure('TRANSPORT_ERROR', `A voting request had no response within ${FETCH_TIMEOUT_MS / 1000} seconds.`, error)
    : signal?.aborted ? failure('ABORTED', 'A voting request was aborted.', error)
      : failure('TRANSPORT_ERROR', 'A voting request failed.', error);
  try {
    let response;
    try {
      response = await Promise.race([fetchImpl(url, { ...PRIVATE, signal: controller.signal, redirect: 'error' }), aborted]);
    } catch (error) { throw failed(error); }
    if (redirected(response, url)) throw failure('TRANSPORT_ERROR', 'A voting request was redirected.');
    if (!response.ok) throw failure('TRANSPORT_ERROR', 'A voting request returned an HTTP error.', undefined, { status: response.status });
    try {
      return new Uint8Array(await Promise.race([response.arrayBuffer(), aborted]));
    } catch (error) { throw failed(error); }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** The body of `response`, or undefined past `limit` bytes, read no further than that. */
async function boundedBody(response, limit, abort) {
  if (Number(response.headers.get('content-length')) > limit) {
    abort();
    return undefined;
  }
  // React Native's fetch has no streams: there the whole body arrives at once.
  const reader = response.body?.getReader?.();
  if (!reader) {
    const body = new Uint8Array(await response.arrayBuffer());
    return body.length > limit ? undefined : body;
  }
  const chunks = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      abort();
      reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return concat(chunks);
}

/**
 * Performs one request for the engine and reports how it ended: `[meta, body]`, the reply's
 * metadata and the response body's bytes (undefined for a failure).
 */
async function perform(fetchImpl, request, signal) {
  // Aborts at the request's deadline or when `signal` does; the timer is cleared however it ends (Hermes has
  // no AbortSignal.timeout). setTimeout fires at once past 2^31-1 ms, so clamp to that.
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, Math.min(request.timeoutMs, 0x7fffffff));
  signal.addEventListener('abort', abort);
  try {
    let response;
    try {
      response = await fetchImpl(request.url, {
        ...PRIVATE,
        method: request.method,
        headers: request.headers,
        ...(request.body.length ? { body: request.body } : {}),
        // The engine classifies redirects itself: never follow one.
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      // fetch cannot say whether bytes left before it failed.
      return [{ failure: 'after', message: String(error?.message ?? error) }];
    }
    // Browsers hide an unfollowed redirect (status 0, no headers) and React Native
    // follows it regardless; neither leaves a 3xx the engine could classify.
    if (response.type === 'opaqueredirect' || redirected(response, request.url)) {
      abort();
      return [{ failure: 'read', message: 'redirect: the platform hides or follows it' }];
    }
    try {
      const body = await boundedBody(response, request.maxResponseBytes, abort);
      if (!body) return [{ failure: 'read', message: 'response body exceeds the limit' }];
      return [{ status: response.status, headers: [...response.headers.entries()] }, body];
    } catch (error) {
      return [{ failure: 'read', message: String(error?.message ?? error) }];
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/**
 * How many of the engine's requests advance() performs at once unless
 * `options.maxConcurrentRequests` says otherwise (#294). zcash_voting delivers a
 * vote's helper shares and readiness probes in parallel (16 to 32 posts), and each
 * waits only until its own deadline.
 */
const MAX_CONCURRENT_REQUESTS = 16;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A request `voting_host_next` returned: a u32 LE length, that many bytes of JSON
 * metadata, then the body's bytes (#346). Only the small metadata is decoded as text:
 * bodies never pass through hex, JSON or a text decoder (a 1.6 MB PIR query took about
 * 10 s on Hermes that way, whose fallback TextDecoder runs in JavaScript).
 */
function hostRequest(bytes) {
  const malformed = cause => failure('PROTOCOL_MISMATCH', 'Malformed engine request.', cause);
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) throw malformed();
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (length > bytes.length - 4) throw malformed();
  let meta;
  try { meta = JSON.parse((decoder ??= new TextDecoder('utf-8', { fatal: true })).decode(bytes.subarray(4, 4 + length))); }
  catch (error) { throw malformed(error); }
  if (typeof meta !== 'object' || meta === null) throw malformed();
  return { ...meta, body: bytes.subarray(4 + length) };
}

/**
 * Serves the round driver running on `channel` until it ends, and returns its report.
 *
 * With `native`, the engine performs the driver's requests itself (#346): this only
 * waits for the driver to report progress or end. Otherwise each turn takes the requests
 * the engine has queued, up to `limit` in flight, and answers each as soon as it settles
 * (#294), its body passed as bytes; when nothing new was queued, it asks whether the driver
 * has ended (#296). Then it waits: on `wait` where the engine offers it (native engines:
 * the engine resolves it once the driver queues a request, reports progress or ends, so
 * nothing polls), racing a request settling here; otherwise on a timer, polling fast while
 * requests flow and backing off to 200 ms while the driver works.
 *
 * `host` makes the per-turn calls, on the voting runtime: off the JavaScript thread on
 * React Native (#346). `cancel` cancels the driver.
 *
 * Once `stop` aborts, the driver is cancelled (#297): requests in flight are aborted
 * through their signal, requests still queued are refused unperformed, and this keeps
 * serving until the engine reports the driver's end. The native engine reports ABORTED
 * at once and detaches (#366): a proof in progress finishes on its own thread and is
 * kept for the next run, which the engine starts only once that proof is saved.
 *
 * `onTurn`, when given, runs at the start of every turn (advance() takes the driver's
 * progress events there, #295).
 */
async function serveDriver({ host, wait, cancel, native, fetchImpl, channel, limit, stop, onTurn }) {
  // Aborts what is in flight when `stop` does, or once the driver has ended.
  const local = new AbortController();
  const active = new Set();
  // Resolved when a request settles or `stop` aborts, then re-armed: a turn that finds it
  // already resolved does not sleep.
  let wake, woken;
  const arm = () => { woken = new Promise(resolve => { wake = resolve; }); };
  arm();
  let hostError, cancelled, ended = false;
  const cancelDriver = () => { cancelled ??= cancel().catch(() => {}); };
  const onStop = () => { local.abort(); cancelDriver(); wake(); };
  if (stop.aborted) onStop();
  else stop.addEventListener('abort', onStop);
  const answer = async request => {
    const [reply, body] = local.signal.aborted
      ? [{ failure: 'before', message: 'advance() stopped' }]
      : await perform(fetchImpl, request, local.signal);
    await host('voting_host_reply', [channel, String(request.id), JSON.stringify(reply), body ?? null]);
  };
  // The driver's outcome: its report, undefined while it runs; a driver failure throws.
  const outcome = async () => {
    try {
      const result = await host('voting_advance_result', [channel]);
      if (result !== undefined) ended = true;
      return result;
    } catch (error) { ended = true; throw error; }
  };
  // The engine's wait in progress, and whether it also ends on a queued request: one at a
  // time, unless this side can take requests again and the one waiting would not end for them.
  let waiting;
  const engineWait = requests => {
    if (!waiting || (requests && !waiting.requests)) {
      // A wait the engine refuses falls back to a short timer rather than spinning.
      const promise = wait(requests).then(() => true, () => sleep(10).then(() => true));
      waiting = { requests, promise };
      promise.then(() => { if (waiting?.promise === promise) waiting = undefined; });
    }
    return waiting.promise;
  };
  try {
    for (let delay = 10; ;) {
      await onTurn?.();
      let took = 0;
      // A stopped run refuses one queued request per turn: the cancelled engine queues no more.
      while (!native && (local.signal.aborted ? !took : active.size < limit)) {
        const next = await host('voting_host_next', [channel]);
        if (next === undefined) break;
        took++;
        const task = answer(hostRequest(next)).catch(error => { hostError ??= error; })
          .finally(() => { active.delete(task); wake(); });
        active.add(task);
      }
      if (hostError) throw hostError;
      if (took && !local.signal.aborted) { delay = 10; continue; }
      const report = await outcome();
      if (report !== undefined) return json(report);
      if (wait) {
        await Promise.race([engineWait(!native && !local.signal.aborted && active.size < limit), woken]);
        arm();
        continue;
      }
      // Once stopped, every turn waits on a timer: the engine's calls can settle through
      // microtasks alone, and the driver ending needs timers to run (#194).
      const settled = await Promise.race([sleep(delay).then(() => false), ...(local.signal.aborted ? [] : [woken.then(() => true)])]);
      arm();
      delay = took || settled ? 10 : Math.min(delay * 2, 200);
    }
  } finally {
    stop.removeEventListener('abort', onStop);
    local.abort();
    // A host failure leaves the driver running: cancel it and wait for it to end, unless
    // the engine itself has stopped answering.
    if (!ended) {
      cancelDriver();
      try { while (await outcome() === undefined) await (wait ? engineWait(false) : sleep(10)); } catch {}
    }
    await Promise.all(active);
    await cancelled;
  }
}

/**
 * Voting bound to `wallet`, which must run on the voting build of the native engine:
 * on React Native, @zcashlabs/zcash.js-native's voting build; on Node, the engine
 * from `@zcashlabs/zcash.js-voting/engine`, passed as the wallet's `runtime.engine`
 * and here as `options.engine`.
 */
// Each advance() run's request channel: this copy of the package's random prefix, then a
// count. The prefix keeps two copies sharing one engine apart (#109); it needs to be
// unique, not secret, so Math.random serves where Web Crypto is missing (Hermes).
const instance = `${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
let runCount = 0;
let getCount = 0;

/**
 * `url`'s bytes, fetched by the native engine's own HTTP client (`voting_fetch`, #371),
 * as bytesFrom() fetches them with fetch: a 2xx response only, TRANSPORT_ERROR after
 * FETCH_TIMEOUT_MS, ABORTED when `signal` aborts. React Native's fetch follows a redirect
 * whatever `redirect` asks, and on iOS sends the app's cookies with the redirected request;
 * the engine's client follows none and has no cookie store.
 */
async function nativeBytes(call, url, signal) {
  // No URL in the messages (#332), as in bytesFrom().
  if (signal?.aborted) throw failure('ABORTED', 'A voting request was aborted.', signal.reason);
  const id = `${instance}-get-${++getCount}`;
  const onAbort = () => { call('voting_fetch_cancel', [id]).catch(() => {}); };
  signal?.addEventListener('abort', onAbort);
  try {
    return await call('voting_fetch', [id, url, FETCH_TIMEOUT_MS]);
  } catch (error) {
    if (signal?.aborted) throw failure('ABORTED', 'A voting request was aborted.', error);
    throw error;
  } finally { signal?.removeEventListener('abort', onAbort); }
}

/** A round's status on the vote chain (the vote chain's SessionStatus). */
export const RoundStatus = Object.freeze({ ACTIVE: 1, TALLYING: 2, FINALIZED: 3, PENDING: 4, CEREMONY_FAILED: 5 });
const STATUS_NAMES = Object.fromEntries(Object.entries(RoundStatus).map(([name, value]) => [value, name.toLowerCase()]));
/**
 * Why `round` takes no more ballots or delegations, or undefined while it does (#212): a status
 * past ACTIVE, or its voteEndTime (Unix seconds) reached at `now`.
 */
function votingEnded(round, now = Date.now() / 1000) {
  if ([RoundStatus.TALLYING, RoundStatus.FINALIZED, RoundStatus.CEREMONY_FAILED].includes(round.status)) {
    return STATUS_NAMES[round.status];
  }
  if (round.voteEndTime > 0 && now >= round.voteEndTime) return 'voting ended';
  return undefined;
}
// What advance() reports for a round that has ended: the actions it would otherwise ask the app for.
const APP_ACTIONS = ['needs_bundle_setup', 'needs_ballot', 'needs_delegation_signatures'];
// advance()'s input asking for one share-tracking pass instead of a driver run (trackShares(), #295).
const TRACK = Symbol('trackShares');
// zcash_voting's ceiling for vote proofs proved at once.
const MAX_PROOF_CONCURRENCY = 15;
// A share-tracking pass that had nothing to look at (a finalized or failed round).
const NO_PASS = Object.freeze({ unconfirmed_at_entry: null, confirmed: [], resubmitted: [], ambiguous: [],
  unrecoverable: [], cancelled: false, next_delay_seconds: null });

// The built-in networks' genesis blocks (the SDK's network presets): how a wallet's network is
// told apart, since the SDK's Network is an opaque { identity, genesisHash }.
const GENESIS = {
  '00040fe8ec8471911baa1db1266ea15dd06b4a8a5c453883c000b031973dce08': 'mainnet',
  '05a60a92d99d85997cce3b87616c089f6124d7342af37106edc76126334a2c38': 'testnet',
};
/**
 * Refuses `network` for a wallet (or light client) on another chain (#211, #455 I13): mainnet and
 * testnet are known by their genesis block, and any other (custom) network is only ever regtest.
 */
function checkNetwork(wallet, network, what = 'wallet', option = 'options.network') {
  const genesis = wallet.network?.genesisHash;
  if (typeof genesis !== 'string') throw invalid(`${what} has no network: pass the ${what === 'wallet' ? 'WalletClient voting runs on' : 'zcash.js light client'}.`);
  const walletNetwork = GENESIS[genesis];
  if ((walletNetwork ?? 'regtest') !== network) {
    throw failure('NETWORK_MISMATCH', `${option} is ${network}, but the ${what} is on `
      + `${walletNetwork ?? 'a custom network'}.`);
  }
}

export async function createVoting(wallet, options) {
  const engine = wallet?.[ENGINE];
  if (!engine) {
    throw failure('RUNTIME_UNAVAILABLE', 'Voting needs a wallet running on the voting engine '
      + '(React Native, or the engine from @zcashlabs/zcash.js-voting/engine passed as runtime.engine).');
  }
  if (typeof options !== 'object' || options === null) throw invalid('options must be { config, network, walletId, ... }.');
  const transport = options?.engine ?? globalThis.__zakuraNative;
  if (typeof transport?.start !== 'function') {
    throw failure('RUNTIME_UNAVAILABLE', 'Pass the engine the wallet runs on as options.engine.');
  }
  const { config: source, network, path, walletId, fetch: fetchImpl = globalThis.fetch, allowUnpinnedConfig,
    maxConcurrentRequests = MAX_CONCURRENT_REQUESTS } = options;
  const signal = signalOf('options.signal', options.signal);
  if (typeof source !== 'string' || !/^https?:\/\//i.test(source)) throw invalid('options.config must be an absolute http(s) URL.');
  if (allowUnpinnedConfig !== undefined && typeof allowUnpinnedConfig !== 'boolean') {
    throw invalid('options.allowUnpinnedConfig must be a boolean.');
  }
  // The static config is the trust root (it names the keys that sign each round): it must be
  // pinned by its checksum unless the app opts out explicitly (#189).
  if (!/^[^?#]*\?(?:[^#]*&)?checksum=sha256:[0-9a-f]{64}(?:&[^#]*)?$/.test(source) && allowUnpinnedConfig !== true) {
    throw invalid('options.config must be pinned by its checksum: end it with ?checksum=sha256:<64 lowercase hex> '
      + '(or pass allowUnpinnedConfig: true to trust whatever the server serves).');
  }
  if (!['mainnet', 'testnet', 'regtest'].includes(network)) throw invalid('options.network must be mainnet, testnet or regtest.');
  if (path !== undefined && typeof path !== 'string') throw invalid('options.path must be a string.');
  if (typeof walletId !== 'string' || !walletId) throw invalid('options.walletId must be a non-empty string.');
  if (typeof fetchImpl !== 'function') throw invalid('options.fetch must be a function.');
  if (!Number.isInteger(maxConcurrentRequests) || maxConcurrentRequests < 1 || maxConcurrentRequests > 256) {
    throw invalid('options.maxConcurrentRequests must be an integer from 1 to 256.');
  }
  checkNetwork(wallet, network);
  // Every call is asynchronous: in browsers the engine lives in a worker.
  const call = (name, args) => started(() => transport.start(0, name, encodeArgs(args)));
  const identity = json(await call('identity', []));
  if (identity.voting !== true) {
    throw failure('RUNTIME_UNAVAILABLE', 'The native engine was built without voting. On React Native, install '
      + '@zcashlabs/zcash.js-native-voting instead of @zcashlabs/zcash.js-native; on Node and browsers, pass the engine '
      + 'from @zcashlabs/zcash.js-voting/engine (as runtime.engine and options.engine).');
  }
  // The native engine performs the round driver's requests itself (#346), unless the app
  // passed its own fetch: then every request goes through it, as on every other platform.
  const nativeHttp = identity.votingHttp === true && options.fetch === undefined;
  // So does every config, round and round-list fetch (#371): none goes through React Native's fetch.
  const get = nativeHttp ? (url, signal) => nativeBytes(call, url, signal) : (url, signal) => bytesFrom(fetchImpl, url, signal);
  // Native engines resolve voting_wait when a run has something for this side, instead of
  // this side polling on a timer (#346).
  const engineWaits = identity.votingHttp === true;

  let closed = false;
  const open = () => { if (closed) throw failure('CLOSED', 'This voting instance is closed: create another with createVoting().'); };
  // Calls on the owner runtime, refused once close() has begun: a call that was waiting
  // (on a round fetch, say) when close() ran never reaches the closed database (#195).
  // `wallet`: a call on the wallet's key authority, which rejects with the wallet's own codes.
  // `secret`: the result carries a secret, so the engine's frame is cleared once decoded (#347).
  const owned = async (name, args, wallet = false, secret = false) => {
    open();
    const encoded = encodeArgs(args);
    // Cleared once start() returns, which has copied them: arguments may carry a hotkey secret, mnemonic or
    // passphrase (#300), and a call whose session closes (a reload) never settles (#350).
    // A secret result's frame is cleared once decoded (decodeResult copies the value out).
    let frame;
    try {
      return await started(() => {
        try {
          const pending = transport.start(engine.runtime, name, encoded);
          return secret ? Promise.resolve(pending).then(bytes => (frame = bytes)) : pending;
        } finally { encoded.fill(0); }
      }, wallet);
    } finally {
      if (frame instanceof Uint8Array) frame.fill(0);
    }
  };
  // Releases a signer token on the wallet's runtime; one already gone (its wallet closed) is released.
  const releaseToken = token => started(() => transport.start(engine.runtime, 'signer_release', encodeArgs([token])), true)
    .catch(error => { if (error.code !== 'STALE_HANDLE') throw error; });
  // Authenticating the config and binding rounds to it are pure, but the first takes about
  // a second for a large config (#298). They run on a runtime of their own, off the
  // JavaScript thread on React Native and Node and never queued behind the wallet's owner;
  // runtime 0 where the engine has no runtimes to give (browsers, whose engine is a worker).
  // So do the other calls that need no wallet: the static config and hotkey generation
  // (#348), and advance()'s per-turn calls, off the JavaScript thread while a driver runs (#346).
  let verifier = 0;
  try { verifier = transport.createRuntime?.() ?? 0; } catch { verifier = 0; }
  const verify = (name, args) => started(() => transport.start(verifier, name, encodeArgs(args)));
  const release = () => { if (verifier) transport.destroyRuntime?.(verifier); verifier = 0; };

  // Static config (pinned by its source), then the first dynamic mirror that resolves.
  // The engine keeps what it authenticated for exactly these bytes, so later calls that
  // pass them again are not slowed by re-verifying every round in the config (#298).
  const staticUrl = source.split('?')[0];
  let staticBytes, dynamicBytes, config;
  async function loadDynamic(mirrors, signal) {
    let lastError;
    for (const url of mirrors) {
      try {
        const bytes = await get(url, signal);
        const resolved = json(await verify('voting_config_resolve', [source, staticBytes, bytes, null]));
        entries(resolved.vote_servers, 'vote servers');
        return { bytes, resolved };
      } catch (error) { lastError = error; }
    }
    throw lastError;
  }
  let mirrors;
  try {
    staticBytes = await get(staticUrl, signal);
    const resolvedStatic = json(await verify('voting_config_static', [source, staticBytes]));
    mirrors = entries(resolvedStatic.dynamic_config_urls, 'dynamic config URLs');
    ({ bytes: dynamicBytes, resolved: config } = await loadDynamic(mirrors, signal));
  } catch (error) { release(); throw error; }
  // No path: voting.db in the wallet's directory, encrypted with the wallet's key when it is.
  const database = await owned('voting_open', [path ?? '', walletId, engine.generation]).catch(error => {
    release();
    if (error.code !== 'INVALID_ARGUMENT') throw error;
    // The engine's own reason, when it gives one, is in the cause's cause (#332).
    throw failure('INVALID_ARGUMENT', (path === undefined
      ? 'The wallet has no directory for voting.db: pass options.path.'
      : 'options.path was refused: it must be an absolute path, and an encrypted wallet keeps its voting data '
        + 'in its own directory (omit options.path).'), error);
  });
  const rounds = new Map();
  // Running advance() calls, by their halt(): close() stops each.
  const runs = new Set();
  // Channels of stopped runs whose driver may still be finishing a proof (#366): whenProofsSaved() waits for them.
  const stopped = new Set();
  // signer() tokens this instance issued and has not released: close() releases them (#426).
  const signers = new Set();
  // Every call in flight, settled however it ends: close() waits for them all (#195).
  const inFlight = new Set();
  const tracked = fn => (...args) => {
    const promise = (async () => { open(); return fn(...args); })();
    const settled = promise.then(() => {}, () => {});
    inFlight.add(settled);
    settled.then(() => inFlight.delete(settled));
    return promise;
  };
  let closing;

  // A round's response, bound to the config and registered locally. Concurrent callers
  // share one fetch; `fresh` (round()) fetches again unless one is in flight, so the app
  // sees the round's current phase, and later calls use what it fetched. A caller's
  // `signal` ends its own wait, and the fetch once no caller is left waiting (#197).
  function roundResponse(roundId, { fresh = false, signal } = {}) {
    open();
    // The id goes into the vote server's URL: only a round id, never a path the caller picks (#196).
    if (typeof roundId !== 'string' || !ROUND_ID.test(roundId)) {
      throw invalid('roundId must be a round id: 64 lowercase hex characters.');
    }
    // Checked here, before any request: a vote server never learns of a round the config does
    // not authenticate, which the engine would refuse to bind anyway (#426).
    if (!config.authenticated_rounds.some(r => r.round_id === roundId)) {
      throw invalid('The voting config does not authenticate this round: use a round from rounds() (or refresh()).');
    }
    checkAborted(signal, 'The round fetch');
    let entry = rounds.get(roundId);
    if (!entry || (fresh && !entry.pending)) {
      const current = entry = { pending: true, waiting: 0, controller: new AbortController() };
      entry.promise = fetchRound(roundId, entry.controller.signal).then(value => { current.pending = false; return value; }, error => {
        if (rounds.get(roundId) === current) rounds.delete(roundId);
        throw error;
      });
      // Every caller handles it; this keeps one whose callers all aborted from going unhandled.
      entry.promise.catch(() => {});
      rounds.set(roundId, entry);
    }
    if (!entry.pending) return entry.promise;
    entry.waiting++;
    if (!signal) return entry.promise;
    const shared = entry;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (--shared.waiting === 0 && shared.pending) shared.controller.abort();
        reject(failure('ABORTED', 'The round fetch was aborted.', signal.reason));
      };
      signal.addEventListener('abort', onAbort);
      shared.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
  // The round from every configured vote server at once, each answer bound to the signed config.
  // The config signs a round's election key but not its proposals (#425): every server that
  // answers must describe them the same way, or the round fails with SERVERS_DISAGREE, so one
  // dishonest server cannot relabel, reorder, add or drop the options a ballot's indexes pick.
  // A server that fails or is refused is left out; the first answer in config order is used.
  async function fetchRound(roundId, signal) {
    const answers = await Promise.all(config.vote_servers.map(async server => {
      try {
        const response = await get(`${server.url.replace(/\/$/, '')}/shielded-vote/v1/round/${encodeURIComponent(roundId)}`, signal);
        const round = json(await verify('voting_round_trusted', [source, staticBytes, dynamicBytes, roundId, response]));
        return { server, response, round, proposals: proposalsKey(round) };
      } catch (error) { return { server, error }; }
    }));
    open();
    checkAborted(signal, 'The round fetch');
    const bound = answers.filter(answer => !answer.error);
    if (!bound.length) throw answers.at(-1).error;
    const [first] = bound;
    const other = bound.find(answer => answer.proposals !== first.proposals);
    if (other) {
      throw failure('SERVERS_DISAGREE', 'The vote servers describe the round\'s proposals differently.',
        new Error(`${first.server.url} and ${other.server.url} disagree on round ${roundId}'s proposals`));
    }
    const { response, round } = first;
    await owned('voting_round_ensure', [database, network, source, staticBytes, dynamicBytes, roundId, response, round.title || roundId]);
    return { response, round };
  }
  // The delegation pipeline's request: the account, at the round's snapshot.
  const pipelineArgs = async (roundId, input) => {
    if (typeof input !== 'object' || input === null) throw invalid('input must be { accountId, treeState }.');
    const { accountId, treeState, generation = engine.generation } = input;
    if (typeof accountId !== 'string' || !accountId) throw invalid('input.accountId must be a non-empty string.');
    const anchorTreeState = hexOf('input.treeState', treeState);
    const signal = signalOf('input.signal', input.signal);
    const { round } = await roundResponse(roundId, { signal });
    checkAborted(signal, 'The call');
    return [generation, database, JSON.stringify({
      network, roundParams: round.roundParams, roundName: round.title || roundId, anchorTreeState, accountUuid: accountId,
    })];
  };
  const roundArgs = async (roundId, last, signal) => {
    const { response } = await roundResponse(roundId, { signal });
    checkAborted(signal, 'The call');
    return [database, network, source, staticBytes, dynamicBytes, roundId, response, last];
  };

  // The vote chain's round list for openRounds() (#348). The servers send no ETag or
  // Last-Modified, so a list is reused for ROUND_LIST_TTL_MS; concurrent callers share one
  // fetch. Each server is asked first for its overview (`/rounds/overview`: only the rounds
  // not yet finalized or failed, a few bytes where the full list is megabytes), and for the
  // full list (`/rounds`) only when it has no overview.
  // A caller's `signal` ends its own wait, and the fetch once no caller is left waiting
  // (as for a round); on React Native that cancels the engine's GET (#371). close() ends it.
  let listCache;
  function roundList(signal, fresh) {
    const now = Date.now();
    if (fresh || !listCache || (!listCache.pending && now - listCache.at >= ROUND_LIST_TTL_MS)) {
      const entry = listCache = { pending: true, at: now, waiting: 0, controller: new AbortController() };
      entry.promise = fetchRoundList(entry.controller.signal).then(bytes => { entry.pending = false; entry.at = Date.now(); return bytes; },
        error => { if (listCache === entry) listCache = undefined; throw error; });
      entry.promise.catch(() => {});
    }
    const entry = listCache;
    if (!entry.pending) return entry.promise;
    entry.waiting++;
    if (!signal) return entry.promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (--entry.waiting === 0 && entry.pending) entry.controller.abort();
        reject(failure('ABORTED', 'The round list fetch was aborted.', signal.reason));
      };
      signal.addEventListener('abort', onAbort);
      entry.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
  async function fetchRoundList(signal) {
    let lastFailure;
    for (const server of config.vote_servers) {
      const base = `${server.url.replace(/\/$/, '')}/shielded-vote/v1/rounds`;
      for (const url of [`${base}/overview`, base]) {
        try {
          const bytes = await get(url, signal);
          // A server without the overview may answer 200 with its web app's HTML: only a JSON object counts.
          if (url !== base && !isJsonObject(bytes)) throw failure('PROTOCOL_MISMATCH', 'The vote server has no round overview.');
          return bytes;
        } catch (error) {
          open();
          if (signal.aborted) throw error;
          lastFailure = error;
        }
      }
    }
    throw lastFailure;
  }

  const api = Object.freeze({
    /** Rounds the signed config authenticates: `[{ roundId, eaPk }]`. */
    rounds: () => {
      open();
      return config.authenticated_rounds.map(r => Object.freeze({ roundId: r.round_id, eaPk: r.ea_pk }));
    },
    /** Rounds the config lists but this wallet cannot use: `[{ roundId, reason: 'malformed' | 'unauthenticated', detail? }]`. */
    skippedRounds: () => {
      open();
      return (config.skipped_rounds ?? []).map(({ round_id: roundId, reason, detail }) => Object.freeze({ roundId, reason, ...(detail ? { detail } : {}) }));
    },
    /**
     * The rounds open for ballots now (ACTIVE, before their voteEndTime), from one request for the
     * vote chain's round list, each bound to the signed config: `[{ roundId, round }]`. Nothing is
     * written to the voting database. Status and end time are the vote server's, unsigned.
     */
    openRounds: tracked(async options => {
      const { signal, nowSeconds = Math.floor(Date.now() / 1000), fresh = false } = optionsOf('options', options);
      signalOf('options.signal', signal);
      if (!isU32(nowSeconds)) throw invalid('options.nowSeconds must be Unix seconds.');
      if (typeof fresh !== 'boolean') throw invalid('options.fresh must be a boolean.');
      checkAborted(signal, 'The round list fetch');
      const list = await roundList(signal, fresh);
      open();
      return json(await verify('voting_open_rounds', [source, staticBytes, dynamicBytes, list, nowSeconds]))
        .map(({ roundId, round }) => Object.freeze({ roundId, round }));
    }),
    /**
     * Fetches the dynamic config again, so rounds published since createVoting() (or the last
     * refresh) are listed. The static config stays the one createVoting() pinned.
     */
    refresh: tracked(async options => {
      const signal = signalOf('options.signal', optionsOf('options', options).signal);
      checkAborted(signal, 'The config fetch');
      const loaded = await loadDynamic(mirrors, signal);
      open();
      ({ bytes: dynamicBytes, resolved: config } = loaded);
      listCache = undefined;
    }),
    /** A round's metadata from the vote chain, bound to the signed config, and registered locally. */
    round: tracked(async (roundId, options) => {
      const signal = signalOf('options.signal', optionsOf('options', options).signal);
      return (await roundResponse(roundId, { fresh: true, signal })).round;
    }),
    /**
     * A new voting hotkey. Store `secret` in secure storage, as you keep a mnemonic, before its first use, and
     * load it on later runs: a new one for a round already started cannot vote with the delegated weight (#299).
     */
    generateHotkey: tracked(async () => {
      // Bytes, never hex in JSON, so every copy but the app's can be cleared (#348): the
      // engine's result holds the 64-byte secret, then the 43-byte address. It needs no
      // wallet, so it runs on the verifier's runtime, off the JavaScript thread on React Native.
      // started() turns a transport rejection into a VotingError; the raw result is kept to clear it.
      let raw, bytes;
      try {
        bytes = await started(async () => (raw = await transport.start(verifier, 'voting_hotkey_generate', encodeArgs([network]))));
        if (!(bytes instanceof Uint8Array) || bytes.length !== 64 + 43) throw failure('PROTOCOL_MISMATCH', 'Malformed engine result.');
        return Object.freeze({ secret: bytes.slice(0, 64), address: bytes.slice(64) });
      } finally {
        if (raw instanceof Uint8Array) raw.fill(0);
        if (bytes instanceof Uint8Array) bytes.fill(0);
      }
    }),
    /**
     * The account's recoverable hotkey for the round (#347): derived in the engine from the
     * account's spending key (so from the mnemonic) and the round id. The same mnemonic, account
     * and round give the same hotkey on any device, so a lost copy is derived again; another round
     * or account gives an unrelated one. `signerToken` is signer()'s, for `accountId`.
     */
    deriveHotkey: tracked(async (roundId, input) => {
      if (typeof roundId !== 'string' || !ROUND_ID.test(roundId)) {
        throw invalid('roundId must be a round id: 64 lowercase hex characters.');
      }
      const { accountId, signerToken } = optionsOf('input', input);
      text('input.accountId', accountId);
      if (!isU32(signerToken)) throw invalid('input.signerToken must be the token signer() returned.');
      // The signer's own codes (SIGNER_REQUIRED, STALE_HANDLE) pass through, as from signer().
      const bytes = await owned('voting_hotkey_derive', [signerToken, engine.generation, accountId, network, roundId], true, true);
      if (!(bytes instanceof Uint8Array) || bytes.length !== 64 + 43) {
        throw failure('PROTOCOL_MISMATCH', 'Malformed engine result.');
      }
      try {
        return Object.freeze({ secret: bytes.slice(0, 64), address: bytes.slice(64) });
      } finally { bytes.fill(0); }
    }),
    /** Records the voter's choices: `[{ proposalId, option }]`, `option: null` to skip. */
    ballot: tracked(async (roundId, choices, options) => {
      if (!Array.isArray(choices) || choices.some(c => typeof c !== 'object' || c === null || !isU32(c.proposalId)
        || (c.option !== null && !isU32(c.option)))) {
        throw invalid('choices must be [{ proposalId, option }]: integer proposalId, and option an integer or null.');
      }
      if (!choices.length) throw invalid('choices must list at least one proposal (option: null skips one).');
      const signal = signalOf('options.signal', optionsOf('options', options).signal);
      const { round } = await roundResponse(roundId, { signal });
      const ended = votingEnded(round);
      if (ended) throw invalid(`The round takes no more ballots (${ended}).`);
      await owned('voting_ballot', await roundArgs(roundId, JSON.stringify(choices), signal));
    }),
    /** Whether `accountId` can vote in the round, given the snapshot `treeState` (TreeState protobuf bytes). */
    eligibility: tracked(async (roundId, input) => {
      const args = await pipelineArgs(roundId, input);
      try {
        return json(await owned('voting_eligibility', args));
      } catch (error) {
        // An account without notes at the snapshot is not eligible, not a failure (#213): the engine
        // reports it as NOT_ELIGIBLE, as setupBundles() rejects for it (#300).
        if (error.code !== 'NOT_ELIGIBLE') throw error;
        return { distinctNotes: 0, eligibleWeightZatoshi: 0, eligible: false,
          skippedSuffixBundles: 0, skippedSuffixNotes: 0, skippedSuffixValueZatoshi: 0 };
      }
    }),
    /**
     * Splits the account's eligible notes at the snapshot into the round's bundles,
     * which the round driver then delegates (see `advance`). Returns the layout.
     */
    setupBundles: tracked(async (roundId, input) => json(await owned('voting_setup_bundles', await pipelineArgs(roundId, input)))),
    /**
     * Runs the round until only the app can make progress, serving the engine's
     * network requests meanwhile, and returns why it stopped (`report.quiescence`).
     * Pass `hotkeySecret` once votes may be cast, and `delegation` to delegate.
     */
    advance: tracked(async (roundId, input) => {
      const { hotkeySecret, delegation, nowSeconds, signal: cancel, onProgress, maxProofConcurrency, [TRACK]: track } =
        optionsOf('input', input);
      signalOf('input.signal', cancel);
      if (onProgress !== undefined && typeof onProgress !== 'function') throw invalid('input.onProgress must be a function.');
      if (maxProofConcurrency !== undefined && (!Number.isInteger(maxProofConcurrency) || maxProofConcurrency < 1
        || maxProofConcurrency > MAX_PROOF_CONCURRENCY)) {
        throw invalid(`input.maxProofConcurrency must be an integer from 1 to ${MAX_PROOF_CONCURRENCY}.`);
      }
      if (nowSeconds !== undefined && (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0)) {
        throw invalid('input.nowSeconds must be a non-negative integer (Unix seconds).');
      }
      if (delegation != null) {
        optionsOf('input.delegation', delegation);
        text('delegation.accountId', delegation.accountId);
        if (!isU32(delegation.signerToken)) throw invalid('delegation.signerToken must be the token signer() returned.');
        if (delegation.roundName !== undefined) text('delegation.roundName', delegation.roundName);
      }
      // This run's own request channel: another voter's advance() never performs its
      // requests through its own fetch, and the reverse (#109). It only has to be unique in
      // this process, so a counter does; Hermes has no Web Crypto to draw on.
      const channel = `${instance}-${++runCount}`;
      // Passed as bytes, apart from the context, so every copy of it can be cleared (#300).
      if (hotkeySecret != null) hexOf('hotkeySecret', hotkeySecret, 64);
      const secret = hotkeySecret ?? null;
      const anchorTreeState = delegation && hexOf('delegation.treeState', delegation.treeState);
      // Stopped by `cancel` or close(): requests still pending are refused, so the
      // driver ends, and advance() rejects once it has.
      const stop = new AbortController();
      let stopReason;
      const halt = reason => { stopReason ??= reason; stop.abort(); };
      const onCancel = () => halt(failure('ABORTED', 'advance() was aborted.', cancel.reason));
      if (cancel?.aborted) onCancel();
      if (stopReason) throw stopReason;
      cancel?.addEventListener('abort', onCancel);
      // The app's progress callback (#295): the driver's events as it reports them, then the run's end.
      // A callback that throws does not stop the run.
      const notify = event => { try { onProgress?.(event); } catch { /* the app's own failure */ } };
      const drainProgress = async () => {
        if (!onProgress) return;
        let taken;
        try { taken = await verify('voting_progress_next', [channel]); } catch { return; }
        if (taken === undefined) return;
        const { events, dropped } = json(taken);
        if (dropped) notify({ kind: 'events_dropped', count: dropped });
        for (const event of events) notify(event);
      };
      runs.add(halt);
      try {
        const { round } = await roundResponse(roundId, { signal: stop.signal }).catch(error => { throw stopReason ?? error; });
        // A finalized or failed round accepts nothing more on the chain: nothing to drive (#212).
        if (round.status === RoundStatus.FINALIZED || round.status === RoundStatus.CEREMONY_FAILED) {
          if (track) return NO_PASS;
          notify({ kind: 'quiescence', quiescence: { kind: 'round_closed', status: round.status } });
          return { quiescence: { kind: 'round_closed', status: round.status } };
        }
        const context = JSON.stringify({
          channel,
          ...(nowSeconds === undefined ? {} : { nowSeconds }),
          ...(onProgress ? { progress: true } : {}),
          ...(maxProofConcurrency === undefined ? {} : { maxProofConcurrency }),
          // The engine performs the run's requests itself, as many at once as the app allows (#346).
          ...(nativeHttp ? { nativeHttp: true, maxConcurrentRequests } : {}),
          ...(delegation ? { delegation: {
            generation: engine.generation, accountUuid: delegation.accountId, signerToken: delegation.signerToken,
            roundName: delegation.roundName ?? (round.title || roundId), anchorTreeState,
          } } : {}),
        });
        const args = await roundArgs(roundId, context, stop.signal).catch(error => { throw stopReason ?? error; });
        // Starts the driver (or the tracking pass) on a thread of its own and returns: the
        // wallet's other calls never queue behind its proofs (#296).
        await owned(track ? 'voting_track_shares' : 'voting_advance', [...args.slice(0, -1), secret, args.at(-1)])
          .catch(error => { throw stopReason ?? error; });
        let report;
        try {
          report = await serveDriver({ host: verify, fetchImpl, channel, limit: maxConcurrentRequests, stop: stop.signal,
            native: nativeHttp, cancel: () => call('voting_cancel', [channel]),
            wait: engineWaits ? requests => call('voting_wait', [channel, requests ? 1 : 0]) : undefined,
            onTurn: drainProgress });
        } catch (error) { throw stopReason ?? error; } finally {
          // The engine detaches from a stopped driver, which finishes its proof in progress (#366).
          if (stopReason) stopped.add(channel);
          await drainProgress();
        }
        if (stopReason) throw stopReason;
        // Once voting has ended, the driver may still reveal shares, but the app can no longer act (#212).
        const result = APP_ACTIONS.includes(report.quiescence?.kind) && votingEnded(round, nowSeconds)
          ? { ...report, quiescence: { kind: 'round_closed', status: round.status, unmet: report.quiescence } }
          : report;
        if (result.quiescence) notify({ kind: 'quiescence', quiescence: result.quiescence });
        return result;
      } finally {
        cancel?.removeEventListener('abort', onCancel);
        runs.delete(halt);
      }
    }),
    /**
     * One pass over the round's helper shares that only background tracking finishes
     * (`background_share_work_only`): confirms, and resubmits what is overdue before vote end.
     * Resolves with the pass report; run the next pass after `next_delay_seconds`.
     */
    trackShares: tracked(async (roundId, options) => {
      const { signal, nowSeconds } = optionsOf('options', options);
      return api.advance(roundId, { signal, nowSeconds, [TRACK]: true });
    }),
    /**
     * The signing authority for `accountId`, re-derived from the app's mnemonic on
     * the wallet's engine and bound to the account (which checks it covers the
     * account's viewing key). Pass the token as `delegation.signerToken`.
     */
    signer: tracked(async (accountId, mnemonic, passphrase = '') => {
      text('accountId', accountId);
      const secrets = [secretBytes('mnemonic', mnemonic, true), secretBytes('passphrase', passphrase)];
      try {
        const restored = json(await owned('signer_create_account', [engine.generation, 'account_restore_signer',
          JSON.stringify({ accountId }), ...secrets], true));
        signers.add(restored.signerToken);
        await owned('signer_bind', [restored.signerToken, engine.generation, accountId], true).catch(async error => {
          signers.delete(restored.signerToken);
          await releaseToken(restored.signerToken).catch(() => {});
          throw error;
        });
        return restored.signerToken;
      } finally {
        // Bytes made here from strings; the app's own Uint8Arrays are the app's to clear (#300).
        secrets.forEach((bytes, i) => { if (bytes !== [mnemonic, passphrase][i]) bytes.fill(0); });
      }
    }),
    /**
     * Releases a token signer() returned (#426): the engine forgets the account's spending key.
     * Only tokens this instance issued, so it never releases the wallet's own signers.
     */
    releaseSigner: tracked(async signerToken => {
      if (!isU32(signerToken) || !signers.has(signerToken)) {
        throw invalid('signerToken must be a token signer() returned and not yet released.');
      }
      signers.delete(signerToken);
      await releaseToken(signerToken);
    }),
    /**
     * Resolves once every driver a stopped advance() detached from has ended: its proof in
     * progress is saved, before the wallet closes (#426). The wait is the engine's where it
     * offers one, otherwise a timer. `options.signal` stops the wait.
     */
    whenProofsSaved: async options => {
      const signal = signalOf('options.signal', optionsOf('options', options).signal);
      const aborted = signal && new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      for (const channel of stopped) {
        for (;;) {
          checkAborted(signal, 'The wait for proofs');
          let done = true;
          try {
            // undefined while it runs; ABORTED while a detached driver finishes; STALE_HANDLE once it is gone.
            done = await verify('voting_advance_result', [channel]) !== undefined;
          } catch (error) { done = error.code !== 'ABORTED'; }
          if (done) { stopped.delete(channel); break; }
          await Promise.race([
            engineWaits ? call('voting_wait', [channel, 2]).catch(() => sleep(100)) : sleep(100),
            ...(aborted ? [aborted] : []),
          ]);
        }
      }
    },
    /**
     * Stops any running advance(), waits for every call in flight to end, releases the signer()
     * tokens still held, then closes the voting database. Every close() returns the first one's promise.
     */
    close: () => closing ??= (async () => {
      closed = true;
      // Round fetches stop at once: their callers then reject with CLOSED.
      for (const entry of rounds.values()) entry.controller.abort();
      listCache?.controller.abort();
      for (const halt of runs) halt(failure('CLOSED', 'Voting closed during advance().'));
      await Promise.all(inFlight);
      // The spending keys signer() bound stay in the engine until released (#426).
      for (const token of signers) await releaseToken(token).catch(() => {});
      signers.clear();
      try {
        await started(() => transport.start(engine.runtime, 'voting_close', encodeArgs([database])));
      } catch (error) {
        // Closing the wallet (or the engine) closed the voting database with it: closed either way (#300).
        if (error?.code !== 'CLOSED') throw error;
      } finally { release(); }
    })(),
  });
  return api;
}

/**
 * Building a round (#95): the steps that need no chain writes or coordinator keys.
 * `engine`: the voting engine (as for createVoting); `fetch`: performs every request (on React
 * Native, the engine's own HTTP client does unless it is given).
 */
export function createRoundBuilder(options) {
  const { engine, fetch: fetchImpl = globalThis.fetch } = optionsOf('options', options);
  const transport = engine ?? globalThis.__zakuraNative;
  if (typeof transport?.start !== 'function') throw failure('RUNTIME_UNAVAILABLE', 'Round building needs the voting engine.');
  const call = (name, args) => started(() => transport.start(0, name, encodeArgs(args)));
  const networks = { mainnet: 'main', testnet: 'test', regtest: 'test' };
  return Object.freeze({
    /**
     * The four snapshot fields for the snapshot the PIR fleet serves: its height and
     * nullifier root from `GET {pir}/root`, and the block hash and Ironwood note
     * commitment root at that height from `light` (a zcash.js light client).
     */
    async resolveAnchor(args) {
      const { pir, light, network, signal } = optionsOf('args', args);
      signalOf('signal', signal);
      if (typeof pir !== 'string' || !/^https?:\/\//.test(pir)) throw invalid('pir must be an http(s) URL.');
      if (!networks[network]) throw invalid('network must be mainnet, testnet or regtest.');
      if (typeof light?.getTreeState !== 'function') throw invalid('light must be a light client.');
      // The tree state and the PIR snapshot must come from the round's own chain (#455 I13).
      checkNetwork(light, network, 'light client', 'network');
      const url = `${pir.replace(/\/+$/, '')}/root`;
      // A native engine fetches it itself unless a fetch was passed, as createVoting does (#371).
      const native = options?.fetch === undefined
        && await call('identity', []).then(identity => json(identity).votingHttp === true, () => false);
      const root = json(new TextDecoder().decode(native ? await nativeBytes(call, url, signal) : await bytesFrom(fetchImpl, url, signal)),
        'PIR snapshot (/root)');
      if (root.zcash_network !== networks[network]) {
        throw failure('NETWORK_MISMATCH', 'The PIR fleet serves another network.');
      }
      if (root.nullifier_pool !== 'ironwood') throw failure('PROTOCOL_MISMATCH', 'The PIR fleet does not serve Ironwood nullifiers.');
      if (!Number.isSafeInteger(root.height) || !/^[0-9a-f]{64}$/.test(root.circuit_root ?? '')) {
        throw failure('PROTOCOL_MISMATCH', 'Malformed PIR snapshot.');
      }
      // Wallets refuse any other dataset version (pir-types DATASET_VERSION) and an unknown
      // layout at connect, so a round built on them could never be voted in.
      if (root.dataset_version !== 2) throw failure('PROTOCOL_MISMATCH', 'The PIR fleet serves an unsupported dataset version.');
      const layout = root.pir_layout;
      if (!layout || ['pir_depth', 'tier0_layers', 'tier1_layers'].some(k => !Number.isSafeInteger(layout[k]) || layout[k] < 1)
        || ![2048, 4096].includes(layout.poly_len)) throw failure('PROTOCOL_MISMATCH', 'The PIR fleet advertises no valid layout.');
      const state = await light.getTreeState({ height: root.height, ...(signal ? { signal } : {}) });
      const anchor = json(await call('voting_round_anchor', [state.encoded]));
      // The PIR root (pir-types RootInfo) names no block hash, so beyond network and height the
      // snapshot's history cannot be checked here: a light client on a reorged or forked chain of
      // the same network and height yields a blockhash/ncRoot the PIR nullifier set never saw.
      if (anchor.height !== root.height) throw failure('PROTOCOL_MISMATCH', 'Tree state is for another height.');
      return Object.freeze({ snapshotHeight: root.height, snapshotBlockhash: anchor.snapshotBlockhash,
        ncRoot: anchor.ncRoot, nullifierImtRoot: root.circuit_root, pirLayout: root.pir_layout });
    },
    /**
     * The round description `svoted tx vote create-voting-session` consumes, checked
     * against the chain's ballot rules: one-based proposal ids up to 50, two to eight
     * options each with zero-based indexes. `proposals_hash` uses the provisioner
     * encoding of zcash_voting's own provisioning code; the chain does not recompute it.
     */
    async describeRound(args) {
      const { anchor, proposals, voteEndTime } = optionsOf('args', args);
      if (!Number.isSafeInteger(anchor?.snapshotHeight)
        || ['snapshotBlockhash', 'ncRoot', 'nullifierImtRoot'].some(k => typeof anchor[k] !== 'string')) {
        throw invalid('anchor must be a RoundAnchor from resolveAnchor().');
      }
      // Unix seconds, in the future: 1e11 seconds is past the year 5000, so a larger value is Date.now()'s milliseconds (#214).
      if (!Number.isSafeInteger(voteEndTime) || voteEndTime >= 1e11) throw invalid('voteEndTime must be Unix seconds (not milliseconds).');
      if (voteEndTime <= Date.now() / 1000) throw invalid('voteEndTime must be in the future.');
      if (!Array.isArray(proposals) || proposals.length < 1 || proposals.length > 50) {
        throw invalid('proposals must list 1 to 50 proposals.');
      }
      proposals.forEach((proposal, i) => {
        const options = proposal?.options;
        if (proposal?.id !== i + 1 || typeof proposal.title !== 'string' || !proposal.title
          || !Array.isArray(options) || options.length < 2 || options.length > 8
          || options.some((o, j) => o?.index !== j || typeof o.label !== 'string' || !o.label
            || /[:=,|]/.test(o.label))) throw invalid(`Invalid proposal ${i + 1}.`);
      });
      const encoded = proposals.map(p => `${p.id}:${p.options.map(o => `${o.index}=${o.label},`).join('')}|`).join('');
      // Hashed in the engine: Hermes has no Web Crypto.
      return Object.freeze({
        snapshot_height: anchor.snapshotHeight, snapshot_blockhash: anchor.snapshotBlockhash,
        proposals_hash: await call('voting_round_proposals_hash', [encoded]), vote_end_time: voteEndTime,
        nullifier_imt_root: anchor.nullifierImtRoot, nc_root: anchor.ncRoot,
        proposals: proposals.map(p => ({ id: p.id, title: p.title, ...(p.description ? { description: p.description } : {}),
          options: p.options.map(o => ({ index: o.index, label: o.label, ...(o.description ? { description: o.description } : {}) })) })),
      });
    },
    /**
     * The dry-run `svoted` command that proposes the round from `descriptionPath`
     * (the description written as JSON). Creating a round needs coordinator approval;
     * this package never broadcasts it.
     */
    proposeCommand(args) {
      const { descriptionPath, node, chainId, from } = optionsOf('args', args);
      // Each lands as one argument: no quoting, and no leading '-' that svoted would read as a flag.
      for (const [field, value] of Object.entries({ descriptionPath, node, chainId, from })) {
        if (typeof value !== 'string' || !value || value.startsWith('-') || /[\s'"`$\\]/.test(value)) {
          throw invalid(`${field} must be a non-empty string without whitespace, quotes or a leading '-'.`);
        }
      }
      return ['svoted', 'tx', 'vote', 'create-voting-session', descriptionPath, '--node', node,
        '--chain-id', chainId, '--from', from, '--output', 'json', '--dry-run'];
    },
    /**
     * A dynamic-config round entry attesting `roundId` and `eaPk` under the PIR
     * `layout`, signed by `secret` (an ed25519 key named `keyId` in the static
     * config's trusted_keys). zcash_voting builds the signed bytes.
     */
    async attestRound(args) {
      const { roundId, eaPk, layout, keyId, secret } = optionsOf('args', args);
      if (typeof roundId !== 'string' || !ROUND_ID.test(roundId)) throw invalid('roundId must be 64 lowercase hex characters.');
      // eaPk as rounds() lists it (base64) or as bytes (#214).
      const eaPkBytes = typeof eaPk === 'string' ? base64Bytes('eaPk', eaPk) : eaPk;
      hexOf('eaPk', eaPkBytes, 32);
      hexOf('secret', secret, 32);
      if (typeof keyId !== 'string' || !keyId || keyId.length > 128) throw invalid('keyId must be a string of 1 to 128 characters.');
      if (typeof layout !== 'object' || layout === null
        || ['pir_depth', 'tier0_layers', 'tier1_layers', 'poly_len'].some(k => !isU32(layout[k]))) {
        throw invalid('layout must be the PIR layout (anchor.pirLayout).');
      }
      const attested = json(await call('voting_round_attest', [roundId, eaPkBytes, JSON.stringify({
        pirDepth: layout.pir_depth, tier0Layers: layout.tier0_layers, tier1Layers: layout.tier1_layers, polyLen: layout.poly_len,
      }), keyId, secret]));
      return Object.freeze({ entry: attested.entry, publicKey: attested.publicKey });
    },
  });
}
