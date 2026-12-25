import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KNOWN_MODELS, ModelsCache, isModelList } from '../src/models-cache.ts';
import { removeDir, tempDir } from './helpers.ts';

test('isModelList wants a non-empty list of entries that each have an id', () => {
  assert.equal(isModelList('{"data":[{"id":"m"}]}'), true);
  assert.equal(isModelList(Buffer.from('{"object":"list","data":[{"id":"m"}]}')), true);
  assert.equal(isModelList({ data: [{ id: 'm' }] }), true);
  for (const value of ['{"data":[]}', '{"data":[{"name":"m"}]}', '{"error":{}}', 'not json', null, undefined, 42]) {
    assert.equal(isModelList(value), false, String(value));
  }
});

test('the model list starts built in, learns from the platform, and survives a restart', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'models-cache.json');
    const cache = new ModelsCache(file);
    const ids = (body: Buffer): string[] => JSON.parse(body.toString('utf8')).data.map((entry: any) => entry.id);

    assert.deepEqual(ids(cache.get()), KNOWN_MODELS);
    assert.equal(fs.existsSync(file), false, 'nothing is written before there is something worth keeping');

    cache.set(Buffer.from('{"object":"list","data":[{"id":"Model-A"},{"id":"Model-B"}]}'));
    assert.deepEqual(ids(cache.get()), ['Model-A', 'Model-B']);
    assert.deepEqual(ids(new ModelsCache(file).get()), ['Model-A', 'Model-B'], 'the next process starts with it');

    cache.set(Buffer.from('{"error":{"message":"nope"}}'));
    assert.deepEqual(ids(cache.get()), ['Model-A', 'Model-B'], 'an error page is not a model list');

    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(ids(new ModelsCache(file).get()), KNOWN_MODELS, 'a damaged cache falls back to the built-in list');
  } finally {
    removeDir(dir);
  }
});
