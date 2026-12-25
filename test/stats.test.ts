import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestStats } from '../src/stats.ts';

test('requests are classed by status, and only the latest fifty are kept', () => {
  const stats = new RequestStats();
  assert.deepEqual(stats.snapshot(), { total: 0, ok: 0, clientErrors: 0, failed: 0, aborted: 0, recent: [] });

  const at = new Date('2026-12-25T00:00:00Z');
  stats.record('POST', '/v1/chat/completions', 200, 12, at);
  stats.record('GET', '/v1/models', 404, 3, at);
  stats.record('POST', '/v1/chat/completions', 502, 7, at);
  stats.record('POST', '/v1/chat/completions', 499, 1, at);
  for (let i = 0; i < 60; i += 1) stats.record('GET', '/v1/models', 200, 1, at);

  const snapshot = stats.snapshot();
  assert.equal(snapshot.total, 64);
  assert.deepEqual(
    [snapshot.ok, snapshot.clientErrors, snapshot.failed, snapshot.aborted],
    [61, 1, 1, 1],
    'a client that leaves is neither a success nor a failure',
  );
  assert.equal(snapshot.recent.length, 50);
  assert.equal(snapshot.recent[0].path, '/v1/models', 'the oldest four are gone');
  assert.deepEqual(snapshot.recent[49], { at: '2026-12-25T00:00:00.000Z', method: 'GET', path: '/v1/models', status: 200, ms: 1 });

  snapshot.recent.length = 0;
  assert.equal(stats.snapshot().recent.length, 50, 'a snapshot is a copy');
});
