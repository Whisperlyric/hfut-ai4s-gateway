import { RequestAbortedError } from './errors.ts';

export interface QueueStats {
  active: number;
  pending: number;
  limit: number;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class AsyncSemaphore {
  private readonly limit: number;
  private available: number;
  private readonly waiters: Waiter[] = [];

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
    this.available = this.limit;
  }

  /**
   * Takes a permit, waiting in FIFO order. Rejects with RequestAbortedError when
   * `signal` aborts, so a client that gives up does not keep its place in line.
   */
  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new RequestAbortedError();
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      waiter.onAbort = () => {
        // A permit may already have been handed over; the caller then reacts to the signal itself.
        const index = this.waiters.indexOf(waiter);
        if (index === -1) return;
        this.waiters.splice(index, 1);
        reject(new RequestAbortedError());
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
    if (signal?.aborted) {
      // The permit arrived in the same tick as the abort; hand it to the next waiter.
      this.release();
      throw new RequestAbortedError();
    }
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer the permit directly to the next waiter. Do not increase
      // available, otherwise a concurrent acquire could overtake the waiter.
      if (next.onAbort && next.signal) next.signal.removeEventListener('abort', next.onAbort);
      next.resolve();
      return;
    }
    this.available = Math.min(this.limit, this.available + 1);
  }

  stats(): QueueStats {
    return {
      active: this.limit - this.available,
      pending: this.waiters.length,
      limit: this.limit,
    };
  }
}

export async function withSlot<T>(
  semaphore: AsyncSemaphore,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  await semaphore.acquire(signal);
  try {
    return await fn();
  } finally {
    semaphore.release();
  }
}
