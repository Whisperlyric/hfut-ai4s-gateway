import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { HfutGateway } from '../src/gateway.ts';
import { KNOWN_MODELS } from '../src/models-cache.ts';
import { isLoopbackAddress, ownAddresses } from '../src/util.ts';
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

const json = { 'Content-Type': 'application/json' };

type Started = Awaited<ReturnType<typeof startGateway>>;

const LAN_KEY = 'lan-test-key-0123456789';
const ADMIN = { 'x-admin-token': 'test-admin-token' };

/** One request with whatever Host header a browser or a client would send; `fetch` refuses to set one. */
function rawRequest(
  url: URL,
  options: { path: string; headers?: http.OutgoingHttpHeaders; method?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: Number(url.port), method: options.method ?? 'GET', path: options.path, headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const modelIds = (response: Response): Promise<string[]> =>
  response.json().then((body: any) => body.data.map((entry: any) => entry.id));

test('rejects non-loopback Host headers', async () => {
  const dir = tempDir();
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    gw = await startGateway({ dir, upstreamPort: 1 });
    const url = new URL(gw.base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: url.hostname,
          port: Number(url.port),
          path: '/health',
          method: 'GET',
          headers: { Host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    if (gw) await gw.gateway.stop();
    removeDir(dir);
  }
});

test('proxies /v1/models with the stored ticket and the client API key', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn((_req, res) => {
    res.writeHead(200, { ...json });
    res.end(JSON.stringify({ data: [{ id: 'DeepSeek-V4.1-Flash' }, { id: 'GLM-5.3' }] }));
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=ticket-1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    setTicket(gw.gateway, 'ticket-1');

    const response = await fetch(`${gw.base}/v1/models`, { headers: { Authorization: 'Bearer test-key' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.length, 2);

    const forwarded = upstream.requests.find((r) => r.headers.authorization === 'Bearer test-key');
    assert.ok(forwarded, 'the API key reaches the platform');
    assert.equal(forwarded.url, '/v1/models');
    assert.equal(forwarded.headers.cookie, `${COOKIE_NAME}=ticket-1`);
    assert.match(String(forwarded.headers['user-agent']), /Mozilla\/5\.0/);
    assert.ok(forwarded.headers.origin, 'the WebVPN sees an Origin header');
    assert.equal(forwarded.headers['x-admin-token'], undefined);

    // The pre-flight check reaches the platform without the client's API key.
    const probes = upstream.requests.filter((r) => r.url === '/v1/models' && !r.headers.authorization);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].headers.cookie, `${COOKIE_NAME}=ticket-1`);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a ticket the WebVPN rejects is replaced by a login before the request is sent', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gateway: HfutGateway | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=new`);
    const login = loginStub(async () => setTicket(gateway as HfutGateway, 'new'));
    const gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    gateway = gw.gateway;
    setTicket(gateway, 'old');

    // A chat request: listing models is served from the cache instead and never opens a browser.
    const response = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer test-key' },
      body: chatBody(false),
    });
    assert.equal(response.status, 200);
    assert.equal(login.calls, 1);

    const withKey = upstream.requests.filter((r) => r.headers.authorization);
    assert.equal(withKey.length, 1, 'the real request is sent exactly once');
    assert.equal(withKey[0].headers.cookie, `${COOKIE_NAME}=new`);
    const stale = upstream.requests.filter((r) => r.headers.cookie === `${COOKIE_NAME}=old`);
    assert.equal(stale.length, 1, 'the stale ticket is only used by the pre-flight check');
  } finally {
    if (gateway) await gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a 302 in the middle of a request renews the ticket once and retries', async () => {
  const dir = tempDir();
  let bounced = false;
  const upstream = await startMockWebvpn((req, res) => {
    if (req.headers.authorization && !bounced) {
      bounced = true;
      res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
      res.end();
      return;
    }
    res.writeHead(200, { ...json });
    res.end(JSON.stringify({ data: [{ id: 'DeepSeek-V4.1-Flash' }] }));
  });
  let gateway: HfutGateway | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    const login = loginStub(async () => {
      setTicket(gateway as HfutGateway, 't2');
      upstream.validTickets.add(`${COOKIE_NAME}=t2`);
    });
    const gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    gateway = gw.gateway;
    setTicket(gateway, 't1');

    // A chat request: the model list is non-interactive now and would fall back instead.
    const response = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer test-key' },
      body: chatBody(false),
    });
    assert.equal(response.status, 200);
    assert.equal(login.calls, 1);
    const withKey = upstream.requests.filter((r) => r.headers.authorization);
    assert.equal(withKey.length, 2);
    assert.deepEqual(
      withKey.map((r) => r.headers.cookie),
      [`${COOKIE_NAME}=t1`, `${COOKIE_NAME}=t2`],
    );
  } finally {
    if (gateway) await gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('an upstream error keeps its HTTP status on non-streaming requests', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn((_req, res) => {
    res.writeHead(401, { ...json });
    res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'auth_error', code: 401 } }));
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    setTicket(gw.gateway, 't1');
    const response = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer bad-key' },
      body: chatBody(false),
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.message, 'Invalid API key');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('admin routes require a token and manage the ticket', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  const headers = { 'x-admin-token': 'test-admin-token' };
  try {
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    assert.equal((await fetch(`${gw.base}/admin/status`)).status, 401);
    assert.equal((await fetch(`${gw.base}/health`)).status, 200);

    const status = await (await fetch(`${gw.base}/admin/status`, { headers })).json();
    assert.equal(status.ticketValid, undefined, 'validation is opt-in');
    assert.equal(status.login.cooldownMs, 0);

    const set = await fetch(`${gw.base}/admin/cookie`, {
      method: 'POST',
      headers: { ...headers, ...json },
      body: JSON.stringify({ cookie: `${COOKIE_NAME}=manual` }),
    });
    assert.equal(set.status, 200);
    assert.equal((await set.json()).cookie.hasCookie, true);

    upstream.validTickets.add(`${COOKIE_NAME}=manual`);
    const valid = await (await fetch(`${gw.base}/admin/status?validate=1`, { headers })).json();
    assert.equal(valid.ticketValid, true);

    upstream.validTickets.clear();
    const expired = await (await fetch(`${gw.base}/admin/status?validate=1`, { headers })).json();
    assert.equal(expired.ticketValid, false);

    const invalidate = await fetch(`${gw.base}/admin/invalidate`, {
      method: 'POST',
      headers: { ...headers, ...json },
      body: '{}',
    });
    assert.equal((await invalidate.json()).cookie.hasCookie, false);
    const none = await (await fetch(`${gw.base}/admin/status?validate=1`, { headers })).json();
    assert.equal(none.ticketValid, null);

    assert.equal((await fetch(`${gw.base}/admin/mode`, { method: 'POST', headers, body: '{}' })).status, 404);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('the admin API logs out by clearing the ticket and the browser profile', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    setTicket(gw.gateway, 't1');
    const profile = gw.gateway.config.browserProfileDir;
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'Cookies'), 'session');

    assert.equal((await fetch(`${gw.base}/admin/logout`, { method: 'POST' })).status, 401);
    const reply = await fetch(`${gw.base}/admin/logout`, { method: 'POST', headers: ADMIN });
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).cookie.hasCookie, false);
    assert.equal(fs.existsSync(profile), false);
    assert.equal(fs.existsSync(gw.gateway.config.cookieFile), false);
    const health = await (await fetch(`${gw.base}/health`)).json();
    assert.equal(health.cookie.hasCookie, false);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('health names the gateway and the admin API can stop it', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let shutdowns = 0;
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({
      dir,
      upstreamPort: upstream.port,
      onShutdown: () => {
        shutdowns += 1;
      },
    });
    setTicket(gw.gateway, 't1');

    const health = await (await fetch(`${gw.base}/health`)).json();
    assert.equal(health.name, pkg.name);
    assert.equal(health.version, pkg.version);
    assert.equal(health.pid, process.pid);
    assert.equal(typeof health.startedAt, 'string');
    assert.equal(health.cookie.hasCookie, true);

    assert.equal((await fetch(`${gw.base}/admin/shutdown`, { method: 'POST' })).status, 401);
    const reply = await fetch(`${gw.base}/admin/shutdown`, {
      method: 'POST',
      headers: { 'x-admin-token': 'test-admin-token' },
    });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(shutdowns, 1);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a plain re-login keeps the browser profile; a fresh one clears it first', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  const login = loginStub();
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    const profile = gw.gateway.config.browserProfileDir;
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), '{}');
    const headers = { 'x-admin-token': 'test-admin-token', 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${gw.base}/admin/login`, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal(fs.existsSync(path.join(profile, 'Default', 'Preferences')), true);

    assert.equal(
      (
        await fetch(`${gw.base}/admin/login`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ fresh: true }),
        })
      ).status,
      200,
    );
    assert.equal(fs.existsSync(profile), false);
    assert.equal(login.calls, 2);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a device on the network needs the gateway key, and never reaches the admin API', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({
      dir,
      upstreamPort: upstream.port,
      peerOf: () => '192.0.2.10',
      overrides: { clientKey: LAN_KEY },
    });
    setTicket(gw.gateway, 't1');
    const port = new URL(gw.base).port;

    const denied = await fetch(`${gw.base}/v1/models`, { headers: { Host: `pc.lan:${port}` } });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.type, 'unauthorized');
    assert.equal(upstream.requests.length, 0, 'a request without the key is refused before anything goes upstream');

    const guessed = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...json, 'x-gateway-key': 'lan-test-key-0123456788' },
      body: chatBody(false),
    });
    assert.equal(guessed.status, 401, 'a key that differs in its last character is no key');

    const byHeader = await fetch(`${gw.base}/v1/models`, {
      headers: { 'x-gateway-key': LAN_KEY, Authorization: 'Bearer platform-key' },
    });
    assert.equal(byHeader.status, 200);
    const forwarded = upstream.requests.find((r) => r.headers.authorization === 'Bearer platform-key');
    assert.ok(forwarded, 'the platform key reaches the platform');
    assert.equal(forwarded.headers['x-gateway-key'], undefined, 'the gateway key stays at the gateway');

    const byBearer = await fetch(`${gw.base}/v1/models`, { headers: { Authorization: `Bearer ${LAN_KEY}` } });
    assert.equal(byBearer.status, 200);
    assert.ok(
      upstream.requests.some((r) => r.headers.authorization === `Bearer ${LAN_KEY}`),
      'a client with a single key field sends the gateway key as the Bearer token, forwarded like any other',
    );

    // Whatever Host a device names, the gateway is reached by its LAN address, not by a loopback name.
    const lanNamed = await rawRequest(new URL(gw.base), { path: '/v1/models', headers: { Host: `pc.lan:${port}`, 'x-gateway-key': LAN_KEY } });
    assert.equal(lanNamed.status, 200);

    const admin = await fetch(`${gw.base}/admin/status`, { headers: { ...ADMIN, 'x-gateway-key': LAN_KEY } });
    assert.equal(admin.status, 403, 'the admin token is worth nothing from another device');
    assert.equal((await admin.json()).error.type, 'forbidden_peer');
    const shutdown = await fetch(`${gw.base}/admin/shutdown`, {
      method: 'POST',
      headers: { ...ADMIN, 'x-gateway-key': LAN_KEY },
    });
    assert.equal(shutdown.status, 403);

    assert.deepEqual(
      await (await fetch(`${gw.base}/health`)).json(),
      { ok: true, name: pkg.name, version: pkg.version },
      'a device learns that the gateway runs, and nothing else',
    );

    assert.equal((await fetch(`${gw.base}/panel/status`)).status, 401, 'the status data wants the key too');
    const panel = await (await fetch(`${gw.base}/panel/status`, { headers: { 'x-gateway-key': LAN_KEY } })).json();
    assert.equal(panel.ok, true);
    for (const secret of ['pid', 'cookie', 'dataDir', 'adminToken', 'logFile']) {
      assert.equal(panel[secret], undefined, `${secret} stays on this machine`);
    }

    const page = await fetch(`${gw.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(await page.text(), /\/panel\/status\?validate=1/);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('this machine stays keyless over its own LAN address, and still has to name itself', async (t) => {
  const own = [...ownAddresses()].find((address) => !isLoopbackAddress(address) && !address.includes(':'));
  if (!own) {
    t.skip('this machine has no LAN address');
    return;
  }
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({
      dir,
      upstreamPort: upstream.port,
      peerOf: () => own,
      overrides: { clientKey: LAN_KEY },
    });
    setTicket(gw.gateway, 't1');
    const url = new URL(gw.base);
    const host = `${own}:${url.port}`;

    const keyless = await rawRequest(url, { path: '/v1/models', headers: { Host: host } });
    assert.equal(keyless.status, 200);
    const admin = await rawRequest(url, { path: '/admin/status', headers: { Host: host, ...ADMIN } });
    assert.equal(admin.status, 200, 'the admin API is at home here');

    const impostor = await rawRequest(url, { path: '/v1/models', headers: { Host: 'evil.example' } });
    assert.equal(impostor.status, 403, 'a page that names something else is not this machine');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a network change is noticed without restarting the gateway', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  const own = new Set<string>();
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({
      dir,
      upstreamPort: upstream.port,
      peerOf: () => '192.0.2.44',
      ownOf: () => new Set(own),
      overrides: { clientKey: LAN_KEY },
    });
    setTicket(gw.gateway, 't1');
    const port = new URL(gw.base).port;
    const host = `192.0.2.44:${port}`;
    const before = await rawRequest(new URL(gw.base), { path: '/v1/models', headers: { Host: host } });
    assert.equal(before.status, 401, 'the new address is still remote');

    own.add('192.0.2.44');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const after = await rawRequest(new URL(gw.base), { path: '/v1/models', headers: { Host: host } });
    assert.equal(after.status, 200, 'the refreshed address belongs to this machine');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('requests are counted, the latest are listed, and rate limits show', async () => {
  const dir = tempDir();
  let limited = false;
  const upstream = await startMockWebvpn((req, res) => {
    // The ticket check comes through without an API key; only the client's own request is limited.
    if (limited && req.headers.authorization) {
      limited = false;
      res.writeHead(429, { 'Retry-After': '0', ...json });
      res.end(JSON.stringify({ error: { message: 'slow down' } }));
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
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    setTicket(gw.gateway, 't1');
    const chat = (key: string): Promise<Response> =>
      fetch(`${gw?.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...json, Authorization: `Bearer ${key}` },
        body: chatBody(false),
      });

    limited = true;
    assert.equal((await chat('good')).status, 200, 'the rate limit was retried');
    assert.equal((await chat('bad')).status, 401);
    const before = Date.now();
    await fetch(`${gw.base}/health`);
    await fetch(`${gw.base}/admin/status`, { headers: ADMIN });

    const { stats } = await (await fetch(`${gw.base}/admin/status`, { headers: ADMIN })).json();
    assert.equal(stats.total, 2, 'management traffic is not counted');
    assert.equal(stats.ok, 1);
    assert.equal(stats.clientErrors, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.rateLimited, 1);
    assert.deepEqual(
      stats.recent.map((entry: any) => [entry.method, entry.path, entry.status]),
      [
        ['POST', '/v1/chat/completions', 200],
        ['POST', '/v1/chat/completions', 401],
      ],
    );
    assert.doesNotMatch(JSON.stringify(stats), /Bearer|good/, 'no header and no body is kept');
    assert.ok(stats.recent.every((entry: any) => entry.ms >= 0 && Math.abs(new Date(entry.at).getTime() - before) < 60_000));
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('the model list never waits for a sign-in, and falls back to the last good list', async () => {
  const dir = tempDir();
  let platformUp = true;
  const upstream = await startMockWebvpn((req, res) => {
    if (!platformUp) {
      req.socket.destroy();
      return;
    }
    if (req.headers.authorization === 'Bearer bad') {
      res.writeHead(401, { ...json });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }
    res.writeHead(200, { ...json });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'Model-A' }, { id: 'Model-B' }] }));
  });
  let gateway: HfutGateway | null = null;
  let gw: Started | null = null;
  const models = (base: string, key = 'good'): Promise<Response> =>
    fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } });
  try {
    const login = loginStub(async () => {
      setTicket(gateway as HfutGateway, 'fresh');
      upstream.validTickets.add(`${COOKIE_NAME}=fresh`);
    });
    gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    gateway = gw.gateway;

    // No ticket at all: the built-in list is served at once, and no browser is opened.
    const seeded = await models(gw.base);
    assert.equal(seeded.status, 200);
    assert.equal(seeded.headers.get('x-gateway-cached'), 'models');
    assert.deepEqual(await modelIds(seeded), KNOWN_MODELS);
    assert.equal(login.calls, 0, 'listing models is not worth a sign-in; the first chat request is');

    // With a ticket, the platform's own list is served and remembered.
    setTicket(gateway, 't1');
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    const live = await models(gw.base);
    assert.equal(live.status, 200);
    assert.equal(live.headers.get('x-gateway-cached'), null);
    assert.deepEqual(await modelIds(live), ['Model-A', 'Model-B']);
    assert.ok(fs.existsSync(path.join(dir, 'models-cache.json')), 'the list is kept for the next start');

    // The platform cannot be reached: the remembered list stands in, and the header says so.
    platformUp = false;
    const offline = await models(gw.base);
    assert.equal(offline.status, 200);
    assert.equal(offline.headers.get('x-gateway-cached'), 'models');
    assert.deepEqual(await modelIds(offline), ['Model-A', 'Model-B']);

    // A wrong platform key is for the client to see; nothing stands in for that answer.
    platformUp = true;
    const unauthorized = await models(gw.base, 'bad');
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('x-gateway-cached'), null);

    // An expired ticket: the list is served without waiting for anyone to sign in.
    upstream.validTickets.clear();
    const expired = await models(gw.base);
    assert.equal(expired.status, 200);
    assert.equal(expired.headers.get('x-gateway-cached'), 'models');
    assert.deepEqual(await modelIds(expired), ['Model-A', 'Model-B']);
    assert.equal(login.calls, 0);

    // The chat request is where the sign-in belongs.
    const chat = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer good' },
      body: chatBody(false),
    });
    assert.equal(chat.status, 200);
    assert.equal(login.calls, 1);

    // What one process learned, the next one starts with, even with the platform still down.
    await gw.gateway.stop();
    gw = null;
    platformUp = false;
    const next = await startGateway({ dir, upstreamPort: upstream.port });
    gw = next;
    const remembered = await models(next.base);
    assert.equal(remembered.status, 200);
    assert.equal(remembered.headers.get('x-gateway-cached'), 'models');
    assert.deepEqual(await modelIds(remembered), ['Model-A', 'Model-B']);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a model list that loses its ticket mid-request falls back without a sign-in', async () => {
  const dir = tempDir();
  const login = loginStub(() => {});
  const requests: string[] = [];
  const upstream = http.createServer((req, res) => {
    // The preflight probe carries no client Authorization header; the model list does.
    requests.push(req.headers.authorization ? 'client' : 'probe');
    if (!req.headers.authorization) {
      res.writeHead(401, { ...json });
      res.end('{}');
      return;
    }
    res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
    res.end();
  });
  const upstreamPort = await listen(upstream);
  let gw: Started | null = null;
  try {
    gw = await startGateway({ dir, upstreamPort, login });
    setTicket(gw.gateway, 't1');
    const response = await fetch(`${gw.base}/v1/models`, { headers: { Authorization: 'Bearer platform-key' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-gateway-cached'), 'models');
    assert.deepEqual(await modelIds(response), KNOWN_MODELS);
    assert.equal(login.calls, 0, 'listing models never opens the login browser');
    assert.deepEqual(requests, ['probe', 'client'], 'the ticket was checked, then the list request was refused');
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(upstream);
    removeDir(dir);
  }
});

test('the status data asks the WebVPN about the ticket at most every thirty seconds', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  let gw: Started | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port });
    setTicket(gw.gateway, 't1');

    const first = await (await fetch(`${gw.base}/panel/status?validate=1`)).json();
    const second = await (await fetch(`${gw.base}/panel/status?validate=1`)).json();
    assert.equal(first.ticket.valid, true);
    assert.equal(second.ticket.valid, true);
    assert.equal(first.ticket.hasCookie, true);
    assert.equal(typeof first.ticket.updatedAt, 'string');
    assert.equal(upstream.requests.length, 1, 'two polls, one probe');
    assert.equal(first.lan, false);
    assert.equal(first.stats.total, 0);

    const unvalidated = await (await fetch(`${gw.base}/panel/status`)).json();
    assert.equal(unvalidated.ticket.valid, undefined, 'the WebVPN is asked only on request');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});
