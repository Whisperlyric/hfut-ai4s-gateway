import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CookieStore } from '../src/cookie-store.ts';
import { buildSseEvents } from '../src/sse.ts';
import { loadConfig } from '../src/config.ts';
import { HfutGateway, type LoginDriver } from '../src/gateway.ts';

interface MockRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('No address'));
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(process.cwd(), '.test-tmp-'));
}

function readJson(req: http.IncomingMessage): Promise<any> {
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

async function makeGateway(
  dir: string,
  mockPort: number,
  overrides: Record<string, unknown> = {},
  deps?: { login?: LoginDriver },
): Promise<{ gateway: HfutGateway; base: string }> {
  const config = loadConfig({
    dataDir: dir,
    port: 0,
    mode: 'direct',
    directBase: `http://127.0.0.1:${mockPort}/v1`,
    webvpnBase: `http://127.0.0.1:${mockPort}/v1`,
    adminToken: 'test-admin-token',
    maxConcurrency: 1,
    max429Retries: 2,
    max503Retries: 1,
    retryBaseDelayMs: 50,
    maxRetryDelayMs: 1000,
    loginTimeoutMs: 1000,
    verbose: false,
    ...overrides,
  } as any);
  const gateway = new HfutGateway(config, deps);
  const address = await gateway.start();
  return { gateway, base: `http://127.0.0.1:${address.port}` };
}

test('rejects non-loopback Host headers', async () => {
  const dir = tempDir();
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(dir, 1);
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSseEvents emits content, reasoning, tool calls, usage and DONE', () => {
  const events = buildSseEvents(
    {
      id: 'chatcmpl-test',
      created: 1700000000,
      model: 'DeepSeek-V4.1-Flash',
      choices: [
        {
          message: {
            role: 'assistant',
            reasoning_content: 'thinking',
            content: 'hello',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'search', arguments: '{"q":"x"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    true,
  );
  const text = Buffer.concat(events).toString('utf8');
  assert.match(text, /"reasoning_content":"thinking"/);
  assert.match(text, /"content":"hello"/);
  assert.match(text, /"tool_calls":/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /"usage":/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
});

test('direct mode proxies /v1/models', async () => {
  const dir = tempDir();
  const requests: MockRequest[] = [];
  const server = http.createServer(async (req, res) => {
    requests.push({
      method: req.method || '',
      url: req.url || '',
      headers: req.headers,
      body: await readJson(req),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          { id: 'DeepSeek-V4.1-Flash', object: 'model' },
          { id: 'GLM-5.3', object: 'model' },
        ],
      }),
    );
  });
  const mockPort = await listen(server);
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(dir, mockPort);
    const response = await fetch(`${gw.base}/v1/models`, {
      headers: { Authorization: 'Bearer test-key' },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.length, 2);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.authorization, 'Bearer test-key');
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('streaming chat bridge handles 429 retry and writes standard SSE', async () => {
  const dir = tempDir();
  const requests: MockRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push({
      method: req.method || '',
      url: req.url || '',
      headers: req.headers,
      body,
    });
    if (requests.length === 1) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '0',
      });
      res.end(JSON.stringify({ error: { message: 'rate limit' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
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
  const mockPort = await listen(server);
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(dir, mockPort);
    const response = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'DeepSeek-V4.1-Flash',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /"content":"hello"/);
    assert.match(text, /"usage":/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.stream, false);
    assert.equal(requests[1].body.stream_options, undefined);
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inference queue serializes concurrent chat requests', async () => {
  const dir = tempDir();
  let active = 0;
  let maxActive = 0;
  const server = http.createServer(async (req, res) => {
    await readJson(req);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 120));
    active -= 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-queue',
        object: 'chat.completion',
        created: 1700000000,
        model: 'DeepSeek-V4.1-Flash',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    );
  });
  const mockPort = await listen(server);
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(dir, mockPort, { maxConcurrency: 1 });
    const g = gw;
    const makeRequest = () =>
      fetch(`${g.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'DeepSeek-V4.1-Flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
    const [a, b] = await Promise.all([makeRequest(), makeRequest()]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(maxActive, 1);
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('admin routes require token and can switch mode or invalidate cookie', async () => {
  const dir = tempDir();
  const server = http.createServer(async (req, res) => {
    await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  const mockPort = await listen(server);
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(dir, mockPort);
    const noToken = await fetch(`${gw.base}/admin/status`);
    assert.equal(noToken.status, 401);
    const withToken = await fetch(`${gw.base}/admin/status`, {
      headers: { 'x-admin-token': 'test-admin-token' },
    });
    assert.equal(withToken.status, 200);
    const modeChange = await fetch(`${gw.base}/admin/mode`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-token': 'test-admin-token',
      },
      body: JSON.stringify({ mode: 'webvpn' }),
    });
    assert.equal(modeChange.status, 200);
    const modeBody = await modeChange.json();
    assert.equal(modeBody.mode.mode, 'webvpn');
    const invalidate = await fetch(`${gw.base}/admin/invalidate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-token': 'test-admin-token',
      },
      body: JSON.stringify({}),
    });
    assert.equal(invalidate.status, 200);
    assert.equal((await invalidate.json()).cookie.hasCookie, false);
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('webvpn mode retries a 302 login redirect after injected login', async () => {
  const dir = tempDir();
  const cookieName = 'wengine_vpn_ticketwebvpn_hfut_edu_cn';
  const cookiePath = path.join(dir, 'webvpn-ticket.txt');
  const store = new CookieStore(cookiePath);
  store.setHeader(`${cookieName}=old`);
  let loginCalls = 0;
  const fakeLogin: LoginDriver = {
    async login() {
      loginCalls += 1;
      const ownStore = new CookieStore(cookiePath);
      ownStore.setHeader(`${cookieName}=new`);
    },
    isPending() {
      return false;
    },
    getLastError() {
      return null;
    },
  };
  const requests: MockRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push({
      method: req.method || '',
      url: req.url || '',
      headers: req.headers,
      body,
    });
    if (String(req.headers.cookie || '').includes(`${cookieName}=old`)) {
      res.writeHead(302, {
        Location: 'https://webvpn.hfut.edu.cn/login',
      });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'DeepSeek-V4.1-Flash' }] }));
  });
  const mockPort = await listen(server);
  let gw: Awaited<ReturnType<typeof makeGateway>> | null = null;
  try {
    gw = await makeGateway(
      dir,
      mockPort,
      { mode: 'webvpn' },
      { login: fakeLogin },
    );
    const response = await fetch(`${gw.base}/v1/models`, {
      headers: { Authorization: 'Bearer test-key' },
    });
    assert.equal(response.status, 200);
    assert.equal(loginCalls, 1);
    assert.equal(requests.length, 2);
    assert.match(String(requests[1].headers.cookie || ''), new RegExp(`${cookieName}=new`));
    assert.equal(store.getHeader(), `${cookieName}=new`);
  } finally {
    if (gw) await gw.gateway.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
