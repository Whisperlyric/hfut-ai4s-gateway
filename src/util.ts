import crypto from 'node:crypto';
import os from 'node:os';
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

/** Compares a presented secret with the expected one in constant time, without revealing its length. */
export function matchesSecret(expected: string, supplied: string): boolean {
  const digest = (value: string): Buffer => crypto.createHash('sha256').update(value, 'utf8').digest();
  return crypto.timingSafeEqual(digest(expected), digest(supplied));
}

/** `127.0.0.1`, any other `127.x.x.x`, and `::1`, in the spellings that peers and Host headers use. */
export function isLoopbackAddress(address: string): boolean {
  let value = address.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value === '::1' || value === 'localhost') return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(value);
  const octets = (mapped ? mapped[1] : value).split('.').map(Number);
  return octets.length === 4 && octets[0] === 127 && octets.every((part) => part >= 0 && part <= 255);
}

/** Every address this machine answers on, whatever the gateway is bound to. */
export function ownAddresses(): Set<string> {
  const result = new Set<string>();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) result.add(address.address.split('%')[0]);
  }
  return result;
}

/** The IPv4 addresses that devices on the local network can reach this machine on. */
function lanAddresses(): string[] {
  const result = new Set<string>();
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal || address.address.startsWith('169.254.')) continue;
      result.add(address.address);
    }
  }
  return [...result].sort();
}

/** `127.0.0.1` for a wildcard bind, so that this machine's own tools always reach the gateway. */
export function localHost(host: string): string {
  return ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
}

/** Base URLs clients can use: this machine's own first, then one per LAN address. */
export function clientBaseUrls(host: string, port: number): { lan: boolean; url: string }[] {
  const urls = [{ lan: false, url: `http://${localHost(host)}:${port}/v1` }];
  if (isLoopbackAddress(host)) return urls;
  const addresses = ['0.0.0.0', '::', '[::]'].includes(host) ? lanAddresses() : [host];
  for (const address of addresses) {
    const bracketed = address.includes(':') ? `[${address}]` : address;
    urls.push({ lan: true, url: `http://${bracketed}:${port}/v1` });
  }
  return urls;
}
