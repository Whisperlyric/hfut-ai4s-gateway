import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { defaultDataDir, loadConfig } from '../src/config.ts';
import { removeDir, tempDir } from './helpers.ts';

const SAVED = ['LOCALAPPDATA', 'HOME', 'USERPROFILE', 'HFUT_AI_DATA_DIR'] as const;

/** Points every per-user location at `dir`, so the default data directory lands inside the test's temporary folder. */
function isolateUserDirs(dir: string): () => void {
  const saved = SAVED.map((name) => [name, process.env[name]] as const);
  process.env.LOCALAPPDATA = dir;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  delete process.env.HFUT_AI_DATA_DIR;
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

test('the default data directory is named after the package', () => {
  const dir = tempDir();
  const restore = isolateUserDirs(dir);
  try {
    assert.equal(defaultDataDir(), path.join(dir, pkg.name));
  } finally {
    restore();
    removeDir(dir);
  }
});

test('the pre-rename data directory is moved on the first start', () => {
  const dir = tempDir();
  const restore = isolateUserDirs(dir);
  try {
    const target = defaultDataDir();
    const legacy = path.join(path.dirname(target), 'hfut-ai-gateway');
    fs.mkdirSync(path.join(legacy, 'browser-profile'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'webvpn-ticket.txt'), 'wengine_vpn_ticket=moved');

    const config = loadConfig();
    assert.equal(config.dataDir, target);
    assert.equal(config.dataDirMovedFrom, legacy);
    assert.equal(fs.readFileSync(path.join(target, 'webvpn-ticket.txt'), 'utf8'), 'wengine_vpn_ticket=moved');
    assert.equal(fs.existsSync(path.join(target, 'browser-profile')), true);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(config.logFile, path.join(target, 'gateway.log'));

    assert.equal(loadConfig().dataDirMovedFrom, null, 'the next start has nothing to move');
  } finally {
    restore();
    removeDir(dir);
  }
});

test('nothing is moved when there is no pre-rename directory', () => {
  const dir = tempDir();
  const restore = isolateUserDirs(dir);
  try {
    assert.equal(loadConfig().dataDirMovedFrom, null);
  } finally {
    restore();
    removeDir(dir);
  }
});

test('an explicit data directory leaves the pre-rename directory alone', () => {
  const dir = tempDir();
  const restore = isolateUserDirs(dir);
  try {
    const legacy = path.join(dir, 'hfut-ai-gateway');
    fs.mkdirSync(legacy, { recursive: true });

    const byOverride = loadConfig({ dataDir: path.join(dir, 'override') });
    assert.equal(byOverride.dataDirMovedFrom, null);

    process.env.HFUT_AI_DATA_DIR = path.join(dir, 'from-env');
    const byEnv = loadConfig();
    assert.equal(byEnv.dataDir, path.join(dir, 'from-env'));
    assert.equal(byEnv.dataDirMovedFrom, null);

    assert.equal(fs.existsSync(legacy), true);
    assert.equal(fs.existsSync(path.join(dir, pkg.name)), false);
  } finally {
    restore();
    removeDir(dir);
  }
});
