import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayHttpError } from '../src/errors.ts';
import { LoginCoordinator } from '../src/login.ts';
import { waitForAuthenticatedTicket } from '../src/browser-login.ts';
import { loginStub } from './helpers.ts';

const anonymous = 'wengine_vpn_ticketwebvpn_hfut_edu_cn=anonymous';
const signedIn = 'wengine_vpn_ticketwebvpn_hfut_edu_cn=signed-in';

test('waitForAuthenticatedTicket does not accept a ticket the WebVPN rejects', async () => {
  // The WebVPN hands out the anonymous cookie on the first request; signing in
  // later replaces its value. Only the second one may be accepted.
  const seen = [anonymous, anonymous, anonymous, signedIn];
  const validated: string[] = [];
  const ticket = await waitForAuthenticatedTicket({
    readTicket: async () => seen.shift() ?? null,
    validate: async (candidate) => {
      validated.push(candidate);
      return candidate === signedIn;
    },
    isAlive: () => true,
    timeoutMs: 5000,
    intervalMs: 5,
    minValidationIntervalMs: 0,
  });
  assert.equal(ticket, signedIn);
  assert.ok(validated.includes(anonymous), 'the anonymous ticket is checked and rejected');
  assert.equal(validated.at(-1), signedIn);
});

test('a changed ticket value is checked right away', async () => {
  let reads = 0;
  const validated: string[] = [];
  const startedAt = Date.now();
  const ticket = await waitForAuthenticatedTicket({
    readTicket: async () => (reads++ === 0 ? anonymous : signedIn),
    validate: async (candidate) => {
      validated.push(candidate);
      return candidate === signedIn;
    },
    isAlive: () => true,
    timeoutMs: 5000,
    intervalMs: 5,
    minValidationIntervalMs: 1500,
  });
  assert.equal(ticket, signedIn);
  assert.deepEqual(validated, [anonymous, signedIn]);
  assert.ok(Date.now() - startedAt < 1000, 'the new value does not wait for the throttle interval');
});

test('an unchanged value is not re-checked faster than the validation interval', async () => {
  let validations = 0;
  await assert.rejects(
    waitForAuthenticatedTicket({
      readTicket: async () => anonymous,
      validate: async () => {
        validations += 1;
        return false;
      },
      isAlive: () => true,
      timeoutMs: 300,
      intervalMs: 5,
      minValidationIntervalMs: 120,
    }),
    /Timed out waiting for WebVPN login/,
  );
  // 300ms at one check per 120ms is about three checks; polling every 5ms alone would give about sixty.
  assert.ok(validations >= 2 && validations <= 4, `unexpected number of checks: ${validations}`);
});

test('waitForAuthenticatedTicket times out while only an unauthenticated ticket is held', async () => {
  let validations = 0;
  await assert.rejects(
    waitForAuthenticatedTicket({
      readTicket: async () => anonymous,
      validate: async () => {
        validations += 1;
        return false;
      },
      isAlive: () => true,
      timeoutMs: 300,
      intervalMs: 5,
      minValidationIntervalMs: 0,
    }),
    /Timed out waiting for WebVPN login/,
  );
  assert.ok(validations >= 1);
});

test('waitForAuthenticatedTicket fails fast when the login browser exits', async () => {
  let alive = true;
  await assert.rejects(
    waitForAuthenticatedTicket({
      readTicket: async () => {
        alive = false;
        return anonymous;
      },
      validate: async () => false,
      isAlive: () => alive,
      timeoutMs: 5000,
      intervalMs: 5,
      minValidationIntervalMs: 0,
    }),
    /Login browser exited/,
  );
});

test('LoginCoordinator shares one login between concurrent callers', async () => {
  const stub = loginStub(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const coordinator = new LoginCoordinator(stub, { cooldownMs: 1000, log: () => {} });
  assert.equal(coordinator.status().pending, false);
  const pending = [coordinator.login(), coordinator.login(), coordinator.login()];
  assert.equal(coordinator.status().pending, true);
  await Promise.all(pending);
  assert.equal(stub.calls, 1);
  assert.equal(coordinator.status().pending, false);
  assert.equal(coordinator.status().cooldownMs, 0);
});

test('LoginCoordinator cools down after a failed login unless forced', async () => {
  let fail = true;
  const stub = loginStub(async () => {
    if (fail) throw new Error('Timed out waiting for WebVPN login after 180s');
  });
  const coordinator = new LoginCoordinator(stub, { cooldownMs: 60000, log: () => {} });

  await assert.rejects(
    coordinator.login(),
    (error: unknown) =>
      error instanceof GatewayHttpError &&
      error.status === 503 &&
      /WebVPN login failed: Timed out/.test(error.message),
  );
  assert.ok(coordinator.status().cooldownMs > 50000);

  await assert.rejects(
    coordinator.login(),
    (error: unknown) => error instanceof GatewayHttpError && /cooldown/.test(error.message),
  );
  assert.equal(stub.calls, 1, 'the cooldown must not open another login window');

  fail = false;
  await coordinator.login({ force: true });
  assert.equal(stub.calls, 2);
  assert.equal(coordinator.status().cooldownMs, 0);
  assert.equal(coordinator.status().lastError, null);
});
