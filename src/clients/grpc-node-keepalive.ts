// HTTP/2 keepalive timing of the Node gRPC transport (#401), the counterpart of the native
// transport's (#375, bindings/crates/native/src/grpc.rs). Internal: not a package export.

/** Keepalive timing; tests shorten it with {@link setGrpcNodeKeepalive}. */
export interface GrpcNodeKeepalive {
  /** grpc-js PINGs a connection this long after its last PING (or first call) while a call is open. */
  readonly intervalMs: number;
  /** The connection closes, failing its calls with UNAVAILABLE, if a PING is unanswered this long. */
  readonly timeoutMs: number;
  /**
   * The interval for connections that may stay silent (the mempool stream's) and for an
   * origin that closed a connection for too many PINGs: past grpc-go's default
   * enforcement, which allows one PING per 5 minutes while the server sends nothing.
   */
  readonly calmMs: number;
}

let settings: GrpcNodeKeepalive = Object.freeze({ intervalMs: 15_000, timeoutMs: 10_000, calmMs: 5 * 60_000 + 10_000 });
/** Origins (`host:port`) that closed a connection with GOAWAY ENHANCE_YOUR_CALM. */
const calm = new Set<string>();

export function grpcNodeKeepalive(): GrpcNodeKeepalive {
  return settings;
}

/** Replaces the timing of channels opened from now on, and forgets calm origins (tests). */
export function setGrpcNodeKeepalive(next: GrpcNodeKeepalive): void {
  settings = Object.freeze({ ...next });
  calm.clear();
}

export function isCalmOrigin(origin: string): boolean {
  return calm.has(origin);
}

/** The origin closed a connection for too many PINGs: PING it at the calm interval from now on. */
export function markCalmOrigin(origin: string): void {
  calm.add(origin);
}
