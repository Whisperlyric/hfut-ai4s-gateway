import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GatewayConfig, Mode } from './config.ts';
import { CookieStore } from './cookie-store.ts';
import { ModeManager } from './mode-manager.ts';
import { AsyncSemaphore } from './queue.ts';
import { BrowserLogin } from './browser-login.ts';
import { buildSseEvents, errorEvent } from './sse.ts';

export interface LoginDriver {
  login(): Promise<void>;
  isPending(): boolean;
  getLastError(): string | null;
}
import { requestBuffered, type UpstreamResponse } from './upstream.ts';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

class GatewayHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = 'gateway_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'accept-encoding' ||
      lower === 'cookie' ||
      lower === 'origin' ||
      lower === 'referer' ||
      lower === 'x-admin-token'
    ) {
      continue;
    }
    result[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return result;
}

function isAuthFailure(response: UpstreamResponse): boolean {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.location || '';
    if (location.includes('/login')) return true;
  }
  if (response.status === 200) {
    const contentType = (response.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('text/html')) {
      const head = response.body.toString('utf8', 0, Math.min(response.body.length, 4096));
      if (head.includes('WEBVPN') || head.includes('cas-login') || head.includes('<title>登录')) {
        return true;
      }
    }
  }
  return false;
}

function parseRetryAfter(value: string | undefined, attempt: number, baseMs: number, maxMs: number): number {
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.max(200, Math.min(maxMs, Math.floor(seconds * 1000)));
    }
    const date = Date.parse(value);
    if (!Number.isNaN(date)) {
      return Math.max(200, Math.min(maxMs, date - Date.now()));
    }
  }
  const exponent = Math.max(0, attempt - 1);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export class HfutGateway {
  readonly config: GatewayConfig;
  readonly cookieStore: CookieStore;
  readonly modeManager: ModeManager;
  readonly login: LoginDriver;
  readonly semaphore: AsyncSemaphore;
  private server: http.Server | null = null;
  private lastError: string | null = null;

  constructor(config: GatewayConfig, deps: { login?: LoginDriver } = {}) {
    this.config = config;
    this.cookieStore = new CookieStore(config.cookieFile);
    this.modeManager = new ModeManager(config);
    this.login =
      deps.login ??
      new BrowserLogin(config, this.cookieStore, (message) => this.log(message));
    this.semaphore = new AsyncSemaphore(config.maxConcurrency);
  }

  log(message: string): void {
    if (this.config.verbose) {
      const time = new Date().toISOString();
      console.log(`[${time}] ${message}`);
    }
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) throw new Error('Gateway is already running');
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => this.handleFatal(request, response, error));
    });
    await new Promise<void>((resolve, reject) => {
      const server = this.server as http.Server;
      server.once('error', reject);
      server.listen(this.config.port, this.config.host, () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.log(`Gateway listening on http://${this.config.host}:${address.port}`);
    this.log(`Mode: ${this.modeManager.getMode()}`);
    this.log(`Data directory: ${this.config.dataDir}`);
    this.log(`Admin token file: ${this.config.adminTokenFile}`);
    return { host: this.config.host, port: address.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private handleFatal(request: IncomingMessage, response: ServerResponse, error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.log(`Fatal request error: ${this.lastError}`);
    if (response.headersSent) {
      try {
        response.end();
      } catch {
        // ignore
      }
      return;
    }
    this.sendJson(response, 500, {
      error: { message: this.lastError, type: 'gateway_error', code: 500 },
    });
  }

  private requireLoopbackHost(request: IncomingMessage): void {
    const hostHeader = request.headers.host;
    if (!hostHeader) throw new GatewayHttpError(400, 'Missing Host header', 'bad_host');
    let hostname: string;
    try {
      hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    } catch {
      throw new GatewayHttpError(400, 'Invalid Host header', 'bad_host');
    }
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)) {
      throw new GatewayHttpError(403, 'Gateway only accepts loopback requests', 'forbidden_host');
    }
  }

  private isAdminAuthorized(request: IncomingMessage): boolean {
    const supplied = request.headers['x-admin-token'];
    if (typeof supplied !== 'string') return false;
    const expectedBuffer = Buffer.from(this.config.adminToken);
    const suppliedBuffer = Buffer.from(supplied);
    if (expectedBuffer.length !== suppliedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const method = (request.method || 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1');
    } catch {
      this.sendJson(response, 400, { error: { message: 'Invalid URL', type: 'bad_request' } });
      return;
    }
    const path = url.pathname;

    try {
      this.requireLoopbackHost(request);

      if (path === '/health') {
        const mode = await this.modeManager.status();
        this.sendJson(response, 200, {
          ok: true,
          mode,
          cookie: this.cookieStore.status(),
          queue: this.semaphore.stats(),
          loginPending: this.login.isPending(),
          lastError: this.lastError || this.login.getLastError(),
        });
        return;
      }

      if (path.startsWith('/admin/')) {
        if (!this.isAdminAuthorized(request)) {
          this.sendJson(response, 401, {
            error: { message: 'Missing or invalid x-admin-token', type: 'unauthorized' },
          });
          return;
        }
        await this.handleAdmin(request, response, method, path);
        return;
      }

      if (path === '/v1' || path.startsWith('/v1/')) {
        await this.handleV1(request, response, method, url);
        return;
      }

      this.sendJson(response, 404, { error: { message: 'Not found', type: 'not_found' } });
    } catch (error) {
      this.sendError(response, error, startedAt, method, `${path}${url.search}`);
    }
  }

  private sendError(
    response: ServerResponse,
    error: unknown,
    startedAt: number,
    method: string,
    path: string,
  ): void {
    if (response.headersSent) return;
    if (error instanceof GatewayHttpError) {
      this.log(`${method} ${path} -> ${error.status} (${Date.now() - startedAt}ms) ${error.message}`);
      this.sendJson(response, error.status, {
        error: { message: error.message, type: error.code, code: error.status },
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.lastError = message;
    this.log(`${method} ${path} -> 500 (${Date.now() - startedAt}ms) ${message}`);
    this.sendJson(response, 500, {
      error: { message, type: 'gateway_error', code: 500 },
    });
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (response.headersSent) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    response.end(body);
  }

  private async readBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    return await new Promise<Buffer>((resolve, reject) => {
      request.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > this.config.maxBodyBytes) {
          reject(new GatewayHttpError(413, 'Request body too large', 'payload_too_large'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => resolve(Buffer.concat(chunks)));
      request.on('error', (error) => reject(error));
    });
  }

  private async readJsonBody(request: IncomingMessage): Promise<any> {
    const body = await this.readBody(request);
    if (body.length === 0) return {};
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new GatewayHttpError(400, 'Request body is not valid JSON', 'bad_json');
    }
  }

  private async handleAdmin(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    path: string,
  ): Promise<void> {
    if (path === '/admin/status' && method === 'GET') {
      this.sendJson(response, 200, {
        ok: true,
        mode: await this.modeManager.status(),
        cookie: this.cookieStore.status(),
        queue: this.semaphore.stats(),
        loginPending: this.login.isPending(),
        lastError: this.lastError || this.login.getLastError(),
      });
      return;
    }

    if (path === '/admin/mode' && method === 'POST') {
      const body = await this.readJsonBody(request);
      if (body.mode !== 'auto' && body.mode !== 'direct' && body.mode !== 'webvpn') {
        throw new GatewayHttpError(400, 'mode must be auto, direct, or webvpn', 'bad_mode');
      }
      this.modeManager.setMode(body.mode as Mode);
      this.log(`Admin changed mode to ${body.mode}`);
      this.sendJson(response, 200, { ok: true, mode: await this.modeManager.status() });
      return;
    }

    if (path === '/admin/invalidate' && method === 'POST') {
      const body = await this.readJsonBody(request);
      this.cookieStore.clear();
      this.log('Admin invalidated WebVPN cookie');
      let loginError: string | undefined;
      if (body.login === true) {
        try {
          await this.login.login();
        } catch (error) {
          loginError = error instanceof Error ? error.message : String(error);
        }
      }
      this.sendJson(response, 200, {
        ok: true,
        loginRequested: body.login === true,
        loginError,
        cookie: this.cookieStore.status(),
        mode: await this.modeManager.status(),
      });
      return;
    }

    if (path === '/admin/login' && method === 'POST') {
      try {
        await this.login.login();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new GatewayHttpError(503, `WebVPN login failed: ${message}`, 'webvpn_login_error');
      }
      this.sendJson(response, 200, { ok: true, cookie: this.cookieStore.status() });
      return;
    }

    if (path === '/admin/cookie' && method === 'POST') {
      const body = await this.readJsonBody(request);
      if (typeof body.cookie !== 'string') {
        throw new GatewayHttpError(400, 'cookie must be a string', 'bad_cookie');
      }
      this.cookieStore.setHeader(body.cookie);
      this.log('Admin set WebVPN cookie manually');
      this.sendJson(response, 200, { ok: true, cookie: this.cookieStore.status() });
      return;
    }

    this.sendJson(response, 404, { error: { message: 'Admin route not found', type: 'not_found' } });
  }

  private async handleV1(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    url: URL,
  ): Promise<void> {
    const path = url.pathname;
    const rawBody = method === 'GET' || method === 'HEAD' ? null : await this.readBody(request);
    const isChatCompletions = path === '/v1/chat/completions';
    let chatBody: any = null;
    if (isChatCompletions && rawBody) {
      try {
        chatBody = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new GatewayHttpError(400, 'Request body is not valid JSON', 'bad_json');
      }
    }

    if (isChatCompletions && chatBody && chatBody.stream === true) {
      await this.handleChatStream(request, response, url, chatBody);
      return;
    }

    const needsSlot = method !== 'GET' && method !== 'HEAD';
    const call = () =>
      this.executeUpstream({
        request,
        modeRequestPath: `${url.pathname}${url.search}`,
        method,
        body: rawBody,
        chatBody: null,
        forceJsonAccept: false,
      });
    const upstream = needsSlot
      ? await this.withSlot(call)
      : await call();
    this.sendBuffered(response, upstream);
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    await this.semaphore.acquire();
    try {
      return await fn();
    } finally {
      this.semaphore.release();
    }
  }

  private buildUpstreamUrl(base: string, incomingPath: string, search: string): string {
    const baseUrl = new URL(base);
    const basePath = baseUrl.pathname.replace(/\/$/, '');
    let relative: string;
    if (incomingPath === '/v1') relative = '';
    else if (incomingPath.startsWith('/v1/')) relative = incomingPath.slice(3);
    else relative = incomingPath;
    baseUrl.pathname = `${basePath}${relative}`;
    baseUrl.search = search;
    return baseUrl.toString();
  }

  private buildUpstreamHeaders(
    request: IncomingMessage,
    mode: 'direct' | 'webvpn',
    cookie: string | null,
    chatBody: any | null,
  ): Record<string, string> {
    const headers = cleanHeaders(request.headers);
    headers['User-Agent'] = BROWSER_UA;
    headers['Accept-Encoding'] = 'identity';
    if (chatBody) {
      headers['Accept'] = 'application/json';
      headers['Content-Type'] = 'application/json';
    }
    if (mode === 'webvpn') {
      if (cookie) headers.Cookie = cookie;
      const base = new URL(this.config.webvpnBase);
      headers.Origin = base.origin;
      headers.Referer = `${base.origin}${base.pathname.replace(/\/v1$/, '')}/`;
    }
    return headers;
  }

  private async executeUpstream(params: {
    request: IncomingMessage;
    modeRequestPath: string;
    method: string;
    body: Buffer | null;
    chatBody: any | null;
    forceJsonAccept: boolean;
  }): Promise<UpstreamResponse> {
    const { request, modeRequestPath, method, body, chatBody } = params;
    const incoming = new URL(modeRequestPath, 'http://127.0.0.1');
    const search = incoming.search;
    const path = incoming.pathname;
    let authRetryUsed = false;
    let retries429 = 0;
    let retries503 = 0;
    let lastError: Error | null = null;

    for (;;) {
      const mode = await this.modeManager.effectiveMode();
      const base = mode === 'direct' ? this.config.directBase : this.config.webvpnBase;
      let cookie: string | null = null;
      if (mode === 'webvpn') {
        cookie = this.cookieStore.getHeader();
        if (!cookie) {
          try {
            await this.login.login();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new GatewayHttpError(503, `WebVPN login failed: ${message}`, 'webvpn_login_error');
          }
          cookie = this.cookieStore.getHeader();
          if (!cookie) {
            throw new GatewayHttpError(503, 'WebVPN login completed without a ticket', 'webvpn_login_error');
          }
        }
      }

      const url = this.buildUpstreamUrl(base, path, search);
      const headers = this.buildUpstreamHeaders(request, mode, cookie, chatBody);
      const requestBody = chatBody
        ? Buffer.from(JSON.stringify(chatBody), 'utf8')
        : body;

      try {
        const response = await requestBuffered({
          url,
          method,
          headers,
          body: requestBody,
          maxBodyBytes: 64 * 1024 * 1024,
        });

        if (mode === 'webvpn' && isAuthFailure(response)) {
          if (!authRetryUsed) {
            authRetryUsed = true;
            this.cookieStore.clear();
            this.log('WebVPN session expired; opening browser login');
            try {
              await this.login.login();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              throw new GatewayHttpError(503, `WebVPN login failed: ${message}`, 'webvpn_login_error');
            }
            continue;
          }
          throw new GatewayHttpError(
            401,
            'WebVPN session expired and automatic renewal did not complete',
            'webvpn_auth_error',
          );
        }

        if (response.status === 429 && retries429 < this.config.max429Retries) {
          retries429 += 1;
          const delay = parseRetryAfter(
            response.headers['retry-after'],
            retries429,
            this.config.retryBaseDelayMs,
            this.config.maxRetryDelayMs,
          );
          this.log(`Upstream 429; retry ${retries429}/${this.config.max429Retries} in ${delay}ms`);
          await sleep(delay);
          continue;
        }

        if ((response.status === 503 || response.status === 504) && retries503 < this.config.max503Retries) {
          retries503 += 1;
          const delay = Math.min(
            this.config.maxRetryDelayMs,
            this.config.retryBaseDelayMs * 2 ** (retries503 - 1),
          );
          this.log(`Upstream ${response.status}; retry ${retries503}/${this.config.max503Retries} in ${delay}ms`);
          await sleep(delay);
          continue;
        }

        return response;
      } catch (error) {
        if (error instanceof GatewayHttpError) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        if (retries503 < this.config.max503Retries) {
          retries503 += 1;
          const delay = Math.min(
            this.config.maxRetryDelayMs,
            this.config.retryBaseDelayMs * 2 ** (retries503 - 1),
          );
          this.log(`Upstream network error; retry ${retries503}/${this.config.max503Retries} in ${delay}ms: ${lastError.message}`);
          await sleep(delay);
          continue;
        }
        throw new GatewayHttpError(
          502,
          `Upstream request failed: ${lastError.message}`,
          'upstream_error',
        );
      }
    }
  }

  private sendBuffered(response: ServerResponse, upstream: UpstreamResponse): void {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(upstream.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      if (
        lower === 'set-cookie' ||
        lower === 'content-length' ||
        lower === 'content-encoding' ||
        lower === 'transfer-encoding'
      ) {
        continue;
      }
      headers[key] = value;
    }
    response.writeHead(upstream.status, {
      ...headers,
      'Cache-Control': 'no-cache, no-transform',
    });
    response.end(upstream.body);
  }

  private async handleChatStream(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    chatBody: any,
  ): Promise<void> {
    const includeUsage = Boolean(chatBody?.stream_options?.include_usage);
    const upstreamChat = { ...chatBody, stream: false };
    delete upstreamChat.stream_options;

    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.write(': keepalive\n\n');

    let closed = false;
    response.once('close', () => {
      closed = true;
    });
    const heartbeat = setInterval(() => {
      if (!closed) {
        try {
          response.write(': keepalive\n\n');
        } catch {
          // The client went away.
        }
      }
    }, 2000);

    const sendErrorAndDone = (message: string, type: string): void => {
      if (closed) return;
      response.write(errorEvent(message, type));
      response.write('data: [DONE]\n\n');
    };

    try {
      const upstream = await this.withSlot(() =>
        this.executeUpstream({
          request,
          modeRequestPath: `${url.pathname}${url.search}`,
          method: 'POST',
          body: null,
          chatBody: upstreamChat,
          forceJsonAccept: true,
        }),
      );

      if (closed) return;
      if (upstream.status !== 200) {
        const detail = upstream.body.toString('utf8', 0, 1000).replace(/\s+/g, ' ');
        sendErrorAndDone(`Upstream HTTP ${upstream.status}: ${detail}`, 'upstream_error');
        return;
      }

      let data: any;
      try {
        data = JSON.parse(upstream.body.toString('utf8'));
      } catch {
        sendErrorAndDone('Upstream returned invalid JSON', 'upstream_error');
        return;
      }
      if (data?.error) {
        sendErrorAndDone(String(data.error.message || JSON.stringify(data.error)), 'upstream_error');
        return;
      }
      for (const event of buildSseEvents(data, includeUsage)) {
        if (closed) break;
        response.write(event);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      sendErrorAndDone(message, error instanceof GatewayHttpError ? error.code : 'gateway_error');
    } finally {
      clearInterval(heartbeat);
      if (!closed) {
        try {
          response.end();
        } catch {
          // ignore
        }
      }
    }
  }
}
