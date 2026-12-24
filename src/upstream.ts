import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { RequestAbortedError } from './errors.ts';
import { isAbortError } from './util.ts';

export interface UpstreamRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer | null;
  maxBodyBytes?: number;
  /** Inactivity timeout once connected. A non-streamed generation sends nothing until it is done. */
  timeoutMs?: number;
  /** Timeout for the TCP and TLS handshake, so a blackholed route fails fast. */
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpstreamResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });

function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  if (!encoding) return body;
  const value = encoding.toLowerCase().trim();
  try {
    if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(body);
    if (value === 'deflate') return zlib.inflateSync(body);
    if (value === 'br') return zlib.brotliDecompressSync(body);
  } catch {
    return body;
  }
  return body;
}

/**
 * Performs one buffered request. Two timers guard it: a connect timer that runs
 * until the socket is connected, then an inactivity timer that every received
 * chunk restarts. Aborting `signal` destroys the request right away.
 */
export function requestBuffered(options: UpstreamRequest): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch (error) {
      reject(error);
      return;
    }
    const signal = options.signal;
    if (signal?.aborted) {
      reject(new RequestAbortedError());
      return;
    }

    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const body = options.body ?? null;
    const headers: Record<string, string> = { ...options.headers };
    if (body && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(body.length);
    }
    const idleMs = options.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const connectMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const idleMessage = `Upstream request timed out after ${Math.round(idleMs / 1000)}s`;
    const connectMessage = `Upstream connect timed out after ${Math.round(connectMs / 1000)}s`;

    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let connected = false;
    const settle = (run: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      run();
    };
    const normalize = (error: unknown): Error => {
      if (isAbortError(error) || signal?.aborted) {
        return error instanceof RequestAbortedError ? error : new RequestAbortedError();
      }
      return error instanceof Error ? error : new Error(String(error));
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers,
        agent: isHttps ? httpsAgent : httpAgent,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) responseHeaders[key] = value.join(', ');
          else if (value !== undefined) responseHeaders[key] = value;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          arm(idleMs, idleMessage);
          total += chunk.length;
          if (total > maxBodyBytes) {
            res.destroy(new Error(`Upstream response exceeds ${maxBodyBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => settle(() => reject(normalize(error))));
        res.on('close', () => {
          if (!res.complete) {
            settle(() => reject(normalize(new Error('Upstream connection closed before the response completed'))));
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const decoded = decodeBody(raw, responseHeaders['content-encoding']);
          // The body is passed on decoded. Callers that proxy headers must remove
          // content-encoding if it differs; chat requests parse JSON and do not
          // forward these headers.
          settle(() => resolve({ status, headers: responseHeaders, body: decoded }));
        });
      },
    );

    function arm(ms: number, message: string) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => req.destroy(new Error(message)), ms);
    }
    function onAbort() {
      req.destroy(new RequestAbortedError('Upstream request aborted'));
    }

    req.on('socket', (socket) => {
      // Node may hand over a pooled socket that is reset right away and then
      // assign a fresh one, so the connect phase restarts with every socket.
      connected = false;
      if (!socket.connecting) {
        connected = true;
        arm(idleMs, idleMessage);
        return;
      }
      arm(connectMs, connectMessage);
      socket.once(isHttps ? 'secureConnect' : 'connect', () => {
        if (connected) return;
        connected = true;
        arm(idleMs, idleMessage);
      });
    });
    req.on('error', (error) => settle(() => reject(normalize(error))));

    // Safety net in case no socket is ever assigned; normally the socket handler re-arms this.
    arm(connectMs, connectMessage);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (body) req.write(body);
    req.end();
  });
}
