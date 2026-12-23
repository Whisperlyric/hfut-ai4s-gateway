import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export interface UpstreamRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer | null;
  maxBodyBytes?: number;
  timeoutMs?: number;
}

export interface UpstreamResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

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

export function requestBuffered(options: UpstreamRequest): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch (error) {
      reject(error);
      return;
    }
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const body = options.body ?? null;
    const headers: Record<string, string> = { ...options.headers };
    if (body && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(body.length);
    }
    const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
    const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024 * 1024;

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
          total += chunk.length;
          if (total > maxBodyBytes) {
            res.destroy(new Error(`Upstream response exceeds ${maxBodyBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => reject(error));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const decoded = decodeBody(raw, responseHeaders['content-encoding']);
          // The body is passed on decoded. Callers that proxy headers must remove
          // content-encoding if it differs; chat requests parse JSON and do not
          // forward these headers.
          resolve({ status, headers: responseHeaders, body: decoded });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Upstream request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on('error', (error) => reject(error));
    if (body) req.write(body);
    req.end();
  });
}
