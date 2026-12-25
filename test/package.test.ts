import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasCompiler = fs.existsSync(path.join(ROOT, 'node_modules', 'typescript'));

/** npm's own entry point where the usual Node layout keeps it, so that no shell is involved on Windows. */
function npm(args: string[], cwd: string): SpawnSyncReturns<string> {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  return spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
}

/** A port that was free a moment ago. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function removeDir(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

// Node strips types only outside node_modules, so a package that ships .ts files installs
// fine and then fails on the first run. This packs, installs and runs the real thing.
test(
  'a packed and installed copy runs from its compiled files alone',
  { skip: !hasCompiler && 'needs the dev dependencies: run npm ci first', timeout: 120000 },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-ai4s-pack-'));
    let server: ReturnType<typeof spawn> | null = null;
    try {
      // `npm pack` runs the prepare script, which builds dist/.
      const packed = npm(['pack', '--pack-destination', tmp, '--json'], ROOT);
      assert.equal(packed.status, 0, packed.stderr);
      const files = (JSON.parse(packed.stdout)[0].files as { path: string }[]).map((file) => file.path);

      assert.deepEqual(
        [...new Set(files.map((file) => file.split('/')[0]))].sort(),
        ['LICENSE', 'README.md', 'bin', 'dist', 'package.json', 'scripts'],
        'the package holds the compiled gateway and nothing else',
      );
      assert.ok(files.every((file) => !file.startsWith('src/')), 'sources stay out: they cannot run from node_modules');
      assert.ok(files.includes('scripts/start-hidden.ps1'), 'the logon autostart ships with the gateway');

      const prefix = path.join(tmp, 'prefix');
      const tarball = JSON.parse(packed.stdout)[0].filename as string;
      const installed = npm(['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', tarball], tmp);
      assert.equal(installed.status, 0, installed.stderr);
      const bin = path.join(prefix, 'node_modules', pkg.name, 'bin', 'hfut-ai4s-gateway.js');

      const version = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
      assert.equal(version.status, 0, version.stderr);
      assert.equal(version.stdout.trim(), `${pkg.name} ${pkg.version}`);

      // The compiled server, started the way the installed command line starts it.
      const port = await freePort();
      const dataDir = path.join(tmp, 'data');
      server = spawn(process.execPath, [path.join(prefix, 'node_modules', pkg.name, 'dist', 'index.js')], {
        env: { ...process.env, HFUT_AI_PORT: String(port), HFUT_AI_DATA_DIR: dataDir },
        stdio: 'ignore',
      });
      let health: any = null;
      for (let i = 0; i < 80 && !health; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        health = await fetch(`http://127.0.0.1:${port}/health`).then(
          (response) => response.json(),
          () => null,
        );
      }
      assert.equal(health?.name, pkg.name, 'the compiled server starts and answers /health');
      assert.equal(fs.existsSync(path.join(dataDir, 'admin-token.txt')), true, 'it set up its data directory');
    } finally {
      server?.kill();
      removeDir(tmp);
    }
  },
);
