import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { autostartFile, launchAgentPlist, main, serverEntry, systemdUnit, type CliIo, type CommandResult } from '../src/cli.ts';
import { resolveConfig } from '../src/config.ts';
import { removeDir, tempDir } from './helpers.ts';

function collector(): { lines: string[]; print(line: string): void } {
  const lines: string[] = [];
  return { lines, print: (line) => lines.push(line) };
}

const text = (out: ReturnType<typeof collector>): string => out.lines.join('\n');

/** Stands in for launchctl and systemctl, and remembers what it was asked. */
function fakeSystem(answerFor: Record<string, CommandResult> = {}): {
  run: NonNullable<CliIo['run']>;
  calls: string[];
} {
  const calls: string[] = [];
  const run: NonNullable<CliIo['run']> = (file, args) => {
    const line = [file, ...args].join(' ');
    calls.push(line);
    return answerFor[line] ?? { status: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

const config = (dir: string) => resolveConfig({ dataDir: path.join(dir, 'data'), port: 0 });
const LABEL = 'io.github.whisperlyric.hfut-ai4s-gateway';
const UNIT = 'hfut-ai4s-gateway.service';

/** Keeps XDG_CONFIG_HOME inside the temporary home so a test never writes into the runner's config. */
function isolateXdgConfigHome(home: string): () => void {
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  return () => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  };
}

test('autostart on macOS writes a LaunchAgent and loads it', async () => {
  const home = tempDir();
  const system = fakeSystem();
  const io = { platform: 'darwin' as NodeJS.Platform, homeDir: home, uid: 501, run: system.run, config: config(home) };
  const file = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  try {
    const off = collector();
    assert.equal(await main(['autostart', 'status'], { ...off, ...io }), 0);
    assert.match(text(off), /未开启/);

    const on = collector();
    assert.equal(await main(['autostart', 'on'], { ...on, ...io }), 0, text(on));
    assert.match(text(on), /已开启：登录 macOS 后在后台静默启动网关。/);
    const plist = fs.readFileSync(file, 'utf8');
    assert.match(plist, /<key>Label<\/key>\s*<string>io\.github\.whisperlyric\.hfut-ai4s-gateway<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.ok(plist.includes(`<string>${process.execPath}</string>`), 'the node that runs the command starts the gateway');
    assert.ok(plist.includes(`<string>${serverEntry()}</string>`));
    assert.ok(plist.includes(`<string>${path.join(home, 'data', 'gateway.log')}</string>`), 'output goes next to the log');
    assert.deepEqual(system.calls, [
      `launchctl bootout gui/501/${LABEL}`,
      `launchctl bootstrap gui/501 ${file}`,
    ]);

    const status = collector();
    assert.equal(await main(['autostart', 'status'], { ...status, ...io }), 0);
    assert.match(text(status), new RegExp(`已开启：.*${LABEL}\\.plist`));
    assert.equal(system.calls[system.calls.length - 1], `launchctl print gui/501/${LABEL}`);

    system.calls.length = 0;
    const cancelled = collector();
    assert.equal(await main(['autostart', 'off'], { ...cancelled, ...io }), 0);
    assert.match(text(cancelled), /已取消登录自启。/);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(system.calls, [`launchctl bootout gui/501/${LABEL}`]);
  } finally {
    removeDir(home);
  }
});

test('autostart on Linux writes a systemd user unit and enables it', async () => {
  const home = tempDir();
  const restoreXdg = isolateXdgConfigHome(home);
  const system = fakeSystem();
  const io = { platform: 'linux' as NodeJS.Platform, homeDir: home, run: system.run, config: config(home) };
  const file = path.join(home, '.config', 'systemd', 'user', UNIT);
  try {
    const on = collector();
    assert.equal(await main(['autostart', 'on'], { ...on, ...io }), 0, text(on));
    assert.match(text(on), /已开启：登录 Linux 后在后台启动网关。/);
    const unit = fs.readFileSync(file, 'utf8');
    assert.match(unit, /\[Install\]\nWantedBy=default\.target/);
    assert.match(unit, /Restart=on-failure/);
    assert.ok(unit.includes(`ExecStart="${process.execPath}" "${serverEntry()}"`));
    assert.deepEqual(system.calls, ['systemctl --user daemon-reload', `systemctl --user enable --now ${UNIT}`]);

    const status = collector();
    assert.equal(await main(['autostart', 'status'], { ...status, ...io }), 0, text(status));
    assert.match(text(status), /已开启：.*hfut-ai4s-gateway\.service/);
    assert.equal(system.calls[system.calls.length - 1], `systemctl --user is-enabled ${UNIT}`);

    system.calls.length = 0;
    const cancelled = collector();
    assert.equal(await main(['autostart', 'off'], { ...cancelled, ...io }), 0);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(system.calls, [`systemctl --user disable --now ${UNIT}`, 'systemctl --user daemon-reload']);
  } finally {
    restoreXdg();
    removeDir(home);
  }
});

test('autostart status reports a Linux unit that systemd disabled', async () => {
  const home = tempDir();
  const restoreXdg = isolateXdgConfigHome(home);
  const io = { platform: 'linux' as NodeJS.Platform, homeDir: home, run: fakeSystem().run, config: config(home) };
  try {
    assert.equal(await main(['autostart', 'on'], { ...collector(), ...io }), 0);
    const disabled = fakeSystem({
      [`systemctl --user is-enabled ${UNIT}`]: { status: 1, stdout: 'disabled\n', stderr: '' },
    });
    const out = collector();
    assert.equal(await main(['autostart', 'status'], { ...out, ...io, run: disabled.run }), 0);
    assert.match(text(out), /已安装但未启用/);
  } finally {
    restoreXdg();
    removeDir(home);
  }
});

test('autostart status reports a macOS agent that launchd has not loaded', async () => {
  const home = tempDir();
  const io = {
    platform: 'darwin' as NodeJS.Platform,
    homeDir: home,
    uid: 501,
    run: fakeSystem().run,
    config: config(home),
  };
  try {
    assert.equal(await main(['autostart', 'on'], { ...collector(), ...io }), 0);
    const unloaded = fakeSystem({
      [`launchctl print gui/501/${LABEL}`]: { status: 113, stdout: '', stderr: 'Could not find service' },
    });
    const out = collector();
    assert.equal(await main(['autostart', 'status'], { ...out, ...io, run: unloaded.run }), 0);
    assert.match(text(out), /已安装但未加载/);
  } finally {
    removeDir(home);
  }
});

test('autostart leaves nothing behind when the system will not load the entry', async () => {
  const home = tempDir();
  const restoreXdg = isolateXdgConfigHome(home);
  try {
    const refusing = fakeSystem({ 'systemctl --user enable --now hfut-ai4s-gateway.service': { status: 1, stdout: '', stderr: 'Failed to enable' } });
    const out = collector();
    assert.equal(
      await main(['autostart', 'on'], { platform: 'linux', homeDir: home, run: refusing.run, config: config(home), ...out }),
      1,
    );
    assert.match(text(out), /设置失败：Failed to enable/);
    assert.equal(fs.existsSync(path.join(home, '.config', 'systemd', 'user', UNIT)), false, 'status will not claim it is on');

    const missing = fakeSystem({
      'launchctl bootstrap gui/501 /no/such/dir': {
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawn launchctl ENOENT'), { code: 'ENOENT' }),
      },
    });
    const elsewhere = collector();
    assert.equal(
      await main(['autostart', 'on'], {
        platform: 'freebsd',
        homeDir: home,
        uid: 501,
        run: missing.run,
        config: config(home),
        ...elsewhere,
      }),
      1,
    );
    assert.match(text(elsewhere), /登录自启目前支持 Windows、macOS 和 Linux。/);
    assert.deepEqual(missing.calls, [], 'nothing is run for a platform that has no entry');
  } finally {
    restoreXdg();
    removeDir(home);
  }
});

test('the entries escape what they write and name the package', () => {
  const savedXdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  try {
    assert.match(launchAgentPlist('/Applications/A&B/node', '/opt/x/y', '/root<home>', '/log>file'), /A&amp;B\/node/);
    assert.match(launchAgentPlist('/n', '/e', '/root<home>', '/l'), /\/root&lt;home&gt;/);
    assert.match(launchAgentPlist('/n', '/e', '/r', '/log>file'), /\/log&gt;file/);
    assert.equal(
      autostartFile('/home/u', 'linux', ''),
      path.join('/home/u', '.config', 'systemd', 'user', 'hfut-ai4s-gateway.service'),
    );
    assert.match(systemdUnit('/n', '/e', '/r'), /Description=HFUT AI4S local gateway/);
  } finally {
    if (savedXdg !== undefined) process.env.XDG_CONFIG_HOME = savedXdg;
  }
});
