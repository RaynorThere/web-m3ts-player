/** Random-access byte sources (local dev server or Google Drive), read with HTTP Range requests. */

export interface ByteSource {
  readonly name: string;
  size(): Promise<number>;
  /** Reads bytes [start, end). May return fewer bytes only at end of file. */
  read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface HttpSourceOptions {
  /** Extra headers per request (e.g. a fresh OAuth bearer token). */
  headers?: () => Promise<Record<string, string>>;
  /** Called on 401/403; return true if credentials were refreshed and the request should be retried. */
  onAuthError?: () => Promise<boolean>;
  retries?: number;
  /** Total size if already known (cross-origin servers may hide Content-Range). */
  size?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpSource implements ByteSource {
  private totalSize?: number;

  constructor(public readonly url: string, public readonly name: string, private opts: HttpSourceOptions = {}) {
    this.totalSize = opts.size;
  }

  async size(): Promise<number> {
    if (this.totalSize === undefined) await this.read(0, 1);
    if (this.totalSize === undefined) throw new Error(`Nieznany rozmiar pliku ${this.name}`);
    return this.totalSize;
  }

  async read(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    const retries = this.opts.retries ?? 4;
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const headers: Record<string, string> = { ...(await this.opts.headers?.()), Range: `bytes=${start}-${end - 1}` };
        const res = await fetch(this.url, { headers, signal });
        if ((res.status === 401 || res.status === 403) && !authRetried && this.opts.onAuthError) {
          authRetried = true;
          if (await this.opts.onAuthError()) continue;
        }
        if (res.status !== 206 && res.status !== 200) throw new HttpError(res.status, `HTTP ${res.status} for ${this.name}`);
        // Content-Range is only readable when the server exposes it to CORS; Content-Length of a 206
        // is the slice length, so it is a total only for a full 200 response.
        const range = res.headers.get('content-range');
        const total = range ? Number(range.split('/')[1]) : res.status === 200 ? Number(res.headers.get('content-length')) : NaN;
        if (Number.isFinite(total) && total > 0) this.totalSize = total;
        const buf = new Uint8Array(await res.arrayBuffer());
        // A 200 means the server ignored Range: slice what was asked for.
        return res.status === 200 ? buf.subarray(start, end) : buf;
      } catch (e) {
        if (signal?.aborted) throw e;
        const status = e instanceof HttpError ? e.status : 0;
        const retryable = status === 0 || status === 429 || status >= 500;
        if (!retryable || attempt >= retries) throw e;
        await sleep(500 * 2 ** attempt);
      }
    }
  }
}
