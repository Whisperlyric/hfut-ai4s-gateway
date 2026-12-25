import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { defaultDataDir, loadConfig } from '../src/config.ts';
import { isolateUserDirs, removeDir, tempDir } from './helpers.ts';

/** Where each platform keeps per-user application data, below the user folder. */
const PER_USER_DATA: Record<string, string[]> = {
  win32: [],
  darwin: ['Library', 'Application Support'],
  linux: ['.local', 'share'],
};

test('the default data directory follows the platform convention and is named after the package', () => {
  const dir = tempDir();
  const restore = isolateUserDirs(dir);
  // Every branch runs on every machine, so a change to one of them shows up before CI does.
  const realPlatform = process.platform;
  const pretend = (platform: string): void => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  };
  try {
    for (const [platform, parts] of Object.entries(PER_USER_DATA)) {
      pretend(platform);
      assert.equal(defaultDataDir(), path.join(dir, ...parts, pkg.name), platform);
    }
  } finally {
    pretend(realPlatform);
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
    // Where a start with defaults would look for the pre-rename directory.
    const target = defaultDataDir();
    const legacy = path.join(path.dirname(target), 'hfut-ai-gateway');
    fs.mkdirSync(legacy, { recursive: true });

    const byOverride = loadConfig({ dataDir: path.join(dir, 'override') });
    assert.equal(byOverride.dataDirMovedFrom, null);

    process.env.HFUT_AI_DATA_DIR = path.join(dir, 'from-env');
    const byEnv = loadConfig();
    assert.equal(byEnv.dataDir, path.join(dir, 'from-env'));
    assert.equal(byEnv.dataDirMovedFrom, null);

    assert.equal(fs.existsSync(legacy), true);
    assert.equal(fs.existsSync(target), false);
  } finally {
    restore();
    removeDir(dir);
  }
});
