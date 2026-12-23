export interface QueueStats {
  active: number;
  pending: number;
  limit: number;
}

export class AsyncSemaphore {
  private readonly limit: number;
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
    this.available = this.limit;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer the permit directly to the next waiter. Do not increase
      // available, otherwise a concurrent acquire could overtake the waiter.
      next();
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

export async function withSlot<T>(semaphore: AsyncSemaphore, fn: () => Promise<T>): Promise<T> {
  await semaphore.acquire();
  try {
    return await fn();
  } finally {
    semaphore.release();
  }
}
