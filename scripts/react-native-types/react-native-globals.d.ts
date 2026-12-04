// Stand-in for the fetch-related globals React Native declares (react-native 0.79.2,
// src/types/globals.d.ts, MIT, Meta Platforms, Inc. and affiliates), so the type checks
// see what `types: ["react-native"]` gives an app, without installing react-native.
// Copied member for member for the declarations the SDK's fetch option touches, and the
// timers the guide's React Native examples use.
export {};
declare global {
  function clearTimeout(handle: number): void;
  function setTimeout(handler: () => void, timeout: number): number;
  function setTimeout<Args extends any[]>(
    handler: (...args: Args) => void,
    timeout?: number,
    ...args: Args
  ): number;

  interface Blob { readonly size: number; readonly type: string }
  interface FormData { append(key: string, value: any): void }

  interface Body {
    readonly bodyUsed: boolean;
    arrayBuffer(): Promise<ArrayBuffer>;
    blob(): Promise<Blob>;
    json(): Promise<any>;
    text(): Promise<string>;
    formData(): Promise<FormData>;
  }

  interface Headers {
    append(name: string, value: string): void;
    delete(name: string): void;
    forEach(callbackfn: (value: string, key: string, parent: Headers) => void, thisArg?: any): void;
    get(name: string): string | null;
    has(name: string): boolean;
    set(name: string, value: string): void;
    entries(): IterableIterator<[string, string]>;
    keys(): IterableIterator<string>;
    values(): IterableIterator<string>;
    [Symbol.iterator](): IterableIterator<[string, string]>;
  }
  var Headers: { prototype: Headers; new (init?: HeadersInit_): Headers };

  interface _SourceUri { uri: string; [key: string]: any }
  type BodyInit_ = _SourceUri | Blob | Int8Array | Int16Array | Int32Array | Uint8Array | Uint16Array
    | Uint32Array | Uint8ClampedArray | Float32Array | Float64Array | DataView | ArrayBuffer | FormData
    | string | null;

  interface RequestInit {
    body?: BodyInit_ | null | undefined;
    credentials?: RequestCredentials_ | undefined;
    headers?: HeadersInit_ | undefined;
    integrity?: string | undefined;
    keepalive?: boolean | undefined;
    method?: string | undefined;
    mode?: RequestMode_ | undefined;
    referrer?: string | undefined;
    window?: null | undefined;
    signal?: AbortSignal | undefined;
  }

  interface Request extends Object, Body {
    readonly credentials: RequestCredentials_;
    readonly headers: Headers;
    readonly method: string;
    readonly mode: RequestMode_;
    readonly referrer: string;
    readonly url: string;
    readonly signal: AbortSignal;
    clone(): Request;
  }
  var Request: { prototype: Request; new (input: Request | string, init?: RequestInit): Request };
  type RequestInfo = Request | string;

  interface ResponseInit {
    headers?: HeadersInit_ | undefined;
    status?: number | undefined;
    statusText?: string | undefined;
  }
  interface Response extends Object, Body {
    readonly headers: Headers;
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    readonly type: ResponseType_;
    readonly url: string;
    readonly redirected: boolean;
    clone(): Response;
  }
  var Response: {
    prototype: Response;
    new (body?: BodyInit_ | null, init?: ResponseInit): Response;
    error(): Response;
    json(data: any, init?: ResponseInit): Response;
  };

  type HeadersInit_ = [string, string][] | Record<string, string> | Headers;
  type RequestCredentials_ = 'omit' | 'same-origin' | 'include';
  type RequestMode_ = 'navigate' | 'same-origin' | 'no-cors' | 'cors';
  type ResponseType_ = 'basic' | 'cors' | 'default' | 'error' | 'opaque' | 'opaqueredirect';

  function fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;

  class AbortSignal {
    constructor();
    readonly aborted: boolean;
    onabort: (event: any) => void;
    addEventListener: (type: 'abort', listener: (this: AbortSignal, event: any) => any,
      options?: boolean | { capture?: boolean | undefined; once?: boolean | undefined; passive?: boolean | undefined }) => void;
    removeEventListener: (type: 'abort', listener: (this: AbortSignal, event: any) => any,
      options?: boolean | { capture?: boolean | undefined }) => void;
  }
  class AbortController {
    constructor();
    readonly signal: AbortSignal;
    abort(): void;
  }
}
