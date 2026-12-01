// Private retrieval (#88): drives a PIR task in the wallet engine. The engine runs the
// PIR client's own code and hands out each HTTP request; this performs them with the
// app's fetch (all at once) and answers by id until the task finishes.
import { failure, isZcashError } from '../errors.js';
import { selectFetch, bodyReader } from '../clients/body.js';
import { hex } from '../hash.js';
import type { PirAnswer, PirRequest, PirStep } from './commands.js';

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
  fetchImpl: typeof fetch, request: PirRequest, signal: AbortSignal | undefined,
): Promise<PirAnswer> {
  if ((request.method !== 'GET' && request.method !== 'POST') || !/^https:\/\//.test(request.url)
    || !Number.isSafeInteger(request.maxBytes) || request.maxBytes < 0) throw protocol();
  let response: Response;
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
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw failure('ABORTED', 'observation', 'none', 'Private retrieval aborted.');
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

/** Runs a started task to completion and returns its result. */
export async function runPirTask(
  session: PirSession, first: PirStep, options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<unknown> {
  const fetchImpl = selectFetch(options.fetch);
  let step = first;
  try {
    for (;;) {
      if (step.done !== undefined) return step.done;
      const requests = step.requests ?? [];
      if (!requests.length || requests.length > MAX_REQUESTS) throw protocol();
      const answers = await Promise.all(requests.map(request => perform(fetchImpl, request, options.signal)));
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
