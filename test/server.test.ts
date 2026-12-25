import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from '../src/config.ts';
import { closeServer, isolateUserDirs, listen, listTree, removeDir, tempDir, userDirEnv } from './helpers.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Runs the real entry point. Every per-user location points at a temporary folder, so the
// default data directory lands there whatever the test machine has in its real one.
test('an instance that cannot get its port leaves the data directory alone', async () => {
  const userDir = tempDir();
  const blocker = http.createServer();
  try {
    // Where the child looks for the default data directory, worked out under the same variables.
    const restore = isolateUserDirs(userDir);
    let dataDir: string;
    try {
      dataDir = defaultDataDir();
    } finally {
      restore();
    }
    const legacy = path.join(path.dirname(dataDir), 'hfut-ai-gateway');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'webvpn-ticket.txt'), 'wengine_vpn_ticket=untouched');
    const before = listTree(userDir);

    const port = await listen(blocker);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...userDirEnv(userDir),
      HFUT_AI_PORT: String(port),
    };
    delete env.HFUT_AI_DATA_DIR;
    delete env.HFUT_AI_ADMIN_TOKEN;
    const result = spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.ts')], {
      env,
      encoding: 'utf8',
      timeout: 30000,
    });

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /EADDRINUSE: port \d+ is already in use/);
    assert.equal(
      fs.readFileSync(path.join(legacy, 'webvpn-ticket.txt'), 'utf8'),
      'wengine_vpn_ticket=untouched',
      'the old data directory is neither moved nor changed',
    );
    assert.deepEqual(listTree(userDir), before, 'the failed instance left nothing behind under the user folder');
  } finally {
    await closeServer(blocker);
    removeDir(userDir);
  }
});

test('a gateway asked to serve the network without a client key refuses to start', async () => {
  const userDir = tempDir();
  try {
    const probe = http.createServer();
    const port = await listen(probe);
    await closeServer(probe);
    const env: NodeJS.ProcessEnv = { ...process.env, ...userDirEnv(userDir), HFUT_AI_HOST: '0.0.0.0', HFUT_AI_PORT: String(port) };
    delete env.HFUT_AI_CLIENT_KEY;
    delete env.HFUT_AI_DATA_DIR;
    const result = spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.ts')], {
      env,
      encoding: 'utf8',
      timeout: 30000,
    });

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Failed to start gateway: .*HFUT_AI_CLIENT_KEY/);
    assert.doesNotMatch(result.stderr, /at /, 'a refused configuration is one line, not a stack trace');
    assert.deepEqual(listTree(userDir), [], 'nothing was created on the way out');
  } finally {
    removeDir(userDir);
  }
});
