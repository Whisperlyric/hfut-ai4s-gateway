import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { GatewayConfig } from './config.ts';
import type { CookieStore } from './cookie-store.ts';
import { CdpClient, waitForCdp, type CdpCookie } from './cdp.ts';
import type { LoginDriver } from './login.ts';
import { probeTicket } from './webvpn.ts';

const WINDOWS_BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
];

const MAC_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

const LINUX_BROWSERS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/snap/bin/chromium',
];

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(400, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Asks the OS for a port nobody is listening on. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => {
        if (port) resolve(port);
        else reject(new Error('Could not find a free CDP port'));
      });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findBrowserExecutable(config: GatewayConfig): string {
  if (config.browserExecutable) {
    if (fs.existsSync(config.browserExecutable)) return config.browserExecutable;
    throw new Error(`Configured browser does not exist: ${config.browserExecutable}`);
  }
  const candidates =
    process.platform === 'win32'
      ? WINDOWS_BROWSERS
      : process.platform === 'darwin'
        ? MAC_BROWSERS
        : LINUX_BROWSERS;
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'No Chrome/Edge executable found. Set HFUT_AI_BROWSER to a Chromium-based browser path.',
  );
}

/** The ticket cookie currently held by the login browser, as a Cookie header. */
async function readTicketCookie(client: CdpClient, config: GatewayConfig): Promise<string | null> {
  // Storage.getCookies is the only cookie command that exists on the browser-level
  // endpoint; Network.getAllCookies is not available there.
  const result = await client.send('Storage.getCookies', {}, 5000);
  const cookies: CdpCookie[] = Array.isArray(result?.cookies) ? result.cookies : [];
  const ticket = cookies.find(
    (cookie) =>
      cookie.name === config.cookieName &&
      cookie.value &&
      cookie.domain.includes('webvpn.hfut.edu.cn'),
  );
  return ticket ? `${ticket.name}=${ticket.value}` : null;
}

export interface TicketWaitOptions {
  readTicket: () => Promise<string | null>;
  validate: (ticket: string) => Promise<boolean>;
  isAlive: () => boolean;
  timeoutMs: number;
  intervalMs?: number;
  minValidationIntervalMs?: number;
  log?: (message: string) => void;
}

/**
 * Polls the browser until it holds a ticket the WebVPN accepts. The WebVPN sets
 * the ticket cookie on the first anonymous request, so a cookie that merely
 * exists says nothing about whether the user has signed in.
 */
export async function waitForAuthenticatedTicket(options: TicketWaitOptions): Promise<string> {
  const intervalMs = options.intervalMs ?? 500;
  const minGapMs = options.minValidationIntervalMs ?? 1500;
  const deadline = Date.now() + options.timeoutMs;
  let candidate: string | null = null;
  let lastValidationAt = 0;
  let lastError: string | null = null;
  let announcedUnauthenticated = false;

  while (Date.now() < deadline) {
    if (!options.isAlive()) {
      throw new Error('Login browser exited before the WebVPN ticket was obtained');
    }
    try {
      const ticket = await options.readTicket();
      // A changed value is checked right away: signing in replaces the anonymous ticket.
      if (ticket && ticket !== candidate) {
        candidate = ticket;
        lastValidationAt = 0;
      }
      if (candidate && Date.now() - lastValidationAt >= minGapMs) {
        lastValidationAt = Date.now();
        if (await options.validate(candidate)) return candidate;
        if (!announcedUnauthenticated) {
          announcedUnauthenticated = true;
          options.log?.('Found a WebVPN ticket that is not authenticated yet; waiting for login');
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (!options.isAlive()) {
        throw new Error(`Login browser exited while reading cookies: ${lastError}`);
      }
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out waiting for WebVPN login after ${Math.round(options.timeoutMs / 1000)}s` +
      (lastError ? ` (${lastError})` : ''),
  );
}

/**
 * Opens the WebVPN login page in a dedicated browser profile and waits until the
 * user has signed in. Only the WebVPN ticket is stored; the CAS password and the
 * captcha stay in the browser.
 */
export class BrowserLogin implements LoginDriver {
  private readonly config: GatewayConfig;
  private readonly store: CookieStore;
  private readonly log: (message: string) => void;
  private readonly validateTicket: (ticket: string) => Promise<boolean>;

  constructor(
    config: GatewayConfig,
    store: CookieStore,
    log: (message: string) => void,
    hooks: { validate?: (ticket: string) => Promise<boolean> } = {},
  ) {
    this.config = config;
    this.store = store;
    this.log = log;
    this.validateTicket =
      hooks.validate ??
      (async (ticket) => (await probeTicket(config.webvpnBase, ticket, config.ticketProbeTimeoutMs)) !== 'expired');
  }

  async login(): Promise<void> {
    const port = this.config.cdpPort || (await findFreePort());
    if (this.config.cdpPort && (await isPortInUse(port))) {
      throw new Error(
        `CDP port ${port} is already in use. Close the existing debug browser or unset HFUT_AI_CDP_PORT to pick a free port automatically.`,
      );
    }

    const executable = findBrowserExecutable(this.config);
    fs.mkdirSync(this.config.browserProfileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.config.browserProfileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=msEdgeFirstRunExperience',
      '--new-window',
      this.config.webvpnLoginUrl,
    ];
    this.log(`Opening browser for WebVPN login: ${executable}`);
    const child: ChildProcess = spawn(executable, args, {
      stdio: 'ignore',
      windowsHide: false,
    });
    let exited = false;
    const exitedEarly = new Promise<never>((_, reject) => {
      child.once('error', (error) => {
        exited = true;
        reject(new Error(`Could not start the login browser: ${error.message}`));
      });
      child.once('exit', (code) => {
        exited = true;
        reject(new Error(`Login browser exited before its debugging port was ready (code ${code})`));
      });
    });
    // The browser exits again at the end of a successful login and settles this
    // promise; the race is over by then, so it must not surface as an error.
    exitedEarly.catch(() => {});
    // A gateway that exits while the login is still open must not leave the browser behind.
    const killBrowserOnExit = (): void => {
      if (!exited) child.kill();
    };
    process.on('exit', killBrowserOnExit);

    let cdp: CdpClient | null = null;
    try {
      const browserWsUrl = await Promise.race([waitForCdp(port, 30000), exitedEarly]);
      cdp = await CdpClient.connect(browserWsUrl, 5000);
      const client = cdp;
      const ticket = await waitForAuthenticatedTicket({
        readTicket: () => readTicketCookie(client, this.config),
        validate: this.validateTicket,
        isAlive: () => !exited,
        timeoutMs: this.config.loginTimeoutMs,
        log: (message) => this.log(message),
      });
      this.store.setHeader(ticket);
      this.log('Captured an authenticated WebVPN ticket; closing login browser');
    } finally {
      process.removeListener('exit', killBrowserOnExit);
      if (cdp) {
        try {
          await cdp.send('Browser.close', {}, 2000);
        } catch {
          // The browser may close the socket before replying.
        }
        cdp.close();
      }
      if (!exited) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }
  }
}
