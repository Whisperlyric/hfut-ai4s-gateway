import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { resolveConfig, type GatewayConfig } from './config.ts';

/** Package root: found relative to this file, wherever the command is invoked from. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The short command name; `hfut-ai4s-gateway` runs the same program. */
const COMMAND = 'hfut-ai4s';
const START_TIMEOUT_MS = 20000;

const USAGE = `${pkg.name} ${pkg.version} — 合工大 AI4S 平台的本地 OpenAI 兼容网关

用法：${COMMAND} <命令>

  start        在后台启动网关（不弹窗口）；没有登录态时自动打开浏览器登录
  menu         启动后留在窗口里，用按键菜单查看状态、启动/停止、重启、登录（start.cmd 用的是它）
  stop         停止后台网关
  restart      先停止，再启动
  status       运行状态、WebVPN ticket 是否有效、最近错误
  login        打开浏览器重新登录 WebVPN
    --fresh    先清空登录浏览器的 profile（换账号、登录态异常时用）
  autostart    登录 Windows 后自动在后台启动（不带参数时只显示状态）
    on | off | status
  help         这段说明
  version      版本

配置沿用环境变量 HFUT_AI_PORT、HFUT_AI_DATA_DIR 等，说明见 README。`;

interface Health {
  ok: boolean;
  name?: string;
  version?: string;
  pid?: number;
  startedAt?: string;
  cookie?: { hasCookie: boolean; ageMs: number | null; updatedAt: string | null };
  queue: { active: number; pending: number; limit: number };
  login: { pending: boolean; lastError: string | null; cooldownMs: number };
  lastError: string | null;
}

interface AdminStatus extends Health {
  ticketValid?: boolean | null;
}

/** What a command needs from its surroundings; tests replace all of it. */
export interface CliIo {
  print(line: string): void;
  config: GatewayConfig;
  /** Re-reads paths and the admin token: the gateway may have created them while starting. */
  reloadConfig?: () => GatewayConfig;
  /** Starts the server in the background; tests start it in-process instead. */
  launch?: (entry: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  /** Waits for one key press of the `menu`; tests feed a script. */
  readKey?: () => Promise<string>;
}

interface Options {
  body?: unknown;
  admin?: boolean;
  timeoutMs?: number;
}

interface Reply {
  status: number;
  json: any;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One request to the gateway; null when it could not be reached in time. */
async function call(io: CliIo, method: string, pathname: string, options: Options = {}): Promise<Reply | null> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  if (options.admin) headers['x-admin-token'] = io.config.adminToken;
  try {
    const response = await (io.fetchImpl ?? fetch)(
      `http://${io.config.host}:${io.config.port}${pathname}`,
      { method, headers, body, signal: AbortSignal.timeout(options.timeoutMs ?? 10000) },
    );
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON: the status code is all there is.
    }
    return { status: response.status, json };
  } catch {
    return null;
  }
}

function replyText(reply: Reply | null): string {
  if (!reply) return '网关没有响应';
  return reply.json?.error?.message ?? `HTTP ${reply.status}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

async function probe(io: CliIo): Promise<Health | null> {
  const reply = await call(io, 'GET', '/health', { timeoutMs: 3000 });
  return reply && reply.status === 200 && reply.json?.ok ? (reply.json as Health) : null;
}

/** Polls until `read` returns something, or the time is up. */
async function waitFor<T>(read: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

/** Versions from before the rename report no package name and lack the endpoints this CLI relies on. */
function isLegacy(health: Health): boolean {
  return health.name !== pkg.name;
}

function ticketText(hasCookie: boolean, valid: boolean | null, updatedAt: string | null): string {
  const saved = updatedAt ? `（保存于 ${formatTime(updatedAt)}）` : '';
  if (!hasCookie) return '未登录：还没有 ticket。';
  if (valid === true) return `ticket 有效${saved}。`;
  if (valid === false) {
    return `ticket 已过期：下一个请求会自动打开浏览器登录，也可以执行 ${COMMAND} login。`;
  }
  return `ticket 已保存${saved}，暂时无法校验。`;
}

function printLogTail(io: CliIo, lines: number): void {
  let tail: string[] = [];
  try {
    tail = fs.readFileSync(io.config.logFile, 'utf8').trimEnd().split('\n').slice(-lines);
  } catch {
    // No log yet: the gateway writes nothing before it owns its port.
  }
  if (tail.length === 0) io.print(`  （还没有日志文件 ${io.config.logFile}）`);
  for (const line of tail) io.print(`  ${line}`);
}

/** Whether something accepts connections on the gateway's port. */
function portBusy(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (busy: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** `src/index.ts` in a source checkout, `dist/index.js` in an installed package. */
export function serverEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fromSources = path.join(here, 'index.ts');
  return fs.existsSync(fromSources) ? fromSources : path.join(here, 'index.js');
}

/** Starts the server as a process of its own: no console window, and it outlives the closing terminal. */
function launchDetached(entry: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Says whether requests can go out right now, opening the browser for a sign-in when they cannot. */
async function readyCheck(io: CliIo, hint = true): Promise<number> {
  const base = `http://${io.config.host}:${io.config.port}`;
  const reply = await call(io, 'GET', '/admin/status?validate=1', {
    admin: true,
    timeoutMs: io.config.ticketProbeTimeoutMs + 10000,
  });
  if (!reply || reply.status !== 200) {
    io.print(`无法确认 WebVPN 登录状态（${replyText(reply)}）。`);
  } else {
    const status = reply.json as AdminStatus;
    const hasTicket = Boolean(status.cookie?.hasCookie);
    if (status.ticketValid === true) {
      io.print('WebVPN 已登录，可以直接使用。');
    } else if (status.ticketValid === false || !hasTicket) {
      const reason = status.ticketValid === false ? 'WebVPN ticket 已过期' : '还没有 WebVPN 登录态';
      const seconds = Math.round(io.config.loginTimeoutMs / 1000);
      io.print(`${reason}，正在打开浏览器，请在弹出的窗口里完成统一认证（最多等待 ${seconds} 秒）…`);
      const login = await call(io, 'POST', '/admin/login', {
        admin: true,
        body: {},
        timeoutMs: io.config.loginTimeoutMs + 30000,
      });
      io.print(login?.status === 200 ? 'WebVPN 登录完成。' : `登录没有完成：${replyText(login)}`);
    } else {
      io.print('已保存 WebVPN ticket，但暂时无法校验。WebVPN 不可达时，请求会等到网络恢复后自动登录。');
    }
  }
  io.print(`客户端 Base URL：${base}/v1`);
  if (hint) io.print(`查看状态：${COMMAND} status　停止：${COMMAND} stop`);
  return 0;
}

async function cmdStart(io: CliIo, options: { hint?: boolean } = {}): Promise<number> {
  let health = await probe(io);
  if (health && isLegacy(health)) {
    io.print(legacyNotice(io, '再执行 ' + COMMAND + ' start'));
    return 1;
  }
  const base = `http://${io.config.host}:${io.config.port}`;
  if (health) {
    io.print(`网关已经在后台运行（${base}，PID ${health.pid}）。`);
  } else {
    // Something else answers on the port: starting would only end in EADDRINUSE.
    if (await portBusy(io.config.host, io.config.port)) {
      io.print(`端口 ${io.config.port} 已被其他程序占用；可以用 HFUT_AI_PORT 换一个端口。`);
      return 1;
    }
    io.print('正在后台启动网关…');
    try {
      await (io.launch ?? launchDetached)(serverEntry());
    } catch (error) {
      io.print(`无法启动：${errorText(error)}`);
      return 1;
    }
    health = await waitFor(() => probe(io), START_TIMEOUT_MS);
    if (!health) {
      io.print('网关没有启动成功。最近的日志：');
      printLogTail(io, 15);
      return 1;
    }
    if (io.reloadConfig) io.config = io.reloadConfig();
    io.print(`网关已在后台启动（${base}，PID ${health.pid}）。`);
  }
  return readyCheck(io, options.hint ?? true);
}

async function cmdStop(io: CliIo, quietIfStopped = false): Promise<number> {
  const health = await probe(io);
  if (!health) {
    if (!quietIfStopped) io.print('网关没有在运行。');
    return 0;
  }
  if (isLegacy(health)) {
    io.print(legacyNotice(io, '再执行 ' + COMMAND + ' start'));
    return 1;
  }
  // The gateway may drop the connection on its way down, so a lost reply is not a failure here.
  await call(io, 'POST', '/admin/shutdown', { admin: true, timeoutMs: 5000 });
  const down = await waitFor(async () => (await probe(io) ? null : 'down'), 15000);
  if (down) {
    io.print('网关已停止。');
    return 0;
  }
  io.print(`网关没有按时退出（PID ${health.pid}），可以在任务管理器里结束它。`);
  return 1;
}

async function cmdStatus(io: CliIo, inMenu = false): Promise<number> {
  const health = await probe(io);
  if (!health) {
    // Inside the menu window the next key press is one away; on a command line it is not.
    io.print(inMenu ? '网关没有在运行。' : `网关没有在运行。启动：${COMMAND} start，或双击 start.cmd。`);
    return 1;
  }
  const config = io.config;
  const identity = [health.name ?? '改名前的旧版', health.version].filter(Boolean).join(' ');
  const detail = [
    health.pid ? `PID ${health.pid}` : null,
    health.startedAt ? `启动于 ${formatTime(health.startedAt)}` : null,
  ]
    .filter(Boolean)
    .join('，');
  io.print(`网关      ${identity}${detail ? `（${detail}）` : ''}`);
  io.print(`地址      http://${config.host}:${config.port}/v1`);
  io.print(`数据目录  ${config.dataDir}`);
  io.print(`日志      ${config.logFile}`);
  const hasTicket = Boolean(health.cookie?.hasCookie);
  const updatedAt = health.cookie?.updatedAt ?? null;
  if (isLegacy(health)) {
    // The old version has no endpoints to validate the ticket or report queue details.
    io.print(`WebVPN    ${ticketText(hasTicket, null, updatedAt)}`);
  } else {
    const reply = await call(io, 'GET', '/admin/status?validate=1', {
      admin: true,
      timeoutMs: config.ticketProbeTimeoutMs + 10000,
    });
    if (reply?.status === 200) {
      const status = reply.json as AdminStatus;
      io.print(`WebVPN    ${ticketText(hasTicket, status.ticketValid ?? null, updatedAt)}`);
      io.print(
        `队列      ${status.queue.active}/${status.queue.limit} 个请求进行中，${status.queue.pending} 个排队`,
      );
      if (status.login.cooldownMs > 0) {
        io.print(`登录冷却  剩余 ${Math.ceil(status.login.cooldownMs / 1000)} 秒`);
      }
      if (status.login.lastError) io.print(`最近一次登录失败  ${status.login.lastError}`);
    } else {
      io.print(`WebVPN    ${ticketText(hasTicket, null, updatedAt)}`);
      io.print(`管理接口不可用（${replyText(reply)}），以上是不含校验的基础状态。`);
    }
  }
  if (health.lastError) io.print(`最近错误  ${health.lastError}`);
  if (isLegacy(health)) io.print(legacyNotice(io, '再执行 ' + COMMAND + ' start', false));
  return 0;
}

async function cmdLogin(io: CliIo, fresh: boolean): Promise<number> {
  const health = await probe(io);
  if (!health) {
    io.print(`网关没有在运行。先执行 ${COMMAND} start，它会在需要时自动登录。`);
    return 1;
  }
  if (isLegacy(health)) {
    io.print(legacyNotice(io, '再执行 ' + COMMAND + ' login'));
    return 1;
  }
  const seconds = Math.round(io.config.loginTimeoutMs / 1000);
  if (fresh) io.print('将清空登录浏览器的 profile，这次需要重新输入账号密码。');
  io.print(`正在打开浏览器，请在弹出的窗口里完成统一认证（最多等待 ${seconds} 秒）…`);
  const reply = await call(io, 'POST', '/admin/login', {
    admin: true,
    body: fresh ? { fresh: true } : {},
    timeoutMs: io.config.loginTimeoutMs + 30000,
  });
  if (reply?.status !== 200) {
    io.print(`登录没有完成：${replyText(reply)}`);
    return 1;
  }
  io.print('WebVPN 登录完成。');
  return 0;
}

function startupShortcut(): string {
  const base = process.env.APPDATA;
  if (!base) throw new Error('APPDATA is not set');
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${pkg.name}.lnk`);
}

// Written as a script rather than one long -Command line so that paths with spaces stay intact.
const CREATE_SHORTCUT = `$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($env:HFUT_AI4S_LINK)
$shortcut.TargetPath = Join-Path $env:WINDIR 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $env:HFUT_AI4S_SCRIPT + '" -Root "' + $env:HFUT_AI4S_ROOT + '" -Entry "' + $env:HFUT_AI4S_ENTRY + '" -Node "' + $env:HFUT_AI4S_NODE + '"'
$shortcut.WorkingDirectory = $env:HFUT_AI4S_ROOT
$shortcut.WindowStyle = 7
$shortcut.Description = 'HFUT AI4S local gateway'
$shortcut.Save()`;

function writeStartupShortcut(link: string): void {
  const encoded = Buffer.from(CREATE_SHORTCUT, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    env: {
      ...process.env,
      HFUT_AI4S_LINK: link,
      HFUT_AI4S_SCRIPT: path.join(ROOT, 'scripts', 'start-hidden.ps1'),
      HFUT_AI4S_ROOT: ROOT,
      HFUT_AI4S_ENTRY: serverEntry(),
      HFUT_AI4S_NODE: process.execPath,
    },
    stdio: 'pipe',
    windowsHide: true,
  });
  if (result.status !== 0 || !fs.existsSync(link)) {
    throw new Error(String(result.stderr || result.stdout || `powershell exited with code ${result.status}`).trim());
  }
}

async function cmdAutostart(io: CliIo, action: string): Promise<number> {
  if (!['on', 'off', 'status'].includes(action)) {
    io.print(`autostart 后面跟 on、off 或 status，收到的是「${action}」。`);
    return 1;
  }
  if (process.platform !== 'win32') {
    io.print('登录自启目前只支持 Windows。macOS / Linux 可以用 launchd 或 systemd 用户服务运行 node src/index.ts。');
    return 1;
  }
  const link = startupShortcut();
  if (action === 'status') {
    io.print(fs.existsSync(link) ? `已开启：${link}` : '未开启。');
    return 0;
  }
  if (action === 'off') {
    if (!fs.existsSync(link)) {
      io.print('本来就没有开启登录自启。');
      return 0;
    }
    fs.rmSync(link);
    io.print('已取消登录自启。');
    return 0;
  }
  try {
    writeStartupShortcut(link);
  } catch (error) {
    io.print(`设置失败：${errorText(error)}`);
    return 1;
  }
  io.print('已开启：登录 Windows 后在后台静默启动网关。');
  io.print(`快捷方式：${link}`);
  return 0;
}

/** Letter, digit alternative and label. The digits keep the menu usable under a Chinese input method. */
const MENU_ITEMS: [letter: string, digit: string, label: string][] = [
  ['s', '1', '查看状态'],
  ['t', '2', '启动 / 停止'],
  ['r', '3', '重启'],
  ['l', '4', '重新登录 WebVPN'],
  ['q', '5', '关闭窗口（网关继续在后台运行）'],
];

/** Lines that arrived together on a piped stdin; consumed one key at a time. */
const typedAhead: string[] = [];

/**
 * Waits for one key: a single character from a terminal in raw mode, or a whole
 * line when input is piped. Arrow and function keys arrive as escape sequences
 * in a terminal and are not menu input.
 */
export function readKey(input: NodeJS.ReadableStream & { isTTY?: boolean }, raw: boolean): Promise<string> {
  if (typedAhead.length > 0) return Promise.resolve(typedAhead.shift() as string);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (key: string): void => {
      if (settled) return;
      settled = true;
      input.off('data', onData);
      input.off('end', onEnd);
      resolve(key);
    };
    const onData = (chunk: string | Buffer): void => {
      const text = String(chunk);
      if (raw) {
        if (!(text.length > 1 && text.startsWith('\u001b'))) finish(text.toLowerCase());
        return;
      }
      const lines = text.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
      if (lines.length === 0) return;
      typedAhead.push(...lines);
      finish(typedAhead.shift() as string);
    };
    const onEnd = (): void => finish('q');
    input.on('data', onData);
    input.once('end', onEnd);
    if (raw) (input as typeof process.stdin).setRawMode?.(true);
    input.resume();
  });
}

function readKeyFromTerminal(): Promise<string> {
  const wasRaw = process.stdin.isTTY === true;
  return readKey(process.stdin, wasRaw).finally(() => {
    if (wasRaw) process.stdin.setRawMode(false);
    if (typedAhead.length === 0) process.stdin.pause();
  });
}

/**
 * The window a double-click on `start.cmd` leaves open. The gateway itself runs
 * in the background; this loop is where it can be checked, stopped or signed in
 * again by people who never open a terminal.
 */
async function cmdMenu(io: CliIo): Promise<number> {
  const readKey = io.readKey ?? readKeyFromTerminal;
  await cmdStart(io, { hint: false });
  for (;;) {
    const health = await probe(io);
    const state = health ? `运行中，PID ${health.pid ?? '?'}` : '未运行';
    io.print('');
    io.print(`──────── 网关控制：${state} ────────`);
    for (const [letter, digit, label] of MENU_ITEMS) {
      io.print(`  ${letter.toUpperCase()} / ${digit}  ${label}`);
    }
    io.print('按对应的键（无需回车）：');
    const key = await readKey();
    const choice = MENU_ITEMS.find(([letter, digit]) => key === letter || key === digit);
    if (!choice && key !== '\u0003' && key !== '\u001b') {
      io.print(`没有“${key}”对应的操作。`);
      continue;
    }
    io.print('');
    switch (choice?.[0]) {
      case 's':
        await cmdStatus(io, true);
        break;
      case 't':
        // A toggle: from either state this key gets the gateway to the other one.
        if (health) await cmdStop(io);
        else await cmdStart(io, { hint: false });
        break;
      case 'r':
        if ((await cmdStop(io, true)) === 0) await cmdStart(io, { hint: false });
        break;
      case 'l':
        await cmdLogin(io, false);
        break;
      default:
        io.print(health ? '窗口关闭后网关继续在后台运行。' : '网关没有在运行。');
        return 0;
    }
  }
}

function legacyNotice(io: CliIo, next: string, commandUnsupported = true): string {
  const ability = commandUnsupported ? '（这条命令它还不支持）' : '';
  return `端口 ${io.config.port} 上运行的是改名前的旧版网关${ability}。请先在它的窗口里按 Ctrl+C 停止，${next}。`;
}

/** Runs one command; the return value is the process exit code. Reads configuration, never writes it. */
export async function main(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const print = io.print ?? ((line: string) => console.log(line));
  // Moving or creating the data directory is the server's job, once it owns its port.
  const context: CliIo = {
    print,
    config: io.config ?? resolveConfig(),
    reloadConfig: io.config ? undefined : () => resolveConfig(),
    launch: io.launch,
    fetchImpl: io.fetchImpl,
    readKey: io.readKey,
  };

  const [command = 'help', ...rest] = argv;
  const flags = rest.filter((arg) => arg.startsWith('-'));
  const args = rest.filter((arg) => !arg.startsWith('-'));
  const wrongArguments =
    command === 'autostart'
      ? args.length > 1 || flags.length > 0
      : args.length > 0 || (command === 'login' ? flags.some((flag) => flag !== '--fresh') : flags.length > 0);
  if (wrongArguments) {
    print(`无法识别的参数：${[...args, ...flags].join(' ')}`);
    print('');
    print(USAGE);
    return 1;
  }

  switch (command) {
    case 'start':
      return cmdStart(context);
    case 'menu':
      return cmdMenu(context);
    case 'stop':
      return cmdStop(context);
    case 'restart': {
      const code = await cmdStop(context, true);
      return code === 0 ? cmdStart(context) : code;
    }
    case 'status':
      return cmdStatus(context);
    case 'login':
      return cmdLogin(context, flags.includes('--fresh'));
    case 'autostart':
      return cmdAutostart(context, args[0] ?? 'status');
    case 'help':
    case '--help':
    case '-h':
      print(USAGE);
      return 0;
    case 'version':
    case '--version':
    case '-V':
      print(`${pkg.name} ${pkg.version}`);
      return 0;
    default:
      print(`未知命令：${command}`);
      print('');
      print(USAGE);
      return 1;
  }
}
