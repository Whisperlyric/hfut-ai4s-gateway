import type { IncomingMessage } from 'node:http';
import type { GatewayConfig } from './config.ts';
import type { CookieStore } from './cookie-store.ts';
import { GatewayHttpError } from './errors.ts';
import type { LoginCoordinator } from './login.ts';
import { requestBuffered, type UpstreamResponse } from './upstream.ts';
import { isAbortError, sleep } from './util.ts';
import { buildUpstreamUrl, isAuthFailure, probeTicket, webvpnHeaders } from './webvpn.ts';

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

/** Belong to the client's connection with the gateway, never to the upstream request. */
const CLIENT_ONLY_HEADERS = new Set([
  'host',
  'content-length',
  'accept-encoding',
  'cookie',
  'origin',
  'referer',
  'x-admin-token',
  'x-gateway-key',
]);

/** Describe the upstream body as it was sent; the gateway forwards it decoded and with its own framing. */
const BODY_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding']);

export function cleanHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || CLIENT_ONLY_HEADERS.has(lower)) continue;
    result[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return result;
}

export function forwardableResponseHeaders(upstream: UpstreamResponse): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(upstream.headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'set-cookie' || BODY_HEADERS.has(lower)) continue;
    headers[key] = value;
  }
  return headers;
}

export interface ProxyRequest {
  method: string;
  /** Path and query as the client sent them, for example `/v1/chat/completions`. */
  pathWithSearch: string;
  headers: IncomingMessage['headers'];
  body: Buffer | null;
  /** Re-serialized chat body. When set it replaces `body` and the upstream is asked for JSON. */
  jsonBody?: any;
}

function parseRetryAfter(
  value: string | undefined,
  attempt: number,
  baseMs: number,
  maxMs: number,
): number {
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

/**
 * Sends client requests to the AI platform through the WebVPN and keeps the
 * WebVPN ticket current. `prepare` runs first so that ticket problems surface
 * before the gateway has committed to a response.
 */
export class WebVpnProxy {
  private readonly config: GatewayConfig;
  private readonly cookieStore: CookieStore;
  private readonly login: LoginCoordinator;
  private readonly log: (message: string) => void;
  private ticketCheck: { ticket: string; checkedAt: number } | null = null;
  /** What happened on the way to the platform since the gateway started. */
  readonly counters = { rateLimited: 0, retried: 0, renewed: 0 };

  constructor(
    config: GatewayConfig,
    cookieStore: CookieStore,
    login: LoginCoordinator,
    log: (message: string) => void,
  ) {
    this.config = config;
    this.cookieStore = cookieStore;
    this.login = login;
    this.log = log;
  }

  /** Drops the remembered ticket check after the ticket file changed outside a request. */
  forgetTicket(): void {
    this.ticketCheck = null;
  }

  /**
   * Whether the WebVPN currently accepts the stored ticket: `null` when there is
   * no ticket or the WebVPN did not answer.
   */
  async checkTicket(): Promise<boolean | null> {
    const ticket = this.cookieStore.getHeader();
    if (!ticket) return null;
    const state = await probeTicket(this.config.webvpnBase, ticket, this.config.ticketProbeTimeoutMs);
    return state === 'valid' ? true : state === 'expired' ? false : null;
  }

  /**
   * Makes sure an authenticated ticket is in place, signing in if needed.
   * Rejects with GatewayHttpError when the ticket cannot be obtained. A caller that
   * can do without the platform passes `interactive: false`: it then gets that error
   * at once when a sign-in would be needed, instead of waiting for someone to sign in.
   */
  async prepare(signal?: AbortSignal, options: { interactive?: boolean } = {}): Promise<void> {
    let ticket = this.cookieStore.getHeader();
    if (ticket && !(await this.isTicketStale(ticket, signal))) return;
    if (options.interactive === false) {
      throw new GatewayHttpError(
        503,
        'WebVPN ticket is missing or expired; sign in to reach the platform',
        'webvpn_login_required',
      );
    }
    if (ticket) {
      this.log('WebVPN session expired; signing in again');
      this.dropTicket();
    }

    await this.login.login();
    ticket = this.cookieStore.getHeader();
    if (!ticket) {
      throw new GatewayHttpError(503, 'WebVPN login completed without a ticket', 'webvpn_login_error');
    }
    // Trust but verify: the login driver may hand back a ticket the WebVPN rejects.
    if (await this.isTicketStale(ticket, signal, true)) {
      this.dropTicket();
      throw new GatewayHttpError(
        503,
        'WebVPN login returned a ticket the gateway does not accept',
        'webvpn_login_error',
      );
    }
  }

  async execute(
    request: ProxyRequest,
    signal?: AbortSignal,
    options: { interactive?: boolean } = {},
  ): Promise<UpstreamResponse> {
    const incoming = new URL(request.pathWithSearch, 'http://127.0.0.1');
    const path = incoming.pathname;
    const search = incoming.search;
    const jsonBody = request.jsonBody ?? null;
    const body = jsonBody ? Buffer.from(JSON.stringify(jsonBody), 'utf8') : request.body;
    let authRetryUsed = false;
    let retries429 = 0;
    let retries503 = 0;
    let lastError: Error | null = null;

    for (;;) {
      const url = buildUpstreamUrl(this.config.webvpnBase, path, search);
      const headers = cleanHeaders(request.headers);
      Object.assign(headers, webvpnHeaders(this.config.webvpnBase, this.cookieStore.getHeader()));
      if (jsonBody) {
        headers['Accept'] = 'application/json';
        headers['Content-Type'] = 'application/json';
      }

      try {
        const response = await requestBuffered({
          url,
          method: request.method,
          headers,
          body,
          maxBodyBytes: 64 * 1024 * 1024,
          connectTimeoutMs: this.config.connectTimeoutMs,
          signal,
        });

        if (isAuthFailure(response)) {
          if (authRetryUsed) {
            throw new GatewayHttpError(
              401,
              'WebVPN session expired and automatic renewal did not complete',
              'webvpn_auth_error',
            );
          }
          if (options.interactive === false) {
            throw new GatewayHttpError(
              503,
              'WebVPN ticket expired during the request; sign in to reach the platform',
              'webvpn_login_required',
            );
          }
          authRetryUsed = true;
          this.counters.renewed += 1;
          this.log('WebVPN session expired during a request; signing in again');
          this.dropTicket();
          await this.login.login();
          continue;
        }

        if (response.status === 429 && retries429 < this.config.max429Retries) {
          retries429 += 1;
          this.counters.rateLimited += 1;
          const delay = parseRetryAfter(
            response.headers['retry-after'],
            retries429,
            this.config.retryBaseDelayMs,
            this.config.maxRetryDelayMs,
          );
          this.log(`Upstream 429; retry ${retries429}/${this.config.max429Retries} in ${delay}ms`);
          await sleep(delay, signal);
          continue;
        }

        if ((response.status === 503 || response.status === 504) && retries503 < this.config.max503Retries) {
          retries503 += 1;
          this.counters.retried += 1;
          const delay = this.backoffDelay(retries503);
          this.log(`Upstream ${response.status}; retry ${retries503}/${this.config.max503Retries} in ${delay}ms`);
          await sleep(delay, signal);
          continue;
        }

        return response;
      } catch (error) {
        if (error instanceof GatewayHttpError || isAbortError(error)) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        if (retries503 < this.config.max503Retries) {
          retries503 += 1;
          this.counters.retried += 1;
          const delay = this.backoffDelay(retries503);
          this.log(`Upstream network error; retry ${retries503}/${this.config.max503Retries} in ${delay}ms: ${lastError.message}`);
          await sleep(delay, signal);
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

  private backoffDelay(attempt: number): number {
    return Math.min(this.config.maxRetryDelayMs, this.config.retryBaseDelayMs * 2 ** (attempt - 1));
  }

  private dropTicket(): void {
    this.cookieStore.clear();
    this.ticketCheck = null;
  }

  /**
   * Asks the WebVPN whether the ticket is still authenticated. A positive answer
   * is remembered briefly so that a burst of requests does not turn into a burst
   * of probes; `fresh` bypasses that memory for a ticket that was just written.
   */
  private async isTicketStale(ticket: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const remembered = this.ticketCheck;
    if (!fresh && remembered?.ticket === ticket && Date.now() - remembered.checkedAt < this.config.ticketCacheMs) {
      return false;
    }
    const state = await probeTicket(this.config.webvpnBase, ticket, this.config.ticketProbeTimeoutMs, signal);
    if (state === 'valid') this.ticketCheck = { ticket, checkedAt: Date.now() };
    return state === 'expired';
  }
}
