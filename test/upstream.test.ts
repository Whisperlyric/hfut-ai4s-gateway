import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { RequestAbortedError } from '../src/errors.ts';
import { requestBuffered } from '../src/upstream.ts';
import { closeServer, listen } from './helpers.ts';

test('requestBuffered decodes a compressed upstream body', async () => {
  const payload = JSON.stringify({ data: [{ id: 'm' }] });
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync(Buffer.from(payload)));
  });
  const port = await listen(server);
  try {
    const response = await requestBuffered({
      url: `http://127.0.0.1:${port}/v1/models`,
      method: 'GET',
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.toString('utf8'), payload);
  } finally {
    await closeServer(server);
  }
});

test('requestBuffered gives up when the upstream stays silent past the idle timeout', async () => {
  const server = http.createServer((req) => {
    // Accept the request and never answer, like a stalled generation.
    req.resume();
  });
  const port = await listen(server);
  try {
    const startedAt = Date.now();
    await assert.rejects(
      requestBuffered({ url: `http://127.0.0.1:${port}/v1/models`, method: 'GET', headers: {}, timeoutMs: 200 }),
      /timed out/,
    );
    assert.ok(Date.now() - startedAt < 2000);
  } finally {
    await closeServer(server);
  }
});

test('aborting the signal destroys the upstream request right away', async () => {
  let socketClosedAt: number | null = null;
  let arrivedAt = 0;
  const server = http.createServer((req, res) => {
    arrivedAt = Date.now();
    req.socket.on('close', () => {
      socketClosedAt = Date.now();
    });
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    }, 3000);
  });
  const port = await listen(server);
  const controller = new AbortController();
  try {
    const pending = requestBuffered({
      url: `http://127.0.0.1:${port}/v1/models`,
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    const startedAt = Date.now();
    await assert.rejects(pending, (error: unknown) => error instanceof RequestAbortedError);
    assert.ok(Date.now() - startedAt < 1500, 'the request should not wait for the upstream');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.notEqual(socketClosedAt, null, 'the upstream connection should be closed');
    assert.ok(socketClosedAt! - arrivedAt < 1500, 'the upstream connection should close long before the 3s response');
  } finally {
    await closeServer(server);
  }
});

test('requestBuffered fails fast on a route that never connects', { timeout: 8000 }, async () => {
  // A non-routable address: either the connect timer fires or the OS rejects it; both are fine.
  const startedAt = Date.now();
  await assert.rejects(
    requestBuffered({
      url: 'http://10.255.255.1:9/v1/models',
      method: 'GET',
      headers: {},
      connectTimeoutMs: 300,
    }),
  );
  assert.ok(Date.now() - startedAt < 5000);
});
