import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import type { HfutGateway } from '../src/gateway.ts';
import {
  COOKIE_NAME,
  chatBody,
  loginStub,
  removeDir,
  setTicket,
  startGateway,
  startMockWebvpn,
  tempDir,
} from './helpers.ts';

const json = { 'Content-Type': 'application/json' };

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

    const response = await fetch(`${gw.base}/v1/models`, { headers: { Authorization: 'Bearer test-key' } });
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

    const response = await fetch(`${gw.base}/v1/models`, { headers: { Authorization: 'Bearer test-key' } });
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
