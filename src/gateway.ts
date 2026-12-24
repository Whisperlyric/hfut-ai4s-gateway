import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import pkg from '../package.json' with { type: 'json' };
import type { GatewayConfig } from './config.ts';
import { CookieStore } from './cookie-store.ts';
import { FileLog } from './file-log.ts';
import { BrowserLogin } from './browser-login.ts';
import { LoginCoordinator, type LoginDriver } from './login.ts';
import { AsyncSemaphore, withSlot } from './queue.ts';
import { forwardableResponseHeaders, type ProxyRequest, WebVpnProxy } from './proxy.ts';
import type { UpstreamResponse } from './upstream.ts';
import { bridgeChatStream } from './stream-bridge.ts';
import { GatewayHttpError } from './errors.ts';
import { isAbortError } from './util.ts';

export { GatewayHttpError } from './errors.ts';
export type { LoginDriver } from './login.ts';

export class HfutGateway {
  readonly config: GatewayConfig;
  readonly cookieStore: CookieStore;
  readonly login: LoginCoordinator;
  readonly proxy: WebVpnProxy;
  readonly semaphore: AsyncSemaphore;
  private server: http.Server | null = null;
  private lastError: string | null = null;
  private fileLog: FileLog | null = null;
  private readonly onShutdown: (() => void) | null;
  private readonly startedAt = new Date();

  constructor(config: GatewayConfig, deps: { login?: LoginDriver; onShutdown?: () => void } = {}) {
    this.config = config;
    this.cookieStore = new CookieStore(config.cookieFile);
    this.onShutdown = deps.onShutdown ?? null;
    const driver = deps.login ?? new BrowserLogin(config, this.cookieStore, (message) => this.log(message));
    this.login = new LoginCoordinator(driver, {
      cooldownMs: config.loginCooldownMs,
      log: (message) => this.log(message),
    });
    this.proxy = new WebVpnProxy(config, this.cookieStore, this.login, (message) => this.log(message));
    this.semaphore = new AsyncSemaphore(config.maxConcurrency);
  }

  /** Sends log lines to a file as well, for a gateway that runs without a console window. */
  attachFileLog(log: FileLog | null): void {
    this.fileLog = log;
  }

  log(message: string): void {
    if (this.config.verbose) {
      const line = `[${new Date().toISOString()}] ${message}`;
      console.log(line);
      this.fileLog?.write(line);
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
    this.log(`${pkg.name} ${pkg.version} listening on http://${this.config.host}:${address.port}`);
    this.log(`WebVPN base: ${this.config.webvpnBase}`);
    this.log(`Data directory: ${this.config.dataDir}`);
    this.log(`Admin token file: ${this.config.adminTokenFile}`);
    return { host: this.config.host, port: address.port };
  }

  /** Stops listening; requests already in flight may finish, but not for longer than ten seconds. */
  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      const force = setTimeout(() => server.closeAllConnections(), 10000);
      server.close((error) => {
        clearTimeout(force);
        if (error) reject(error);
        else resolve();
      });
      server.closeIdleConnections();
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

  /** Aborts when the client goes away before its response is finished. */
  private clientSignal(request: IncomingMessage, response: ServerResponse): AbortSignal {
    const controller = new AbortController();
    response.once('close', () => {
      // `close` also fires after a normal completion; only an unfinished response means the client left.
      if (!response.writableFinished) controller.abort();
    });
    request.once('aborted', () => controller.abort());
    return controller.signal;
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
    // Before the data directory is set up there is no token, and nothing may pass with an empty one.
    if (!this.config.adminToken) return false;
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
    const signal = this.clientSignal(request, response);

    try {
      this.requireLoopbackHost(request);

      if (path === '/health') {
        this.sendJson(response, 200, {
          ok: true,
          name: pkg.name,
          version: pkg.version,
          pid: process.pid,
          startedAt: this.startedAt.toISOString(),
          cookie: this.cookieStore.status(),
          queue: this.semaphore.stats(),
          login: this.login.status(),
          lastError: this.lastError,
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
        await this.handleAdmin(request, response, method, url);
        return;
      }

      if (path === '/v1' || path.startsWith('/v1/')) {
        await this.handleV1(request, response, method, url, signal);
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
    // The client is already gone; there is nothing to report.
    if (isAbortError(error)) return;
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof GatewayHttpError ? error.status : 500;
    const type = error instanceof GatewayHttpError ? error.code : 'gateway_error';
    this.lastError = message;
    this.log(`${method} ${path} -> ${status} (${Date.now() - startedAt}ms) ${message}`);
    this.sendJson(response, status, { error: { message, type, code: status } });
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
      request.on('error', reject);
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
    url: URL,
  ): Promise<void> {
    const path = url.pathname;

    if (path === '/admin/status' && method === 'GET') {
      const status: Record<string, unknown> = {
        ok: true,
        cookie: this.cookieStore.status(),
        queue: this.semaphore.stats(),
        login: this.login.status(),
        lastError: this.lastError,
      };
      if (url.searchParams.get('validate') === '1') {
        status.ticketValid = await this.proxy.checkTicket();
      }
      this.sendJson(response, 200, status);
      return;
    }

    if (path === '/admin/invalidate' && method === 'POST') {
      const body = await this.readJsonBody(request);
      this.proxy.forgetTicket();
      this.cookieStore.clear();
      this.log('Admin invalidated WebVPN ticket');
      let loginError: string | undefined;
      if (body.login === true) {
        try {
          await this.login.login({ force: true });
        } catch (error) {
          loginError = error instanceof Error ? error.message : String(error);
        }
      }
      this.sendJson(response, 200, {
        ok: true,
        loginRequested: body.login === true,
        loginError,
        cookie: this.cookieStore.status(),
      });
      return;
    }

    if (path === '/admin/login' && method === 'POST') {
      const body = await this.readJsonBody(request);
      if (body.fresh === true) this.clearBrowserProfile();
      await this.login.login({ force: true });
      this.sendJson(response, 200, { ok: true, cookie: this.cookieStore.status() });
      return;
    }

    if (path === '/admin/shutdown' && method === 'POST') {
      this.sendJson(response, 200, { ok: true });
      this.log('Shutdown requested through the admin API');
      // The reply is on its way; stopping right now would cut it off.
      setImmediate(() => this.onShutdown?.());
      return;
    }

    if (path === '/admin/cookie' && method === 'POST') {
      const body = await this.readJsonBody(request);
      if (typeof body.cookie !== 'string') {
        throw new GatewayHttpError(400, 'cookie must be a string', 'bad_cookie');
      }
      this.proxy.forgetTicket();
      this.cookieStore.setHeader(body.cookie);
      this.log('Admin set WebVPN ticket manually');
      this.sendJson(response, 200, { ok: true, cookie: this.cookieStore.status() });
      return;
    }

    this.sendJson(response, 404, { error: { message: 'Admin route not found', type: 'not_found' } });
  }

  /**
   * Drops the login browser's profile so that the next sign-in goes through the
   * full CAS login again. The profile otherwise keeps the WebVPN session, which
   * makes a plain re-login hand back the same ticket without anyone signing in.
   */
  private clearBrowserProfile(): void {
    if (this.login.status().pending) {
      throw new GatewayHttpError(
        409,
        'A login is already in progress; wait for it to finish before starting a fresh one',
        'login_pending',
      );
    }
    try {
      fs.rmSync(this.config.browserProfileDir, { recursive: true, force: true });
    } catch (error) {
      throw new GatewayHttpError(
        503,
        `Could not clear the browser profile: ${error instanceof Error ? error.message : String(error)}`,
        'profile_busy',
      );
    }
    this.log('Admin cleared the login browser profile');
  }

  private async handleV1(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<void> {
    const path = url.pathname;
    const pathWithSearch = `${path}${url.search}`;
    const isRead = method === 'GET' || method === 'HEAD';
    const rawBody = isRead ? null : await this.readBody(request);
    const isChatCompletions = path === '/v1/chat/completions';
    let chatBody: any = null;
    if (isChatCompletions && rawBody) {
      try {
        chatBody = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new GatewayHttpError(400, 'Request body is not valid JSON', 'bad_json');
      }
    }

    if (isChatCompletions && chatBody?.stream === true) {
      await bridgeChatStream({
        request,
        response,
        chatBody,
        pathWithSearch,
        proxy: this.proxy,
        semaphore: this.semaphore,
        signal,
        log: (message) => this.log(message),
        onError: (message) => {
          this.lastError = message;
        },
      });
      return;
    }

    const proxyRequest: ProxyRequest = { method, pathWithSearch, headers: request.headers, body: rawBody };
    const run = async () => {
      await this.proxy.prepare(signal);
      return this.proxy.execute(proxyRequest, signal);
    };
    // Reads are cheap and do not count against the inference concurrency limit.
    const upstream: UpstreamResponse = isRead ? await run() : await withSlot(this.semaphore, run, signal);
    this.sendBuffered(response, upstream);
  }

  private sendBuffered(response: ServerResponse, upstream: UpstreamResponse): void {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(upstream.status, {
      ...forwardableResponseHeaders(upstream),
      'Cache-Control': 'no-cache, no-transform',
    });
    response.end(upstream.body);
  }
}
