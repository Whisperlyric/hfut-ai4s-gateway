import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string): string =>
  fs.readFileSync(path.join(ROOT, relative), 'utf8').replace(/\r\n/g, '\n');

// The facts every doc and example has to agree on. Change them here, then make the files match.
const MODELS = ['Qwen3.8-Flash', 'DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash'];
const GATEWAY_URL = 'http://127.0.0.1:8787/v1';
const KEY_ENV = 'HFUT_API_KEY';

/** Markdown pages a reader or a contributor may open. */
const PAGES = [
  'README.md',
  'CONTRIBUTING.md',
  'docs/clients.md',
  'docs/configuration.md',
  'docs/development.md',
  'cc-switch/README.md',
];
/** Pages and examples that tell a reader which models, address and key variable to use. */
const CLIENT_DOCS = [
  'README.md',
  'docs/clients.md',
  'cc-switch/README.md',
  'dsh-provider.example.yml',
  'cc-switch/dsh-settings.example.json',
];

const readAll = (names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, read(name)]));

/** Fenced code blocks in one language, with the indentation a list item gave them removed. */
function fencedBlocks(markdown: string, language: string): string[] {
  const pattern = new RegExp(`^([ \\t]*)\`\`\`${language}\\n([\\s\\S]*?)^\\1\`\`\`$`, 'gm');
  return [...markdown.matchAll(pattern)].map((match) =>
    match[2].replace(new RegExp(`^${match[1]}`, 'gm'), ''),
  );
}

/** Model ids in the order they first appear; names like "DeepSeek Harness" do not count. */
function modelNames(text: string): string[] {
  return [...new Set(text.match(/Qwen\d[\w.\-]*|(?:DeepSeek|GLM)-\w[\w.\-]*/g) ?? [])];
}

/** Link targets of a markdown page, absolute URLs left out. */
function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map(([, target]) => target)
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

/** The ids GitHub gives to a page's headings. */
function headingIds(markdown: string): Set<string> {
  return new Set(
    [...markdown.matchAll(/^#{1,6} +(.+)$/gm)].map(([, heading]) =>
      heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-'),
    ),
  );
}

test('the docs and the example configs tell the same story', () => {
  const docs = readAll([...new Set([...CLIENT_DOCS, ...PAGES])]);
  const everything = Object.values(docs).join('\n');

  // The DSH snippet is the example file, so there is one place to edit.
  assert.deepEqual(fencedBlocks(docs['docs/clients.md'], 'yaml'), [docs['dsh-provider.example.yml']]);

  for (const name of CLIENT_DOCS) {
    assert.deepEqual(modelNames(docs[name]).sort(), [...MODELS].sort(), `${name} names the same models, and only those`);
    assert.ok(docs[name].includes(GATEWAY_URL), `${name} names the gateway address`);
    assert.ok(docs[name].includes(KEY_ENV), `${name} names the variable that holds the API key`);
  }
  // Prose may mention models in any order; the examples list them in one fixed order.
  const yamlIds = [...docs['dsh-provider.example.yml'].matchAll(/^\s*- id: (\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(yamlIds, MODELS);
  assert.deepEqual(Object.keys(JSON.parse(docs['cc-switch/dsh-settings.example.json']).models), MODELS);

  // Replaced values that must not come back from an old copy.
  assert.doesNotMatch(everything, /HFUT AI \(local gateway\)/, 'the provider was renamed');
  assert.doesNotMatch(everything, /127\.0\.0\.1:(?!8787\b|15721\b)\d+/, 'stray port; 15721 is the CC Switch proxy');
  assert.doesNotMatch(everything, /All Rights Reserved/, 'the license is MIT + NO CLAUDE');
  assert.match(docs['README.md'], /MIT \+ NO CLAUDE/, 'the README names the license');

  // The prose warns about `wire_api = "chat"`, which current Codex rejects; nothing to copy may still use it.
  const copyable = PAGES.flatMap((name) => fencedBlocks(docs[name], '[\\w-]*')).join('\n');
  assert.doesNotMatch(copyable, /wire_api/, 'a code block tells Codex to use a setting it no longer accepts');
  for (const name of ['dsh-provider.example.yml', 'cc-switch/dsh-settings.example.json'] as const) {
    assert.doesNotMatch(docs[name], /wire_api/, `${name} carries no Codex setting`);
  }
});

test('the docs link to pages and sections that exist', () => {
  const pages = readAll(PAGES);
  for (const [name, markdown] of Object.entries(pages)) {
    for (const target of linkTargets(markdown)) {
      const [file, anchor] = target.split('#');
      const resolved = file
        ? path.resolve(path.dirname(path.join(ROOT, name)), decodeURIComponent(file))
        : path.join(ROOT, name);
      assert.ok(fs.existsSync(resolved), `${name} links to ${target}, which is missing`);
      if (anchor) {
        const ids = headingIds(read(path.relative(ROOT, resolved)));
        assert.ok(ids.has(anchor), `${name} links to ${target}; the page has no such heading`);
      }
    }
  }
  // The README is the entry page: every document is one click away.
  const docPages = fs.readdirSync(path.join(ROOT, 'docs')).filter((name) => name.endsWith('.md'));
  for (const page of docPages) {
    assert.ok(pages['README.md'].includes(`](docs/${page})`), `the README links to docs/${page}`);
  }
});

test('the configuration doc lists what the code reads and serves', () => {
  const source = fs
    .readdirSync(path.join(ROOT, 'src'))
    .map((name) => read(path.join('src', name)))
    .join('\n');
  const config = read('docs/configuration.md');
  const found = (text: string, pattern: RegExp): string[] => [...new Set(text.match(pattern) ?? [])].sort();
  assert.deepEqual(
    found(config, /HFUT_AI_[A-Z0-9_]+/g),
    found(source, /HFUT_AI_[A-Z0-9_]+/g),
    'the doc and the code name the same HFUT_AI_* variables',
  );
  assert.deepEqual(
    found(config, /\/(?:admin\/\w+|panel\/\w+|health)\b/g),
    found(source, /\/(?:admin\/\w+|panel\/\w+|health)\b/g),
    'the doc and the code name the same endpoints',
  );
});

test('the built-in model list is the one the docs and examples name', () => {
  const source = read(path.join('src', 'models-cache.ts'));
  const builtIn = [...source.matchAll(/'((?:Qwen|DeepSeek|GLM)[\w.\-]*)'/g)].map((match) => match[1]);
  assert.deepEqual(builtIn, MODELS, 'a model the platform no longer offers is changed here and in the docs together');
});
