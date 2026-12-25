import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import stream from 'node:stream';
import { main, readKey } from '../src/cli.ts';
import { loadConfig, type GatewayConfig } from '../src/config.ts';
import type { HfutGateway } from '../src/gateway.ts';
import {
  COOKIE_NAME,
  chatBody,
  closeServer,
  completion,
  listen,
  loginStub,
  removeDir,
  setTicket,
  startGateway,
  startMockWebvpn,
  tempDir,
} from './helpers.ts';

type Started = Awaited<ReturnType<typeof startGateway>>;

function collector(): { lines: string[]; print(line: string): void } {
  const lines: string[] = [];
  return { lines, print: (line) => lines.push(line) };
}

const text = (out: ReturnType<typeof collector>): string => out.lines.join('\n');

/** A port that was free a moment ago; good enough for a test that closes it right away. */
async function freePort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

/** The CLI talks to the port in its config, so the test gateway has to listen on a known one. */
function unusedConfig(dir: string): GatewayConfig {
  return loadConfig({ dataDir: dir, port: 0 } as Partial<GatewayConfig>);
}

async function startOnKnownPort(
  dir: string,
  upstreamPort: number,
  options: { login?: Parameters<typeof startGateway>[0]['login']; onShutdown?: () => void } = {},
): Promise<Started> {
  const port = await freePort();
  return startGateway({ ...options, dir, upstreamPort, overrides: { port } });
}

test('status reports a gateway that is not running', async () => {
  const dir = tempDir();
  try {
    const out = collector();
    const port = await freePort();
    const config = loadConfig({ dataDir: dir, port } as Partial<GatewayConfig>);
    assert.equal(await main(['status'], { ...out, config }), 1);
    assert.match(text(out), /没有在运行/);
    assert.doesNotMatch(text(out), /旧版/);
  } finally {
    removeDir(dir);
  }
});

test('status describes a running gateway and stop ends it', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startOnKnownPort(dir, upstream.port, {
      onShutdown: () => void gw?.gateway.stop(),
    });
    setTicket(gw.gateway, 't1');
    const base = gw.base;
    const config = gw.gateway.config;

    const status = collector();
    assert.equal(await main(['status'], { ...status, config }), 0, text(status));
    assert.match(text(status), /网关\s+hfut-ai4s-gateway \d+\.\d+\.\d+（PID \d+，启动于 \d{4}\/\d+\/\d+ \d+:\d+:\d+）/);
    assert.match(text(status), new RegExp(`地址\\s+${base}/v1`));
    assert.match(text(status), /WebVPN\s+ticket 有效（保存于 /);
    assert.match(text(status), /队列\s+0\/1 个请求进行中，0 个排队/);
    assert.doesNotMatch(text(status), /旧版|最近错误/, 'a healthy gateway has nothing to warn about');

    const stopped = collector();
    assert.equal(await main(['stop'], { ...stopped, config }), 0, text(stopped));
    assert.match(text(stopped), /已停止/);
    assert.equal(
      await fetch(`${base}/health`).then(
        () => 'up',
        () => 'down',
      ),
      'down',
    );

    const again = collector();
    assert.equal(await main(['stop'], { ...again, config }), 0);
    assert.match(text(again), /没有在运行/);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('commands explain a gateway from before the rename instead of acting on it', async () => {
  const dir = tempDir();
  // The old version answered /health without a package name and has no shutdown or login endpoints.
  const legacy = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cookie: { hasCookie: true } }));
  });
  let launched = 0;
  try {
    const port = await listen(legacy);
    const config = loadConfig({ dataDir: dir, port } as Partial<GatewayConfig>);
    const launch = async (): Promise<void> => {
      launched += 1;
    };

    for (const command of ['start', 'stop', 'restart', 'login']) {
      const out = collector();
      assert.equal(await main([command], { ...out, config, launch }), 1, command);
      assert.match(text(out), /改名前的旧版网关.*Ctrl\+C/, command);
    }
    assert.equal(launched, 0, 'nothing is started next to the old gateway');

    const status = collector();
    assert.equal(await main(['status'], { ...status, config }), 0);
    assert.match(text(status), /^网关\s+改名前的旧版$/m, 'no PID or version to show for the old version');
    assert.match(text(status), /ticket 已保存/);
    assert.match(text(status), /改名前的旧版网关。请先在它的窗口里按 Ctrl\+C/);
  } finally {
    await closeServer(legacy);
    removeDir(dir);
  }
});

test('login without a running gateway says so', async () => {
  const dir = tempDir();
  try {
    const out = collector();
    assert.equal(await main(['login'], { ...out, config: unusedConfig(dir) }), 1);
    assert.match(text(out), /先执行 hfut-ai4s start/);
  } finally {
    removeDir(dir);
  }
});

test('start launches the gateway and signs in when there is no ticket', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  // TypeScript cannot see the assignment inside `launch`, which runs before the login stub.
  const started = (): Started | null => gw;
  const running = (): HfutGateway => {
    assert.ok(gw, 'the gateway was started');
    return gw.gateway;
  };
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=new`);
    const login = loginStub(() => setTicket(running(), 'new'));
    const port = await freePort();
    let launched = 0;
    const launch = async (): Promise<void> => {
      launched += 1;
      gw = await startGateway({
        dir,
        upstreamPort: upstream.port,
        login,
        overrides: { port, adminToken: 'test-admin-token', ticketProbeTimeoutMs: 2000, loginTimeoutMs: 1000 },
      });
    };
    const config = loadConfig({
      dataDir: dir,
      port,
      webvpnBase: `http://127.0.0.1:${upstream.port}/v1`,
      adminToken: 'test-admin-token',
      ticketProbeTimeoutMs: 2000,
      loginTimeoutMs: 1000,
      verbose: false,
    } as Partial<GatewayConfig>);

    const first = collector();
    assert.equal(await main(['start'], { ...first, config, launch }), 0, text(first));
    assert.equal(launched, 1);
    assert.equal(login.calls, 1);
    assert.match(text(first), /已在后台启动（http:\/\/127\.0\.0\.1:\d+，PID \d+）。/);
    assert.match(text(first), /还没有 WebVPN 登录态，正在打开浏览器/);
    assert.match(text(first), /WebVPN 登录完成。/);
    assert.match(text(first), /客户端 Base URL：http:\/\/127\.0\.0\.1:\d+\/v1/);

    // A second start finds it running and signs in nowhere.
    const second = collector();
    assert.equal(await main(['start'], { ...second, config, launch }), 0, text(second));
    assert.equal(launched, 1);
    assert.equal(login.calls, 1);
    assert.match(text(second), /已经在后台运行/);
    assert.match(text(second), /WebVPN 已登录，可以直接使用。/);
  } finally {
    await started()?.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('start renews an expired ticket before reporting ready', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gateway: HfutGateway | null = null;
  let gw: Started | null = null;
  try {
    // Only the renewed ticket is accepted, so the stored one is stale from the start.
    upstream.validTickets.add(`${COOKIE_NAME}=renewed`);
    const login = loginStub(() => {
      assert.ok(gateway);
      setTicket(gateway, 'renewed');
    });
    gw = await startOnKnownPort(dir, upstream.port, { login });
    gateway = gw.gateway;
    setTicket(gateway, 'stale');

    const out = collector();
    const launch = async (): Promise<void> => assert.fail('the gateway is already running');
    assert.equal(await main(['start'], { ...out, config: gateway.config, launch }), 0, text(out));
    assert.equal(login.calls, 1);
    assert.match(text(out), /已经在后台运行/);
    assert.match(text(out), /WebVPN ticket 已过期，正在打开浏览器/);
    assert.match(text(out), /WebVPN 登录完成。/);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('start refuses a port that another program holds', async () => {
  const dir = tempDir();
  const squatter = http.createServer((_req, res) => res.end('not the gateway'));
  try {
    const port = await listen(squatter);
    const out = collector();
    let launched = 0;
    const code = await main(['start'], {
      ...out,
      config: loadConfig({ dataDir: dir, port } as Partial<GatewayConfig>),
      launch: async () => {
        launched += 1;
      },
    });
    assert.equal(code, 1);
    assert.equal(launched, 0, 'nothing is started into a port conflict');
    assert.match(text(out), new RegExp(`端口 ${port} 已被其他程序占用；可以用 HFUT_AI_PORT 换一个端口。`));
  } finally {
    await closeServer(squatter);
    removeDir(dir);
  }
});

/** The CLI's view of a gateway that `startGateway` starts on `port` against the mock WebVPN. */
function launchConfig(dir: string, port: number, upstreamPort: number): GatewayConfig {
  return loadConfig({
    dataDir: dir,
    port,
    webvpnBase: `http://127.0.0.1:${upstreamPort}/v1`,
    adminToken: 'test-admin-token',
    ticketProbeTimeoutMs: 2000,
    loginTimeoutMs: 1000,
    verbose: false,
  } as Partial<GatewayConfig>);
}

test('menu starts a stopped gateway, then acts on single key presses', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=new`);
    // TypeScript cannot see the assignment inside `launch`, which runs before the login stub.
    const running = (): HfutGateway => {
      assert.ok(gw, 'the gateway was started');
      return gw.gateway;
    };
    // The same for the whole started gateway: the outer scope sees `null` for a
    // variable only a closure assigns to, so reading it here avoids that narrowing.
    const started = (): Started => {
      assert.ok(gw, 'the gateway was started');
      return gw;
    };
    const login = loginStub(() => setTicket(running(), 'new'));
    const port = await freePort();
    let launched = 0;
    const launch = async (): Promise<void> => {
      launched += 1;
      gw = await startGateway({ dir, upstreamPort: upstream.port, login, overrides: { port } });
    };
    const keys = ['x', 's', 'p', 'q', 't'];
    let pressed = 0;
    let opened: string[] = [];

    const out = collector();
    const code = await main(['menu'], {
      ...out,
      config: launchConfig(dir, port, upstream.port),
      launch,
      readKey: async () => keys[pressed++] ?? 'q',
      open: async (url) => {
        opened.push(url);
      },
    });
    assert.equal(code, 0, text(out));
    assert.equal(launched, 1, 'the gateway is started once, on entering the menu');
    assert.equal(pressed, 4, 'the menu closes on Q and reads no further');
    assert.match(text(out), /后台启动（http:\/\/127\.0\.0\.1:\d+，PID \d+）。/);
    assert.match(text(out), /WebVPN 登录完成。/);
    assert.doesNotMatch(text(out), /hfut-ai4s status/, 'the window is the interface here, not a command to type');
    assert.match(text(out), /──────── 网关控制：运行中，PID \d+ ────────/);
    assert.match(
      text(out),
      / {2}S \/ 1 {2}查看状态\n {2}T \/ 2 {2}启动 \/ 停止\n {2}R \/ 3 {2}重启\n {2}L \/ 4 {2}重新登录 WebVPN\n {2}P \/ 5 {2}打开状态页\n {2}Q \/ 6 {2}关闭窗口（网关继续在后台运行）/,
    );
    assert.match(text(out), /没有“x”对应的操作。/);
    assert.match(text(out), /WebVPN\s+ticket 有效/, 'S shows the status');
    assert.ok(gw, 'the gateway was started');
    assert.deepEqual(opened, [`${started().base}/`], 'P opens the status page of the gateway it shows');
    assert.match(text(out), /窗口关闭后网关继续在后台运行。/);
  } finally {
    await startedGateway(gw);
    await upstream.close();
    removeDir(dir);
  }
});

test('menu stops a running gateway with T and shows it as stopped', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startOnKnownPort(dir, upstream.port, { onShutdown: () => void gw?.gateway.stop() });
    setTicket(gw.gateway, 't1');
    const { base, config } = { base: gw.base, config: gw.gateway.config };
    const keys = ['2', '1', 'q'];
    let pressed = 0;

    const out = collector();
    const code = await main(['menu'], { ...out, config, readKey: async () => keys[pressed++] ?? 'q' });
    assert.equal(code, 0, text(out));
    assert.doesNotMatch(text(out), /后台启动/, 'a running gateway is left alone on entering the menu');
    assert.match(text(out), /网关已停止。/, 'the digit works like the letter');
    assert.match(text(out), /──────── 网关控制：未运行 ────────\n {2}S \/ 1/, 'the menu offers the next action');
    assert.doesNotMatch(text(out), /hfut-ai4s start/, 'the window is the interface here, not a command to type');
    assert.match(text(out), /网关没有在运行。/);
    assert.equal(await fetch(`${base}/health`).then(() => 'up', () => 'down'), 'down');
  } finally {
    await startedGateway(gw);
    await upstream.close();
    removeDir(dir);
  }
});

test('menu quits on Ctrl+C without touching the gateway', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startOnKnownPort(dir, upstream.port);
    setTicket(gw.gateway, 't1');
    const { base, config } = { base: gw.base, config: gw.gateway.config };
    const out = collector();
    const code = await main(['menu'], { ...out, config, readKey: async () => '\u0003' });
    assert.equal(code, 0, text(out));
    assert.match(text(out), /窗口关闭后网关继续在后台运行。/);
    assert.equal(await fetch(`${base}/health`).then(() => 'up', () => 'down'), 'up');
  } finally {
    await startedGateway(gw);
    await upstream.close();
    removeDir(dir);
  }
});

function startedGateway(gw: Started | null): Promise<void> {
  return gw ? gw.gateway.stop() : Promise.resolve();
}

test('login --fresh clears the browser profile through the CLI', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gateway: HfutGateway | null = null;
  let gw: Started | null = null;
  try {
    const login = loginStub(() => {
      assert.ok(gateway);
      setTicket(gateway, 'fresh');
    });
    gw = await startOnKnownPort(dir, upstream.port, { login });
    gateway = gw.gateway;
    const profile = gateway.config.browserProfileDir;
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });

    const plain = collector();
    assert.equal(await main(['login'], { ...plain, config: gateway.config }), 0, text(plain));
    assert.equal(fs.existsSync(path.join(profile, 'Default')), true, 'a plain login keeps the profile');
    assert.doesNotMatch(text(plain), /清空/);

    const fresh = collector();
    assert.equal(await main(['login', '--fresh'], { ...fresh, config: gateway.config }), 0, text(fresh));
    assert.equal(fs.existsSync(profile), false);
    assert.equal(login.calls, 2);
    assert.match(text(fresh), /清空登录浏览器的 profile/);
    assert.match(text(fresh), /WebVPN 登录完成。/);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('logout clears the ticket and browser profile, with or without a running gateway', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  const seed = (config: GatewayConfig): void => {
    fs.mkdirSync(path.dirname(config.cookieFile), { recursive: true });
    fs.writeFileSync(config.cookieFile, `${COOKIE_NAME}=t0`);
    fs.mkdirSync(config.browserProfileDir, { recursive: true });
    fs.writeFileSync(path.join(config.browserProfileDir, 'Cookies'), 'session');
  };
  try {
    const stopped = unusedConfig(dir);
    seed(stopped);
    const offline = collector();
    assert.equal(await main(['logout'], { ...offline, config: stopped }), 0, text(offline));
    assert.equal(fs.existsSync(stopped.cookieFile), false);
    assert.equal(fs.existsSync(stopped.browserProfileDir), false);
    assert.match(text(offline), /已退出登录/);
    assert.doesNotMatch(text(offline), /网关仍在运行/);

    gw = await startOnKnownPort(dir, upstream.port);
    seed(gw.gateway.config);
    const online = collector();
    assert.equal(await main(['logout'], { ...online, config: gw.gateway.config }), 0, text(online));
    assert.equal(fs.existsSync(gw.gateway.config.cookieFile), false);
    assert.equal(fs.existsSync(gw.gateway.config.browserProfileDir), false);
    assert.match(text(online), /已退出登录/);
    assert.match(text(online), /网关仍在运行/);
    const health = await (await fetch(`${gw.base}/health`)).json();
    assert.equal(health.cookie.hasCookie, false);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('unknown commands and arguments are rejected with the usage text', async () => {
  const dir = tempDir();
  try {
    const config = unusedConfig(dir);

    const unknown = collector();
    assert.equal(await main(['frobnicate'], { ...unknown, config }), 1);
    assert.match(text(unknown), /未知命令：frobnicate/);
    assert.match(text(unknown), /用法：hfut-ai4s <命令>/);

    const stray = collector();
    assert.equal(await main(['status', '--fresh'], { ...stray, config }), 1);
    assert.match(text(stray), /无法识别的参数：--fresh/);

    const strayAutostart = collector();
    assert.equal(await main(['autostart', 'on', 'off'], { ...strayAutostart, config }), 1);
    assert.match(text(strayAutostart), /无法识别的参数/);

    const help = collector();
    assert.equal(await main([], { ...help, config }), 0);
    assert.match(text(help), /用法：hfut-ai4s <命令>/);

    const version = collector();
    assert.equal(await main(['--version'], { ...version, config }), 0);
    assert.match(text(version), /^hfut-ai4s-gateway \d+\.\d+\.\d+$/);
  } finally {
    removeDir(dir);
  }
});

test('autostart refuses anything but on, off and status without touching the Startup folder', async () => {
  const dir = tempDir();
  const startup = path.join(
    process.env.APPDATA ?? '',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'hfut-ai4s-gateway.lnk',
  );
  const before = fs.existsSync(startup);
  try {
    const out = collector();
    assert.equal(await main(['autostart', 'maybe'], { ...out, config: unusedConfig(dir) }), 1);
    assert.match(text(out), /收到的是「maybe」/);
    assert.equal(fs.existsSync(startup), before, 'a refused command changes nothing');
  } finally {
    removeDir(dir);
  }
});

test('status lists what the gateway has been asked and how it went', async () => {
  const dir = tempDir();
  let limited = false;
  const json = { 'Content-Type': 'application/json' };
  const upstream = await startMockWebvpn((req, res) => {
    if (limited && req.headers.authorization) {
      limited = false;
      res.writeHead(429, { ...json, 'Retry-After': '0' });
      res.end('{}');
      return;
    }
    if (req.headers.authorization === 'Bearer bad') {
      res.writeHead(401, { ...json });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }
    res.writeHead(200, { ...json });
    res.end(completion('ok'));
  });
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startOnKnownPort(dir, upstream.port);
    setTicket(gw.gateway, 't1');
    const chat = (key: string): Promise<Response> =>
      fetch(`${gw?.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...json, Authorization: `Bearer ${key}` },
        body: chatBody(false),
      });
    limited = true;
    assert.equal((await chat('good')).status, 200);
    assert.equal((await chat('bad')).status, 401);

    const out = collector();
    assert.equal(await main(['status'], { ...out, config: gw.gateway.config }), 0, text(out));
    assert.match(text(out), /请求\s+启动以来 2 个：成功 1，客户端错误 1，失败 0/);
    assert.match(text(out), /限流\s+上游返回 429 共 1 次，均已自动重试/);
    assert.match(
      text(out),
      /最近请求\s+\d{2}:\d{2}:\d{2} POST \/v1\/chat\/completions → 401，\d+ 毫秒\n最近请求\s+\d{2}:\d{2}:\d{2} POST \/v1\/chat\/completions → 200，[\d.]+ (?:毫秒|秒)/,
      'the latest first',
    );
    assert.doesNotMatch(text(out), /Bearer|最近错误/, 'keys stay out of the status, and a bad key is the client doing');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('panel opens the status page of the running gateway, and says when there is none', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  const opened: string[] = [];
  const open = async (url: string): Promise<void> => {
    opened.push(url);
  };
  try {
    const away = collector();
    assert.equal(await main(['panel'], { ...away, open, config: unusedConfig(dir) }), 1);
    assert.match(text(away), /没有在运行/);
    assert.deepEqual(opened, [], 'there is nothing to show');

    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startOnKnownPort(dir, upstream.port);
    const out = collector();
    assert.equal(await main(['panel'], { ...out, open, config: gw.gateway.config }), 0, text(out));
    assert.deepEqual(opened, [`${gw.base}/`]);
    assert.match(text(out), new RegExp(`状态页：${gw.base}/`));

    const noBrowser = collector();
    assert.equal(
      await main(['panel'], { ...noBrowser, config: gw.gateway.config, open: async () => { throw new Error('xdg-open: ENOENT'); } }),
      1,
    );
    assert.match(text(noBrowser), /状态页：.*\n.*无法自动打开浏览器：xdg-open: ENOENT/, 'the address is printed before the attempt');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a configuration the gateway refuses is reported, whatever the command', async () => {
  const names = ['HFUT_AI_HOST', 'HFUT_AI_CLIENT_KEY', 'HFUT_AI_DATA_DIR'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.HFUT_AI_HOST = '0.0.0.0';
  delete process.env.HFUT_AI_CLIENT_KEY;
  delete process.env.HFUT_AI_DATA_DIR;
  try {
    const out = collector();
    assert.equal(await main(['status'], out), 1);
    assert.match(text(out), /配置有误：.*HFUT_AI_CLIENT_KEY/);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// `readKey` keeps its own queue of lines that arrived together, so the tests take turns with it.
test('readKey takes single keys from a terminal and ignores escape sequences', { concurrency: false }, async () => {
  const input = new stream.PassThrough() as stream.PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  let raw = false;
  input.setRawMode = (mode: boolean): typeof input => {
    raw = mode;
    return input;
  };

  const first = readKey(input, true);
  assert.equal(raw, true, 'the terminal is put into raw mode while waiting');
  input.write('\u001b[A');
  input.write('S');
  assert.equal(await first, 's', 'the arrow key is dropped and the letter comes back in lower case');

  const second = readKey(input, true);
  input.write('\u0003');
  assert.equal(await second, '\u0003', 'Ctrl+C reaches the menu as a key of its own');
  input.end();
});

test('readKey takes lines from a piped input, one per call, and ends on EOF', { concurrency: false }, async () => {
  const input = new stream.PassThrough();

  const first = readKey(input, false);
  input.write('x\r\nS\n');
  assert.equal(await first, 'x');
  assert.equal(await readKey(input, false), 's', 'the second line that arrived earlier is not lost');

  const last = readKey(input, false);
  input.end();
  assert.equal(await last, 'q', 'a closed input closes the menu');
});
