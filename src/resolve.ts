import dns from 'node:dns';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Ranges that proxy tools with "fake IP" DNS answer with; nothing real is routed there. */
export function isFakeIp(address: string): boolean {
  const match = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
  if (!match) return false;
  const [first, second] = [Number(match[1]), Number(match[2])];
  return (first === 198 && (second === 18 || second === 19)) || first === 28;
}

export interface ResolverOptions {
  system?: typeof dns.lookup;
  /** Asks a DNS-over-HTTPS resolver for the real addresses of a name; rejects when it cannot answer. */
  doh?: (hostname: string) => Promise<ResolvedAddress[]>;
  now?: () => number;
}

const CACHE_TTL_MS = 300_000;

/** The family a lookup asks for, as `net` spells it: a number or, on newer Node, a string. */
function wantedFamily(options: { family?: number | string }): 0 | 4 | 6 {
  if (options.family === 4 || options.family === 'IPv4') return 4;
  if (options.family === 6 || options.family === 'IPv6') return 6;
  return 0;
}

/**
 * A `lookup` for the upstream agents. A proxy tool in TUN mode with "fake IP" DNS answers
 * every name with a placeholder address that only makes sense inside the proxy. When all
 * the system resolver has to offer are placeholders, the name is asked of a
 * DNS-over-HTTPS resolver instead and the gateway connects to the real address. Every
 * other answer is passed on untouched.
 */
export function createResolver(options: ResolverOptions = {}): LookupFunction {
  const system = options.system ?? dns.lookup;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; addresses: ResolvedAddress[] }>();

  return (hostname, lookupOptions, callback) => {
    const family = wantedFamily(lookupOptions);
    const deliver = (addresses: ResolvedAddress[]): void => {
      const list = family === 0 ? addresses : addresses.filter((entry) => entry.family === family);
      if (list.length === 0) {
        const error = new Error(`ENOTFOUND: nothing to connect to for ${hostname}`) as NodeJS.ErrnoException;
        error.code = 'ENOTFOUND';
        callback(error, []);
        return;
      }
      if (lookupOptions.all) callback(null, list as LookupAddress[]);
      else callback(null, list[0].address, list[0].family);
    };

    system(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      const resolved = (addresses ?? []).map(({ address, family: addressFamily }) => ({
        address,
        family: addressFamily as 4 | 6,
      }));
      if (!options.doh || !resolved.length || !resolved.every((entry) => isFakeIp(entry.address))) {
        deliver(resolved);
        return;
      }
      const cached = cache.get(hostname);
      if (cached && cached.expires > now()) {
        deliver(cached.addresses);
        return;
      }
      options.doh(hostname).then(
        (real) => {
          if (real.length) cache.set(hostname, { expires: now() + CACHE_TTL_MS, addresses: real });
          deliver(real.length ? real : resolved);
        },
        // The resolver could not help; the system answer is all there is.
        () => deliver(resolved),
      );
    });
  };
}
