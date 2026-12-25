import test from 'node:test';
import assert from 'node:assert/strict';
import type dns from 'node:dns';
import http from 'node:http';
import { createResolver, isFakeIp, type ResolvedAddress } from '../src/resolve.ts';
import { askDoh } from '../src/upstream.ts';
import { closeServer, listen } from './helpers.ts';

type Lookup = ReturnType<typeof createResolver>;

/** A system resolver with a fixed answer per name. */
function systemAnswering(answers: Record<string, { address: string; family: 4 | 6 }[] | Error>): typeof dns.lookup {
  return ((hostname: string, _options: unknown, callback: (...args: any[]) => void) => {
    const answer = answers[hostname];
    if (answer instanceof Error) callback(answer, []);
    else callback(null, answer ?? []);
  }) as typeof dns.lookup;
}

/** A DNS-over-HTTPS resolver that counts its questions and rejects when told to. */
function dohAnswering(answer: ResolvedAddress[] | Error): { doh: (hostname: string) => Promise<ResolvedAddress[]>; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    doh: async (hostname) => {
      asked.push(hostname);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

/** Calls `lookup` the way `net` does when it picks between addresses itself. */
function lookupAll(lookup: Lookup, hostname: string, family: 0 | 4 | 6 = 0): Promise<ResolvedAddress[]> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true, family }, (error, addresses) =>
      error ? reject(error) : resolve(addresses as ResolvedAddress[]),
    );
  });
}

/** Calls `lookup` the way `net` does when one address is enough. */
function lookupOne(lookup: Lookup, hostname: string, family: 0 | 4 | 6 = 0): Promise<ResolvedAddress> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: false, family }, (error, address, addressFamily) =>
      error ? reject(error) : resolve({ address: address as string, family: addressFamily as 4 | 6 }),
    );
  });
}

const REAL: ResolvedAddress[] = [{ address: '120.209.180.217', family: 4 }];
const FAKE: ResolvedAddress[] = [{ address: '198.18.0.5', family: 4 }];

test('fake IP ranges are told apart from real addresses', () => {
  for (const address of ['198.18.0.5', '198.19.255.254', '28.0.0.1', '::ffff:198.18.0.5']) {
    assert.equal(isFakeIp(address), true, address);
  }
  for (const address of ['198.20.0.1', '198.17.255.255', '120.209.180.217', '127.0.0.1', '2001:db8::198:18', 'localhost']) {
    assert.equal(isFakeIp(address), false, address);
  }
});

test('a real answer from the system resolver is passed on untouched', async () => {
  const resolver = dohAnswering(REAL);
  const lookup = createResolver({ system: systemAnswering({ 'webvpn.hfut.edu.cn': REAL }), doh: resolver.doh });

  assert.deepEqual(await lookupAll(lookup, 'webvpn.hfut.edu.cn'), REAL);
  assert.deepEqual(await lookupOne(lookup, 'webvpn.hfut.edu.cn'), REAL[0]);
  assert.deepEqual(resolver.asked, [], 'there is nothing to ask anyone');
});

test('an answer made of fake IPs is replaced by the resolver, which is asked once per five minutes', async () => {
  let now = 1_000_000;
  const resolver = dohAnswering(REAL);
  const lookup = createResolver({ system: systemAnswering({ 'webvpn.hfut.edu.cn': FAKE }), doh: resolver.doh, now: () => now });

  assert.deepEqual(await lookupAll(lookup, 'webvpn.hfut.edu.cn'), REAL);
  assert.deepEqual(await lookupOne(lookup, 'webvpn.hfut.edu.cn'), REAL[0]);
  assert.deepEqual(resolver.asked, ['webvpn.hfut.edu.cn']);

  await lookupAll(lookup, 'webvpn.hfut.edu.cn');
  assert.equal(resolver.asked.length, 1, 'a second request within the TTL is answered from memory');
  now += 300_001;
  await lookupAll(lookup, 'webvpn.hfut.edu.cn');
  assert.equal(resolver.asked.length, 2, 'after the TTL the name is asked again');
});

test('an answer with a real address in it is left alone, and so is one nobody can improve', async () => {
  const mixed = [...FAKE, ...REAL];
  const untouched = dohAnswering(REAL);
  const lookup = createResolver({ system: systemAnswering({ 'a.example': mixed }), doh: untouched.doh });
  assert.deepEqual(await lookupAll(lookup, 'a.example'), mixed);
  assert.deepEqual(untouched.asked, []);

  const failing = dohAnswering(new Error('resolver unreachable'));
  const fallback = createResolver({ system: systemAnswering({ 'b.example': FAKE }), doh: failing.doh });
  assert.deepEqual(await lookupAll(fallback, 'b.example'), FAKE, 'the system answer is all there is');

  const empty = dohAnswering([]);
  const noRecord = createResolver({ system: systemAnswering({ 'c.example': FAKE }), doh: empty.doh });
  assert.deepEqual(await lookupAll(noRecord, 'c.example'), FAKE);
});

test('the family asked for is honored, and an empty answer is reported', async () => {
  const lookup = createResolver({ system: systemAnswering({ 'webvpn.hfut.edu.cn': FAKE }), doh: dohAnswering(REAL).doh });
  assert.deepEqual(await lookupAll(lookup, 'webvpn.hfut.edu.cn', 4), REAL);
  await assert.rejects(lookupAll(lookup, 'webvpn.hfut.edu.cn', 6), (error: NodeJS.ErrnoException) => error.code === 'ENOTFOUND');
});

test('a failing system resolver is reported as it is', async () => {
  const resolver = dohAnswering(REAL);
  const failure = Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
  const lookup = createResolver({ system: systemAnswering({ 'webvpn.hfut.edu.cn': failure }), doh: resolver.doh });
  await assert.rejects(lookupAll(lookup, 'webvpn.hfut.edu.cn'), /EAI_AGAIN/);
  assert.deepEqual(resolver.asked, []);
});

test('askDoh reads the A and AAAA records of a Google-style JSON answer', async () => {
  const server = http.createServer((req, res) => {
    const name = new URL(req.url || '/', 'http://resolver').searchParams.get('name');
    const type = new URL(req.url || '/', 'http://resolver').searchParams.get('type');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        Status: 0,
        Answer:
          name === 'webvpn.hfut.edu.cn' && type === 'A'
            ? [{ name: 'webvpn.hfut.edu.cn.', TTL: 300, type: 5, data: 'alias.example.' }, { type: 1, data: '120.209.180.217' }]
            : [],
      }),
    );
  });
  const port = await listen(server);
  try {
    assert.deepEqual(await askDoh(`http://127.0.0.1:${port}/resolve`, 'webvpn.hfut.edu.cn'), REAL);
  } finally {
    await closeServer(server);
  }
});

test('askDoh treats anything but a clean answer as no answer', async () => {
  const answers = [
    { status: 503, body: {} },
    { status: 200, body: { Status: 3, Answer: [] } },
    { status: 200, body: { Status: 0, Answer: [{ type: 1, data: 42 }] } },
    { status: 200, body: 'not json' },
  ];
  let reply = answers[0];
  const server = http.createServer((_req, res) => {
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  const port = await listen(server);
  try {
    for (const answer of answers) {
      reply = answer;
      assert.deepEqual(await askDoh(`http://127.0.0.1:${port}/resolve`, 'webvpn.hfut.edu.cn'), []);
    }
  } finally {
    await closeServer(server);
  }
});
