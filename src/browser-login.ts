import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { GatewayConfig } from './config.ts';
import type { CookieStore } from './cookie-store.ts';
import { CdpClient, waitForCdp, type CdpCookie } from './cdp.ts';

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

async function getCookies(client: CdpClient): Promise<CdpCookie[]> {
  try {
    const result = await client.send('Storage.getCookies', {}, 5000);
    if (Array.isArray(result?.cookies)) return result.cookies as CdpCookie[];
  } catch {
    // Fall through to the older Network command.
  }
  const result = await client.send('Network.getAllCookies', {}, 5000);
  return Array.isArray(result?.cookies) ? (result.cookies as CdpCookie[]) : [];
}

export class BrowserLogin {
  private readonly config: GatewayConfig;
  private readonly store: CookieStore;
  private readonly log: (message: string) => void;
  private pending: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(config: GatewayConfig, store: CookieStore, log: (message: string) => void) {
    this.config = config;
    this.store = store;
    this.log = log;
  }

  isPending(): boolean {
    return this.pending !== null;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  login(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.doLogin()
      .catch((error) => {
        this.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async doLogin(): Promise<void> {
    if (await isPortInUse(this.config.cdpPort)) {
      throw new Error(
        `CDP port ${this.config.cdpPort} is already in use. Close the existing debug browser or set HFUT_AI_CDP_PORT.`,
      );
    }

    const executable = findBrowserExecutable(this.config);
    fs.mkdirSync(this.config.browserProfileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${this.config.cdpPort}`,
      '--remote-allow-origins=*',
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
    child.once('exit', () => {
      exited = true;
    });
    child.once('error', (error) => {
      exited = true;
      this.lastError = error.message;
    });

    let browserWsUrl: string | null = null;
    let cdp: CdpClient | null = null;
    let launchedByUs = true;
    try {
      browserWsUrl = await waitForCdp(this.config.cdpPort, 30000);
      cdp = await CdpClient.connect(browserWsUrl, 5000);

      const deadline = Date.now() + this.config.loginTimeoutMs;
      let lastCookieError: string | null = null;
      while (Date.now() < deadline) {
        if (launchedByUs && exited) {
          throw new Error('Login browser exited before the WebVPN ticket was obtained');
        }
        try {
          const cookies = await getCookies(cdp);
          const ticket = cookies.find(
            (cookie) =>
              cookie.name === this.config.cookieName &&
              cookie.value &&
              cookie.domain.includes('webvpn.hfut.edu.cn'),
          );
          if (ticket) {
            this.store.setHeader(`${ticket.name}=${ticket.value}`);
            this.lastError = null;
            this.log('Captured WebVPN ticket; closing login browser');
            return;
          }
        } catch (error) {
          lastCookieError = error instanceof Error ? error.message : String(error);
          if (exited) {
            throw new Error(`Login browser exited while reading cookies: ${lastCookieError}`);
          }
        }
        await sleep(500);
      }
      throw new Error(
        `Timed out waiting for WebVPN login after ${Math.round(this.config.loginTimeoutMs / 1000)}s` +
          (lastCookieError ? ` (${lastCookieError})` : ''),
      );
    } finally {
      if (cdp) {
        if (launchedByUs) {
          try {
            await cdp.send('Browser.close', {}, 2000);
          } catch {
            // The browser may close the socket before replying.
          }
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
