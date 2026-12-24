import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { HfutGateway } from '../src/gateway.ts';
import {
  COOKIE_NAME,
  chatBody,
  completion,
  listen,
  closeServer,
  loginStub,
  removeDir,
  setTicket,
  startGateway,
  startMockWebvpn,
  tempDir,
} from './helpers.ts';

const json = { 'Content-Type': 'application/json' };
const postChat = (base: string, init: RequestInit = {}) =>
  fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...json }, body: chatBody(), ...init });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('streaming chat bridge retries a 429 and writes standard SSE', async () => {
  const dir = tempDir();
  const chatPosts: any[] = [];
  const upstream = await startMockWebvpn((_req, res, body) => {
    chatPosts.push(body);
    if (chatPosts.length === 1) {
      res.writeHead(429, { ...json, 'Retry-After': '0' });
      res.end(JSON.stringify({ error: { message: 'rate limit' } }));
      return;
    }
    res.writeHead(200, { ...json });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 1700000000,
        model: 'DeepSeek-V4.1-Flash',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'hello', reasoning_content: 'think' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port, overrides: { max429Retries: 2 } });
    setTicket(gw.gateway, 't1');

    const response = await postChat(gw.base);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const text = await response.text();

    const events = text.split('\n\n').filter((part) => part.startsWith('data: '));
    assert.equal(JSON.parse(events[0].slice(6)).choices[0].delta.role, 'assistant', 'starts with a role event');
    assert.match(text, /"reasoning_content":"think"/);
    assert.match(text, /"content":"hello"/);
    assert.match(text, /"usage":/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    assert.doesNotMatch(text, /"error"/);

    assert.equal(chatPosts.length, 2);
    assert.equal(chatPosts[1].stream, false);
    assert.equal(chatPosts[1].stream_options, undefined);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a failed login is reported as HTTP 503 before the stream starts', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  const login = loginStub(async () => {
    throw new Error('Timed out waiting for WebVPN login after 180s');
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    const response = await postChat(gw.base);
    assert.equal(response.status, 503);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    const body = await response.json();
    assert.match(body.error.message, /WebVPN login failed: Timed out/);
    assert.equal(body.error.type, 'webvpn_login_error');
    assert.equal(login.calls, 1);
    assert.equal(upstream.requests.length, 0, 'nothing is sent upstream without a ticket');
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('login cooldown keeps queued requests from opening more login windows', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn();
  const login = loginStub(async () => {
    throw new Error('Timed out waiting for WebVPN login after 180s');
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    gw = await startGateway({ dir, upstreamPort: upstream.port, login, overrides: { loginCooldownMs: 60000 } });
    const responses = await Promise.all([1, 2, 3].map(() => postChat(gw!.base)));
    assert.deepEqual(
      responses.map((r) => r.status),
      [503, 503, 503],
    );
    const bodies = await Promise.all(responses.map((r) => r.json()));
    assert.match(bodies[0].error.message, /WebVPN login failed: Timed out/);
    assert.match(bodies[1].error.message, /cooldown/);
    assert.match(bodies[2].error.message, /cooldown/);
    assert.equal(login.calls, 1);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('an expired ticket is renewed before the stream starts, without an in-band error', async () => {
  const dir = tempDir();
  const upstream = await startMockWebvpn((_req, res) => {
    res.writeHead(200, { ...json });
    res.end(completion('hello'));
  });
  let gateway: HfutGateway | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=new`);
    const login = loginStub(async () => setTicket(gateway as HfutGateway, 'new'));
    const gw = await startGateway({ dir, upstreamPort: upstream.port, login });
    gateway = gw.gateway;
    setTicket(gateway, 'old');

    const response = await postChat(gw.base);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /"content":"hello"/);
    assert.doesNotMatch(text, /"error"/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    assert.equal(login.calls, 1);
  } finally {
    if (gateway) await gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('an upstream failure after the stream has started is reported in-band', async () => {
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

    const response = await postChat(gw.base, { headers: { ...json, Authorization: 'Bearer bad-key' } });
    assert.equal(response.status, 200, 'the stream was already committed');
    const text = await response.text();
    assert.match(text, /data: \{"error":\{"message":"Upstream HTTP 401/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));

    const health = await (await fetch(`${gw.base}/health`)).json();
    assert.match(health.lastError, /Upstream HTTP 401/);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});

test('a client disconnect cancels the upstream request and frees the queue slot', async () => {
  const dir = tempDir();
  interface Attempt {
    arrivedAt: number;
    closedAt: number | null;
    answeredAt: number | null;
  }
  const attempts: Attempt[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'GET') {
      res.writeHead(200, { ...json });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    const attempt: Attempt = { arrivedAt: Date.now(), closedAt: null, answeredAt: null };
    attempts.push(attempt);
    req.socket.on('close', () => {
      attempt.closedAt = Date.now();
    });
    setTimeout(() => {
      attempt.answeredAt = Date.now();
      res.writeHead(200, { ...json });
      res.end(completion());
    }, 3000);
  });
  const port = await listen(server);
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    gw = await startGateway({ dir, upstreamPort: port });
    setTicket(gw.gateway, 't1');

    const controller = new AbortController();
    // The headers arrive right after the pre-flight, so the body must be read to observe the abort.
    const first = postChat(gw.base, { signal: controller.signal })
      .then(async (r) => `status ${r.status}, body ${(await r.text()).length} chars`)
      .catch((error: Error) => `aborted (${error.name})`);
    await sleep(300);
    controller.abort();
    assert.equal(await first, 'aborted (AbortError)');

    await sleep(50);
    const startedAt = Date.now();
    const second = await postChat(gw.base);
    await second.text();
    const waited = Date.now() - startedAt;
    // Without cancellation the second request would wait for the abandoned one first: about 6s.
    assert.ok(waited < 4800, `the second request must not queue behind the abandoned one (waited ${waited}ms)`);

    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0].closedAt, null, 'the abandoned upstream connection is closed');
    assert.ok(
      attempts[0].closedAt! - attempts[0].arrivedAt < 1500,
      'the abandoned upstream request is destroyed long before its 3s response',
    );
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    removeDir(dir);
  }
});

test('inference queue serializes concurrent chat requests', async () => {
  const dir = tempDir();
  let active = 0;
  let maxActive = 0;
  const upstream = await startMockWebvpn(async (_req, res) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(120);
    active -= 1;
    res.writeHead(200, { ...json });
    res.end(completion('ok'));
  });
  let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
  try {
    upstream.validTickets.add(`${COOKIE_NAME}=t1`);
    gw = await startGateway({ dir, upstreamPort: upstream.port, overrides: { maxConcurrency: 1 } });
    setTicket(gw.gateway, 't1');
    const send = () =>
      fetch(`${gw!.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...json },
        body: chatBody(false),
      });
    const responses = await Promise.all([send(), send()]);
    assert.equal(responses[0].status, 200);
    assert.equal(responses[1].status, 200);
    assert.equal(maxActive, 1);
  } finally {
    if (gw) await gw.gateway.stop();
    await upstream.close();
    removeDir(dir);
  }
});
