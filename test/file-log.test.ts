import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FileLog } from '../src/file-log.ts';
import { removeDir, tempDir } from './helpers.ts';

test('FileLog appends lines and keeps one rotated file', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'gateway.log');
    const log = new FileLog(file, 4096);
    for (let i = 0; i < 60; i++) log.write(`${i} ${'x'.repeat(100)}`);

    const current = fs.readFileSync(file, 'utf8');
    const rotated = fs.readFileSync(`${file}.1`, 'utf8');
    assert.ok(Buffer.byteLength(current) <= 4096, 'the current file stays within the limit');
    assert.ok(Buffer.byteLength(rotated) <= 4096, 'the rotated file stays within the limit');
    assert.match(current, /\n59 x+\n$/, 'the newest line is in the current file');
    assert.ok(Number(current.split(' ')[0]) > Number(rotated.split(' ')[0]), 'the rotated file holds older lines');

    // A new instance over an existing file keeps appending to it.
    new FileLog(file, 4096).write('after restart');
    assert.match(fs.readFileSync(file, 'utf8'), /after restart\n$/);
  } finally {
    removeDir(dir);
  }
});

test('FileLog never throws when the log cannot be written', () => {
  const dir = tempDir();
  try {
    const log = new FileLog(path.join(dir, 'missing', 'gateway.log'));
    assert.doesNotThrow(() => log.write('a line'));
  } finally {
    removeDir(dir);
  }
});
