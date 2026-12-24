import { RequestAbortedError } from './errors.ts';

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof RequestAbortedError ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/** Resolves after `ms`; rejects with RequestAbortedError if `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RequestAbortedError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RequestAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
