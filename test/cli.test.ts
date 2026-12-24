import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { loadConfig, type GatewayConfig } from '../src/config.ts';
import type { HfutGateway } from '../src/gateway.ts';
import {
  COOKIE_NAME,
  closeServer,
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
