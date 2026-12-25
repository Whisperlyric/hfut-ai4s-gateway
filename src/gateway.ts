import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { GatewayConfig } from './config.ts';
import { CookieStore } from './cookie-store.ts';
import { GatewayHttpError } from './errors.ts';
import { FileLog } from './file-log.ts';
import { BrowserLogin } from './browser-login.ts';
import { LoginCoordinator, type LoginDriver } from './login.ts';
import { isModelList, ModelsCache } from './models-cache.ts';
import { PANEL_HTML } from './panel.ts';
import { AsyncSemaphore, withSlot } from './queue.ts';
import { forwardableResponseHeaders, type ProxyRequest, WebVpnProxy } from './proxy.ts';
import { RequestStats, type StatsSnapshot } from './stats.ts';
import type { UpstreamResponse } from './upstream.ts';
import { bridgeChatStream } from './stream-bridge.ts';
import { isAbortError, isLoopbackAddress, matchesSecret, ownAddresses } from './util.ts';

export { GatewayHttpError } from './errors.ts';
export type { LoginDriver } from './login.ts';

/** How long the status page's answer about the ticket stands before the WebVPN is asked again. */
const PANEL_VALIDATION_INTERVAL_MS = 30_000;
/** Addresses can change on a Wi-Fi reconnect or DHCP lease; refresh them at most this often. */
const OWN_ADDRESS_TTL_MS = 1_000;

export interface GatewayDeps {
  login?: LoginDriver;
  onShutdown?: () => void;
  /** The address a request came from; tests speak for devices on the network through it. */
  peerOf?: (request: IncomingMessage) => string;
  /** The addresses this machine answers on; tests use it to simulate a network change. */
  ownAddresses?: () => Set<string>;
}

/** Request counters plus what the proxy counted on the way to the platform. */
type Counters = StatsSnapshot & { rateLimited: number; retried: number; renewed: number };

export class HfutGateway {
  readonly config: GatewayConfig;
  readonly cookieStore: CookieStore;
  readonly login: LoginCoordinator;
  readonly proxy: WebVpnProxy;
  readonly semaphore: AsyncSemaphore;
  readonly stats = new RequestStats();
  private readonly modelsCache: ModelsCache;
  private server: http.Server | null = null;
  private lastError: string | null = null;
  private fileLog: FileLog | null = null;
  private readonly onShutdown: (() => void) | null;
  private readonly peerOf: (request: IncomingMessage) => string;
  private readonly ownAddressesOf: () => Set<string>;
  private own: Set<string>;
  private ownAt = 0;
  private ticketChecked: { at: number; valid: boolean | null } | null = null;
  private readonly startedAt = new Date();

  constructor(config: GatewayConfig, deps: GatewayDeps = {}) {
    this.config = config;
    this.cookieStore = new CookieStore(config.cookieFile);
    this.modelsCache = new ModelsCache(path.join(config.dataDir, 'models-cache.json'));
    this.onShutdown = deps.onShutdown ?? null;
    this.peerOf = deps.peerOf ?? ((request) => request.socket.remoteAddress ?? '');
    this.ownAddressesOf = deps.ownAddresses ?? ownAddresses;
    this.own = this.ownAddressesOf();
    this.ownAt = Date.now();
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
    if (!isLoopbackAddress(this.config.host)) {
      this.log('Devices on the network must send HFUT_AI_CLIENT_KEY as x-gateway-key or as the Bearer token');
    }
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

  /** Whether an address belongs to this machine, refreshing the interface list when it may have changed. */
  private isOwnAddress(address: string): boolean {
    if (Date.now() - this.ownAt >= OWN_ADDRESS_TTL_MS) {
      this.own = this.ownAddressesOf();
      this.ownAt = Date.now();
    }
    return this.own.has(address);
  }

  /** Whether the request came from this machine: over loopback, or from a program that used one of its own addresses. */
  private isLocal(request: IncomingMessage): boolean {
    const peer = this.peerOf(request).split('%')[0].toLowerCase();
    return isLoopbackAddress(peer) || this.isOwnAddress(peer);
  }

  private requireLocalHost(request: IncomingMessage): void {
    const hostHeader = request.headers.host;
    if (!hostHeader) throw new GatewayHttpError(400, 'Missing Host header', 'bad_host');
    let hostname: string;
    try {
      hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    } catch {
      throw new GatewayHttpError(400, 'Invalid Host header', 'bad_host');
    }
    const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
    // Only a request from this machine may name it. A device on the network reaches the
    // gateway by its LAN address instead, and a web page that names something else is
    // trying to pass for this machine.
    if (!isLoopbackAddress(bare) && !this.isOwnAddress(bare)) {
      throw new GatewayHttpError(403, 'Gateway only accepts requests that name this machine', 'forbidden_host');
    }
  }

  private isAdminAuthorized(request: IncomingMessage): boolean {
    // Before the data directory is set up there is no token, and nothing may pass with an empty one.
    if (!this.config.adminToken) return false;
    const supplied = request.headers['x-admin-token'];
    return typeof supplied === 'string' && matchesSecret(this.config.adminToken, supplied);
  }

  /** The key devices on the network send: a dedicated header, or the Bearer token when the client has room for one secret only. */
  private isClientAuthorized(request: IncomingMessage): boolean {
    const key = this.config.clientKey;
    if (!key) return false;
    const header = request.headers['x-gateway-key'];
    if (typeof header === 'string' && matchesSecret(key, header)) return true;
    const authorization = request.headers.authorization;
    return (
      typeof authorization === 'string' &&
      authorization.startsWith('Bearer ') &&
      matchesSecret(key, authorization.slice(7))
    );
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
    const local = this.isLocal(request);
    const isRead = method === 'GET' || method === 'HEAD';

    try {
      if (local) this.requireLocalHost(request);

      if (path === '/' && isRead) {
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        response.end(method === 'HEAD' ? undefined : PANEL_HTML);
        return;
      }

      if (path === '/health') {
        const health: Record<string, unknown> = { ok: true, name: pkg.name, version: pkg.version };
        // The rest describes the user's session; it stays on this machine.
        if (local) {
          Object.assign(health, {
            pid: process.pid,
            startedAt: this.startedAt.toISOString(),
            cookie: this.cookieStore.status(),
            queue: this.semaphore.stats(),
            login: this.login.status(),
            lastError: this.lastError,
          });
        }
        this.sendJson(response, 200, health);
        return;
      }

      if (path === '/panel/status' && isRead) {
        if (!local && !this.isClientAuthorized(request)) {
          throw new GatewayHttpError(401, 'Missing or invalid gateway key', 'unauthorized');
        }
        this.sendJson(response, 200, await this.panelStatus(url.searchParams.get('validate') === '1'));
        return;
      }

      if (path.startsWith('/admin/')) {
        // Whatever token it presents, a device on the network has no business here.
        if (!local) {
          throw new GatewayHttpError(
            403,
            'The admin API is only available on the machine that runs the gateway',
            'forbidden_peer',
          );
        }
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
        // Checked before anything is read or queued, so that a device without the key costs the gateway nothing.
        if (!local && !this.isClientAuthorized(request)) {
          this.stats.record(method, path, 401, Date.now() - startedAt);
          this.sendJson(
            response,
            401,
            {
              error: {
                message: 'Missing or invalid gateway key: send HFUT_AI_CLIENT_KEY as x-gateway-key or as the Bearer token',
                type: 'unauthorized',
                code: 401,
              },
            },
            { Connection: 'close' },
          );
          return;
        }
        try {
          await this.handleV1(request, response, method, url, signal);
        } catch (error) {
          const status = error instanceof GatewayHttpError ? error.status : isAbortError(error) ? 499 : 500;
          this.stats.record(method, path, status, Date.now() - startedAt, new Date(startedAt));
          throw error;
        }
        this.stats.record(method, path, signal.aborted ? 499 : response.statusCode || 200, Date.now() - startedAt, new Date(startedAt));
        return;
      }

      this.sendJson(response, 404, { error: { message: 'Not found', type: 'not_found' } });
    } catch (error) {
      this.sendError(response, error, startedAt, method, `${path}${url.search}`);
    }
  }

  /** What the status page shows. Nothing here names a file or holds a secret, so it may travel to a device on the network. */
  private async panelStatus(validate: boolean): Promise<Record<string, unknown>> {
    let valid: boolean | null | undefined;
    if (validate) {
      // The page polls every few seconds; asking the WebVPN that often would be a probe storm.
      if (!this.ticketChecked || Date.now() - this.ticketChecked.at > PANEL_VALIDATION_INTERVAL_MS) {
        this.ticketChecked = { at: Date.now(), valid: await this.proxy.checkTicket() };
      }
      valid = this.ticketChecked.valid;
    }
    const cookie = this.cookieStore.status();
    return {
      ok: true,
      name: pkg.name,
      version: pkg.version,
      startedAt: this.startedAt.toISOString(),
      lan: !isLoopbackAddress(this.config.host),
      ticket: { hasCookie: cookie.hasCookie, updatedAt: cookie.updatedAt, ...(validate ? { valid } : {}) },
      queue: this.semaphore.stats(),
      login: this.login.status(),
      lastError: this.lastError,
      stats: this.counters(),
    };
  }

  private counters(): Counters {
    return { ...this.stats.snapshot(), ...this.proxy.counters };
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
        stats: this.counters(),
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

    if (path === '/admin/logout' && method === 'POST') {
      this.clearBrowserProfile();
      this.proxy.forgetTicket();
      this.cookieStore.clear();
      this.log('Admin cleared the WebVPN ticket and login browser profile');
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
    if (method === 'GET' && path === '/v1/models') {
      await this.serveModels(response, proxyRequest, signal);
      return;
    }
    const run = async () => {
      await this.proxy.prepare(signal);
      return this.proxy.execute(proxyRequest, signal);
    };
    // Reads are cheap and do not count against the inference concurrency limit.
    const upstream: UpstreamResponse = isRead ? await run() : await withSlot(this.semaphore, run, signal);
    this.sendBuffered(response, upstream);
  }

  /**
   * The model list is what clients ask for first. Waiting for a sign-in, or failing
   * because the WebVPN is down, would leave them with an empty model picker, so a list
   * that was good before is served instead and marked as such in a response header.
   */
  private async serveModels(response: ServerResponse, proxyRequest: ProxyRequest, signal: AbortSignal): Promise<void> {
    const cached = this.modelsCache.get();
    let upstream: UpstreamResponse;
    try {
      await this.proxy.prepare(signal, { interactive: false });
      upstream = await this.proxy.execute(proxyRequest, signal, { interactive: false });
    } catch (error) {
      const unreachable =
        error instanceof GatewayHttpError && (error.status >= 500 || error.code === 'webvpn_auth_error');
      if (!unreachable) throw error;
      this.serveCachedModels(response, cached, error.message);
      return;
    }
    if (upstream.status === 200) {
      if (isModelList(upstream.body)) this.modelsCache.set(upstream.body);
    } else if (upstream.status >= 500) {
      this.serveCachedModels(response, cached, `upstream HTTP ${upstream.status}`);
      return;
    }
    this.sendBuffered(response, upstream);
  }

  private serveCachedModels(response: ServerResponse, body: Buffer, reason: string): void {
    if (response.destroyed || response.writableEnded) return;
    this.log(`GET /v1/models -> 200 from the cached list (${reason})`);
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Gateway-Cached': 'models',
    });
    response.end(body);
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
