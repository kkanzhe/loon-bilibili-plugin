export interface LoonRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

export interface LoonResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

export interface LoonHttpResponse {
  status?: number | string;
  statusCode?: number | string;
  headers?: Record<string, string>;
}

export interface LoonHttpClientOptions {
  url: string;
  headers?: Record<string, string>;
  timeout?: number;
  body?: string | Uint8Array;
  'auto-redirect'?: boolean;
}

export interface LoonHttpClient {
  get(
    options: LoonHttpClientOptions | string,
    callback: (error: unknown, response: LoonHttpResponse | undefined, data: string | undefined) => void
  ): void;
  post?(
    options: LoonHttpClientOptions,
    callback: (error: unknown, response: LoonHttpResponse | undefined, data: string | undefined) => void
  ): void;
}

export interface LoonPersistentStore {
  read(key: string): string | null | undefined;
  write(value: string | null | undefined, key?: string): boolean;
}

export interface LoonNotification {
  post(
    title: string,
    subtitle: string,
    content: string,
    attach?: string | Record<string, string>,
    delay?: number
  ): void;
}

declare global {
  // eslint-disable-next-line no-var
  var $request: LoonRequest | undefined;
  // eslint-disable-next-line no-var
  var $response: LoonResponse | undefined;
  // eslint-disable-next-line no-var
  var $argument: unknown;
  // eslint-disable-next-line no-var
  var $done: ((value?: Record<string, unknown>) => void) | undefined;
  // eslint-disable-next-line no-var
  var $httpClient: LoonHttpClient | undefined;
  // eslint-disable-next-line no-var
  var $persistentStore: LoonPersistentStore | undefined;
  // eslint-disable-next-line no-var
  var $notification: LoonNotification | undefined;
  // eslint-disable-next-line no-var
  var $loon: string | undefined;
  // eslint-disable-next-line no-var
  var console: {
    log(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
}

export {};
