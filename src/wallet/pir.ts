// Private retrieval (#88): drives a PIR task in the wallet engine. The engine runs the
// PIR client's own code and hands out each HTTP request; this performs them with the
// app's fetch (all at once) and answers by id until the task finishes.
import { failure, isZcashError } from '../errors.js';
import type { FetchLike, FetchLikeResponse, ReceiverRecovery } from '../types.js';
import { selectFetch, bodyReader } from '../clients/body.js';
import { anySignal, releaseSignal, OwnAbortController } from '../abort.js';
import { hex } from '../hash.js';
import type { EnhanceAccept, PirAnswer, PirRequest, PirStep, ReceiverBegin, ReceiverOutcome } from './commands.js';

export interface PirSession {
  readonly pir: {
    step(args: { task: number; answers: readonly PirAnswer[]; nowMs: number; signal?: AbortSignal }): Promise<PirStep>;
    cancel(args: { task: number }): Promise<unknown>;
  };
}

const MAX_REQUESTS = 64;
const protocol = () => failure('PROTOCOL_MISMATCH', 'observation', 'configure', 'Invalid private retrieval request.');

function unhex(text: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[0-9a-f]{2})*$/.test(text)) throw protocol();
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** One request, bounded to `maxBytes` while the body streams in. */
async function perform(
  fetchImpl: FetchLike, request: PirRequest, caller: AbortSignal | undefined, step: AbortSignal, timeoutMs: number,
): Promise<PirAnswer> {
  // The caller's abort, a sibling's failure, or this request's own deadline ends it. The
  // deadline is an ordinary timer: AbortSignal.timeout's does not keep Node's event loop
  // alive, so a lone stalled request would end the process instead of timing out.
  const deadline = new OwnAbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = anySignal([step, deadline.signal, ...(caller ? [caller] : [])]);
  try {
    return await performWithin(fetchImpl, request, caller, signal);
  } finally {
    clearTimeout(timer);
    releaseSignal(signal);
  }
}

async function performWithin(
  fetchImpl: FetchLike, request: PirRequest, caller: AbortSignal | undefined, signal: AbortSignal,
): Promise<PirAnswer> {
  if ((request.method !== 'GET' && request.method !== 'POST') || !/^https:\/\//.test(request.url)
    || !Number.isSafeInteger(request.maxBytes) || request.maxBytes < 0) throw protocol();
  let response: FetchLikeResponse;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      ...(request.method === 'POST'
        ? { body: unhex(request.body), headers: { 'content-type': 'application/octet-stream' } }
        : {}),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (error) {
    if (caller?.aborted) throw failure('ABORTED', 'observation', 'none', 'Private retrieval aborted.');
    void error;
    return { id: request.id, unavailable: true };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { id: request.id, status: response.status };
  }
  const reader = bodyReader(response, false, request.maxBytes);
  if (!reader) return { id: request.id, body: '' };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > request.maxBytes) {
        throw failure('RESOURCE_LIMIT', 'observation', 'configure', 'Private retrieval response exceeds its limit.');
      }
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel();
    if (isZcashError(error)) throw error;
    return { id: request.id, unavailable: true };
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return { id: request.id, body: hex(body) };
}

export interface PirRunOptions {
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** Bound on each request, headers through body (default 60 s). */
  readonly timeoutMs?: number;
}

/** Runs a started task to completion and returns its result. */
export async function runPirTask(session: PirSession, first: PirStep, options: PirRunOptions = {}): Promise<unknown> {
  const fetchImpl = selectFetch(options.fetch);
  const timeoutMs = options.timeoutMs ?? 60_000;
  let step = first;
  try {
    for (;;) {
      if (step.done !== undefined) return step.done;
      const requests = step.requests ?? [];
      if (!requests.length || requests.length > MAX_REQUESTS) throw protocol();
      // The first failure stops the step's other downloads.
      const siblings = new OwnAbortController();
      const answers = await Promise.all(requests.map(request =>
        perform(fetchImpl, request, options.signal, siblings.signal, timeoutMs).catch((error: unknown) => {
          siblings.abort();
          throw error;
        })));
      step = await session.pir.step({
        task: step.task, answers, nowMs: Date.now(), ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  } catch (error) {
    // The engine drops a finished or failed task itself; cancel covers aborts and host errors.
    await session.pir.cancel({ task: step.task }).catch(() => {});
    throw error;
  }
}

export interface ReceiverSession extends PirSession {
  readonly pir: PirSession['pir'] & {
    receiverEnable(args: { accountId: string; signal?: AbortSignal }): Promise<unknown>;
    receiverCapture(args: { accountId: string; origin: string; nowMs: number; signal?: AbortSignal }): Promise<PirStep>;
    receiverBegin(args: { accountId: string; origin: string; nowMs: number; signal?: AbortSignal }):
    Promise<ReceiverBegin>;
    receiverLookup(args: { accountId: string; index: number; nowMs: number; signal?: AbortSignal }): Promise<PirStep>;
    receiverRecord(args: { accountId: string; index: number; nowMs: number; signal?: AbortSignal }):
    Promise<{ outcome: ReceiverOutcome }>;
    receiverEnd(args: { accountId: string }): Promise<unknown>;
  };
}

/**
 * One Receiver PIR round for an account: capture the server's inventory, accept it for
 * the account's queued work, and look up every due receiver step by step. Lookups run in
 * turn: they share the round's inventory client. A changed publication recaptures once.
 */
export async function runReceiverRound(
  session: ReceiverSession, args: { accountId: string; origin: string },
  options: PirRunOptions = {},
): Promise<ReceiverRecovery> {
  const signal = options.signal ? { signal: options.signal } : {};
  const { accountId, origin } = args;
  let recorded = 0,
    deferred = 0,
    upgradeRequired = false;
  let status: ReceiverBegin | undefined;
  await session.pir.receiverEnable({ accountId, ...signal });
  try {
    // A round handles at most four lookups per capture; keep going while work stays due.
    for (let capture = 0, recaptures = 0; capture < 16; capture++) {
      // Starts take no abort signal: an abort there would orphan the engine's task.
      const captured = await session.pir.receiverCapture({ accountId, origin, nowMs: Date.now() });
      await runPirTask(session, captured, options);
      status = await session.pir.receiverBegin({ accountId, origin, nowMs: Date.now(), ...signal });
      if (status.upgradeRequired) {
        upgradeRequired = true;
        break;
      }
      let recapture = false,
        progressed = false;
      for (let index = 0; index < status.lookups; index++) {
        const started = await session.pir.receiverLookup({ accountId, index, nowMs: Date.now() });
        await runPirTask(session, started, options);
        const { outcome } = await session.pir.receiverRecord({ accountId, index, nowMs: Date.now(), ...signal });
        if (outcome === 'recorded') {
          recorded++;
          progressed = true;
        } else if (outcome === 'deferred') deferred++;
        else if (outcome === 'upgradeRequired') upgradeRequired = true;
        else if (outcome === 'recapture') recapture = true;
      }
      if (upgradeRequired) break;
      if (recapture && recaptures++ < 1) continue;
      if (!progressed || status.lookups < 4) break;
    }
  } finally {
    await session.pir.receiverEnd({ accountId }).catch(() => {});
  }
  return Object.freeze({ recorded,
    deferred,
    upgradeRequired,
    awaitingAdmission: status?.awaitingAdmission ?? 0,
    waitsForRetry: status?.waitsForRetry ?? false,
    waitsForPublication: status?.waitsForPublication ?? false });
}

export interface EnhanceSession extends PirSession {
  readonly pir: PirSession['pir'] & {
    enhanceManifest(args: { origin: string; nowMs: number; signal?: AbortSignal }): Promise<PirStep>;
    enhanceAccept(args?: { signal?: AbortSignal }): Promise<EnhanceAccept>;
    enhanceQuery(args: { nowMs: number; signal?: AbortSignal }): Promise<PirStep>;
    enhanceApply(args?: { signal?: AbortSignal }): Promise<{ applied: number; error?: string }>;
    enhanceEnd(args?: { signal?: AbortSignal }): Promise<unknown>;
  };
}

/**
 * One Enhance PIR pass: fetch the manifest, accept it against the wallet's scanned chain,
 * query every protected position under the client's cover policy, and apply the records.
 * A manifest the wallet cannot yet check (not scanned that far) skips the pass.
 */
export async function runEnhancePass(
  session: EnhanceSession, origin: string, options: PirRunOptions = {},
): Promise<{ applied: number; state: EnhanceAccept['state'] }> {
  const signal = options.signal ? { signal: options.signal } : {};
  try {
    await runPirTask(session, await session.pir.enhanceManifest({ origin, nowMs: Date.now() }), options);
    const accepted = await session.pir.enhanceAccept(signal);
    if (accepted.state !== 'accepted' || !accepted.queries) return { applied: 0, state: accepted.state };
    await runPirTask(session, await session.pir.enhanceQuery({ nowMs: Date.now() }), options);
    const result = await session.pir.enhanceApply(signal);
    if (result.error) {
      // An outage or a newly published snapshot (PIR_REVISION) is worth retrying.
      const transient = result.error === 'TRANSPORT_ERROR' || result.error === 'PIR_REVISION';
      throw failure(transient ? 'TRANSPORT_ERROR' : 'PROTOCOL_MISMATCH', 'sync', 'sync',
        'Private enhancement failed.', transient);
    }
    return { applied: result.applied, state: 'accepted' };
  } finally {
    await session.pir.enhanceEnd().catch(() => {});
  }
}
