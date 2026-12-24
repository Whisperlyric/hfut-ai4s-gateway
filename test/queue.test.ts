import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestAbortedError } from '../src/errors.ts';
import { AsyncSemaphore } from '../src/queue.ts';

test('a waiter that gives up leaves the queue without taking a permit', async () => {
  const semaphore = new AsyncSemaphore(1);
  await semaphore.acquire();
  assert.deepEqual(semaphore.stats(), { active: 1, pending: 0, limit: 1 });

  const controller = new AbortController();
  const waiting = semaphore.acquire(controller.signal);
  assert.equal(semaphore.stats().pending, 1);
  controller.abort();
  await assert.rejects(waiting, (error: unknown) => error instanceof RequestAbortedError);
  assert.equal(semaphore.stats().pending, 0);

  semaphore.release();
  assert.equal(semaphore.stats().active, 0);
  await semaphore.acquire();
  assert.equal(semaphore.stats().active, 1);
});

test('permits are handed over in arrival order', async () => {
  const semaphore = new AsyncSemaphore(1);
  await semaphore.acquire();
  const order: number[] = [];
  const first = semaphore.acquire().then(() => order.push(1));
  const second = semaphore.acquire().then(() => order.push(2));
  semaphore.release();
  await first;
  semaphore.release();
  await second;
  assert.deepEqual(order, [1, 2]);
});
