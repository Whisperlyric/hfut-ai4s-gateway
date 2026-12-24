import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };

export const APP_NAME = pkg.name;
export const APP_VERSION = pkg.version;

export interface GatewayConfig {
  host: string;
  port: number;
  webvpnBase: string;
  webvpnLoginUrl: string;
  cookieName: string;
  cookieFile: string;
  browserProfileDir: string;
  browserExecutable: string | undefined;
  /** 0 picks a free port for every login. */
  cdpPort: number;
  loginTimeoutMs: number;
  loginCooldownMs: number;
  /** How long a successful ticket check is reused before the ticket is checked again. */
  ticketCacheMs: number;
  ticketProbeTimeoutMs: number;
  maxConcurrency: number;
  max429Retries: number;
  max503Retries: number;
  retryBaseDelayMs: number;
  maxRetryDelayMs: number;
  connectTimeoutMs: number;
  adminToken: string;
  adminTokenFile: string;
  dataDir: string;
  maxBodyBytes: number;
  verbose: boolean;
}

export const DEFAULT_WEBVPN_BASE =
  'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a013d2746126022a5bc7fec802/v1';
export const DEFAULT_WEBVPN_LOGIN_URL = 'https://webvpn.hfut.edu.cn/login?cas_login=true';
export const DEFAULT_COOKIE_NAME = 'wengine_vpn_ticketwebvpn_hfut_edu_cn';

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

export function defaultDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, APP_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  }
  return path.join(os.homedir(), '.local', 'share', APP_NAME);
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function ensureAdminToken(file: string): string {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    // Create a new token below.
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(file, token + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows does not implement POSIX modes.
  }
  return token;
}

export function loadConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const dataDir = overrides.dataDir ?? env('HFUT_AI_DATA_DIR') ?? defaultDataDir();
  ensureDir(dataDir);

  const adminTokenFile = overrides.adminTokenFile ?? path.join(dataDir, 'admin-token.txt');
  const adminToken =
    overrides.adminToken ??
    env('HFUT_AI_ADMIN_TOKEN') ??
    ensureAdminToken(adminTokenFile);

  const maxConcurrency = Math.max(
    1,
    Math.min(8, overrides.maxConcurrency ?? parseIntEnv('HFUT_AI_MAX_CONCURRENCY', 1)),
  );

  return {
    host: '127.0.0.1',
    port: overrides.port ?? parseIntEnv('HFUT_AI_PORT', 8787),
    webvpnBase: overrides.webvpnBase ?? env('HFUT_AI_WEBVPN_BASE') ?? DEFAULT_WEBVPN_BASE,
    webvpnLoginUrl:
      overrides.webvpnLoginUrl ?? env('HFUT_AI_LOGIN_URL') ?? DEFAULT_WEBVPN_LOGIN_URL,
    cookieName: overrides.cookieName ?? env('HFUT_AI_COOKIE_NAME') ?? DEFAULT_COOKIE_NAME,
    cookieFile:
      overrides.cookieFile ?? env('HFUT_AI_COOKIE_FILE') ?? path.join(dataDir, 'webvpn-ticket.txt'),
    browserProfileDir:
      overrides.browserProfileDir ??
      env('HFUT_AI_BROWSER_PROFILE') ??
      path.join(dataDir, 'browser-profile'),
    browserExecutable: overrides.browserExecutable ?? env('HFUT_AI_BROWSER'),
    cdpPort: overrides.cdpPort ?? parseIntEnv('HFUT_AI_CDP_PORT', 0),
    loginTimeoutMs: overrides.loginTimeoutMs ?? parseIntEnv('HFUT_AI_LOGIN_TIMEOUT_MS', 180000),
    loginCooldownMs:
      overrides.loginCooldownMs ?? parseIntEnv('HFUT_AI_LOGIN_COOLDOWN_MS', 30000),
    ticketCacheMs: overrides.ticketCacheMs ?? 60000,
    ticketProbeTimeoutMs: overrides.ticketProbeTimeoutMs ?? 10000,
    maxConcurrency,
    max429Retries: overrides.max429Retries ?? parseIntEnv('HFUT_AI_429_RETRIES', 3),
    max503Retries: overrides.max503Retries ?? parseIntEnv('HFUT_AI_503_RETRIES', 2),
    retryBaseDelayMs: overrides.retryBaseDelayMs ?? parseIntEnv('HFUT_AI_RETRY_BASE_MS', 1000),
    maxRetryDelayMs: overrides.maxRetryDelayMs ?? parseIntEnv('HFUT_AI_RETRY_MAX_MS', 10000),
    connectTimeoutMs:
      overrides.connectTimeoutMs ?? parseIntEnv('HFUT_AI_CONNECT_TIMEOUT_MS', 15000),
    adminToken,
    adminTokenFile,
    dataDir,
    maxBodyBytes: overrides.maxBodyBytes ?? 64 * 1024 * 1024,
    verbose: overrides.verbose ?? env('HFUT_AI_LOG') !== '0',
  };
}
