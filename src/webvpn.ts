import { requestBuffered, type UpstreamResponse } from './upstream.ts';
import { isAbortError } from './util.ts';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export type TicketState = 'valid' | 'expired' | 'unknown';

/** True when the WebVPN gateway bounced the request to its login page. */
export function isAuthFailure(response: UpstreamResponse): boolean {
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

/** Maps an incoming `/v1/...` request onto the WebVPN path of the configured base. */
export function buildUpstreamUrl(base: string, incomingPath: string, search: string): string {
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

/** The headers every request to the WebVPN gateway needs, whatever the client sent. */
export function webvpnHeaders(base: string, cookie: string | null): Record<string, string> {
  const url = new URL(base);
  const headers: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    'Accept-Encoding': 'identity',
    Origin: url.origin,
    Referer: `${url.origin}${url.pathname.replace(/\/v1$/, '')}/`,
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

/**
 * Asks the WebVPN gateway whether a ticket is authenticated. The WebVPN hands a
 * ticket cookie to anonymous visitors too, so its presence proves nothing. An
 * authenticated ticket reaches the AI platform (401, since no API key is sent);
 * any other ticket is redirected to the login page.
 */
export async function probeTicket(
  base: string,
  cookie: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TicketState> {
  let response: UpstreamResponse;
  try {
    response = await requestBuffered({
      url: buildUpstreamUrl(base, '/v1/models', ''),
      method: 'GET',
      headers: webvpnHeaders(base, cookie),
      timeoutMs,
      connectTimeoutMs: timeoutMs,
      maxBodyBytes: 256 * 1024,
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    return 'unknown';
  }
  return isAuthFailure(response) ? 'expired' : 'valid';
}
