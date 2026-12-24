import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { closeServer, listen, removeDir, tempDir } from './helpers.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Runs the real entry point. Every per-user location points at a temporary folder, so the
// default data directory lands there whatever the test machine has in its real one.
test('an instance that cannot get its port leaves the data directory alone', async () => {
  const userDir = tempDir();
  const blocker = http.createServer();
  try {
    const port = await listen(blocker);
    const legacy = path.join(userDir, 'hfut-ai-gateway');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'webvpn-ticket.txt'), 'wengine_vpn_ticket=untouched');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LOCALAPPDATA: userDir,
      HOME: userDir,
      USERPROFILE: userDir,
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
    assert.equal(fs.existsSync(path.join(userDir, pkg.name)), false, 'no new data directory is created');
  } finally {
    await closeServer(blocker);
    removeDir(userDir);
  }
});
