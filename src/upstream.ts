import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { RequestAbortedError } from './errors.ts';
import { createResolver, type ResolvedAddress } from './resolve.ts';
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
/** AliDNS's JSON endpoint, reached by IP: a lookup of its own name would be hijacked like any other. */
const DEFAULT_DOH_URL = 'https://223.5.5.5/resolve';

/**
 * Asks a DNS-over-HTTPS resolver for the addresses of a name. An empty result means the
 * resolver answered but knows of no such record; a rejection means it could not be asked.
 */
export async function askDoh(baseUrl: string, hostname: string): Promise<ResolvedAddress[]> {
  const query = async (type: 'A' | 'AAAA'): Promise<ResolvedAddress[]> => {
    const url = new URL(baseUrl);
    url.searchParams.set('name', hostname);
    url.searchParams.set('type', type);
    const response = await requestBuffered({
      url: url.toString(),
      method: 'GET',
      headers: { Accept: 'application/dns-json' },
      timeoutMs: 5000,
      connectTimeoutMs: 5000,
      maxBodyBytes: 64 * 1024,
    });
    const answer = parse(response.body.toString('utf8')) as { Status?: number; Answer?: { type?: number; data?: string }[] };
    if (response.status !== 200 || answer?.Status !== 0 || !Array.isArray(answer.Answer)) return [];
    return answer.Answer.filter((entry) => entry.type === (type === 'A' ? 1 : 28) && typeof entry.data === 'string').map(
      (entry) => ({ address: entry.data as string, family: type === 'A' ? 4 : 6 }) as ResolvedAddress,
    );
  };
  const [ipv4, ipv6] = await Promise.all([query('A'), query('AAAA')]);
  return [...ipv4, ...ipv6];
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Set to an empty string to turn the fallback off; see createResolver for when it is used.
const DOH_URL = process.env.HFUT_AI_DOH_URL ?? DEFAULT_DOH_URL;
const lookup = createResolver(DOH_URL ? { doh: (hostname) => askDoh(DOH_URL, hostname) } : {});
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4, lookup });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4, lookup });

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
