// Stand-in for the declarations of `expo/fetch` (expo 53.0.x, build/winter/fetch, MIT,
// 650 Industries), so the type checks see its signature without installing expo. The
// global names are Expo's own: without the DOM lib (React Native's tsconfig) BodyInit,
// HeadersInit, RequestCredentials, RequestMode and ReadableStream do not exist, exactly
// as in an app; skipLibCheck, which both platform configs set, lets that pass.
declare module 'expo/fetch' {
  /** A fetch RequestInit compatible structure. */
  export interface FetchRequestInit {
    body?: BodyInit;
    credentials?: RequestCredentials;
    headers?: HeadersInit;
    method?: string;
    signal?: AbortSignal;
    integrity?: string;
    keepalive?: boolean;
    mode?: RequestMode;
    referrer?: string;
    window?: any;
  }
  type NativeHeadersType = [string, string][];
  class NativeResponse {
    readonly bodyUsed: boolean;
    readonly _rawHeaders: NativeHeadersType;
    readonly status: number;
    readonly statusText: string;
    readonly url: string;
    readonly redirected: boolean;
    startStreaming(): Promise<Uint8Array | null>;
    cancelStreaming(reason: string): void;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
  }
  /** A response implementation for the `fetch.Response` API. */
  export class FetchResponse extends NativeResponse implements Response {
    private readonly abortCleanupFunction;
    private streamingState;
    private bodyStream;
    constructor(abortCleanupFunction: () => void);
    get body(): ReadableStream<Uint8Array> | null;
    get headers(): Headers;
    get ok(): boolean;
    readonly type = 'default';
    blob(): Promise<Blob>;
    formData(): Promise<any>;
    json(): Promise<any>;
    bytes(): Promise<Uint8Array>;
    toString(): string;
    toJSON(): object;
    clone(): Response;
    private finalize;
  }
  export function fetch(url: string, init?: FetchRequestInit): Promise<FetchResponse>;
}
