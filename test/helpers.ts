import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig, type GatewayConfig } from '../src/config.ts';
import { HfutGateway, type LoginDriver } from '../src/gateway.ts';

export const COOKIE_NAME = 'wengine_vpn_ticketwebvpn_hfut_edu_cn';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('No address'));
    });
  });
}

export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

export function tempDir(): string {
  return fs.mkdtempSync(path.join(process.cwd(), '.test-tmp-'));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The variables that decide where per-user data goes. */
const USER_DIR_VARS = ['LOCALAPPDATA', 'HOME', 'USERPROFILE'] as const;

/** Environment variables that point every per-user location at `dir`, for a child process. */
export function userDirEnv(dir: string): Record<string, string> {
  return Object.fromEntries(USER_DIR_VARS.map((name) => [name, dir]));
}

/** The same for this process, until the returned function is called. */
export function isolateUserDirs(dir: string): () => void {
  const saved = [...USER_DIR_VARS, 'HFUT_AI_DATA_DIR'].map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, userDirEnv(dir));
  delete process.env.HFUT_AI_DATA_DIR;
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Everything under `dir` as paths relative to it, so that a test can compare before with after. */
export function listTree(dir: string): string[] {
  const entries: string[] = [];
  const walk = (current: string, relative: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      entries.push(child);
      if (entry.isDirectory()) walk(path.join(current, entry.name), child);
    }
  };
  walk(dir, '');
  return entries.sort();
}

export function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(text);
      }
    });
  });
}

export function completion(content = 'ok'): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1700000000,
    model: 'DeepSeek-V4.1-Flash',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

export function chatBody(stream = true): string {
  return JSON.stringify({
    model: 'DeepSeek-V4.1-Flash',
    messages: [{ role: 'user', content: 'hi' }],
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  });
}

/**
 * Stands in for the WebVPN plus the AI platform: requests without a ticket in
 * `validTickets` are redirected to the login page like the real gateway does,
 * everything else reaches `handler`.
 */
export interface MockWebvpn {
  port: number;
  requests: RecordedRequest[];
  validTickets: Set<string>;
  close(): Promise<void>;
}

export async function startMockWebvpn(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'DeepSeek-V4.1-Flash' }] }));
  },
): Promise<MockWebvpn> {
  const requests: RecordedRequest[] = [];
  const validTickets = new Set<string>();
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push({ method: req.method || '', url: req.url || '', headers: req.headers, body });
    if (!validTickets.has(String(req.headers.cookie || ''))) {
      res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
      res.end();
      return;
    }
    handler(req, res, body);
  });
  const port = await listen(server);
  return { port, requests, validTickets, close: () => closeServer(server) };
}

/** A login driver that does whatever `onLogin` says and counts its calls. */
export function loginStub(onLogin: (call: number) => Promise<void> | void = () => {}) {
  const stub = {
    calls: 0,
    async login(): Promise<void> {
      stub.calls += 1;
      await onLogin(stub.calls);
    },
  };
  return stub;
}

export async function startGateway(options: {
  dir: string;
  upstreamPort: number;
  login?: LoginDriver;
  /** Called when the admin API asks the gateway to shut down. */
  onShutdown?: () => void;
  /** Where requests appear to come from; a test uses it to speak for a device on the network. */
  peerOf?: (request: http.IncomingMessage) => string;
  /** The addresses this machine answers on; a test uses it to simulate a network change. */
  ownOf?: () => Set<string>;
  overrides?: Record<string, unknown>;
}): Promise<{ gateway: HfutGateway; base: string }> {
  const config = loadConfig({
    dataDir: options.dir,
    port: 0,
    webvpnBase: `http://127.0.0.1:${options.upstreamPort}/v1`,
    adminToken: 'test-admin-token',
    maxConcurrency: 1,
    max429Retries: 2,
    max503Retries: 1,
    retryBaseDelayMs: 20,
    maxRetryDelayMs: 200,
    loginTimeoutMs: 1000,
    loginCooldownMs: 0,
    ticketCacheMs: 0,
    ticketProbeTimeoutMs: 2000,
    verbose: false,
    ...options.overrides,
  } as Partial<GatewayConfig>);
  const gateway = new HfutGateway(config, {
    ...(options.login ? { login: options.login } : {}),
    ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
    ...(options.peerOf ? { peerOf: options.peerOf } : {}),
    ...(options.ownOf ? { ownAddresses: options.ownOf } : {}),
  });
  const address = await gateway.start();
  return { gateway, base: `http://127.0.0.1:${address.port}` };
}

export function setTicket(gateway: HfutGateway, value: string): void {
  gateway.cookieStore.setHeader(`${COOKIE_NAME}=${value}`);
}
