import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVault, page, NOW } from './helpers.js';
import { lint } from '../src/lint.js';
import { loadConfig } from '../src/config.js';

const by = (f, check) => f.filter((x) => x.check === check);
const run = (root) => lint(root, loadConfig(root), { now: NOW });
const fresh = 'verified: 2026-12-01\n';

test('the demo the-vault lints clean', () => {
  const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../examples/demo-vault');
  const findings = lint(demo, loadConfig(demo), { now: NOW });
  assert.deepEqual(findings, []);
});

test('frontmatter errors: missing, bad type, no about', () => {
  const root = makeVault({
    'index.md': '[a](wiki/a.md) [b](wiki/b.md) [c](wiki/c.md)\n',
    'wiki/a.md': '# no frontmatter\n',
    'wiki/b.md': '---\ntype: nonsense\nabout: [x]\n---\n# b\n',
    'wiki/c.md': '---\ntype: concept\n---\n# c\n',
  });
  const f = by(run(root), 'frontmatter');
  assert.equal(f.length, 3);
  assert.ok(f.every((x) => x.level === 'error'));
});

test('broken relative links and doc tags are errors; links in code fences are ignored', () => {
  const root = makeVault({
    'index.md': '[ok](wiki/a.md)\n',
    'wiki/a.md': page('concept', 'a', '# A\n[gone](missing.md) [doc: raw/none.md]\n```\n[ignored](nope.md)\n```\n', fresh),
  });
  const f = by(run(root), 'links');
  assert.equal(f.length, 2);
  assert.ok(!f.some((x) => x.message.includes('nope.md')));
});

test('orphans: unlinked page warns, page named by path counts as reachable', () => {
  const root = makeVault({
    'index.md': 'mentions wiki/named.md by path\n',
    'wiki/lonely.md': page('concept', 'l', '# L\n', fresh),
    'wiki/named.md': page('concept', 'n', '# N\n', fresh),
  });
  const o = by(run(root), 'orphans');
  assert.deepEqual(o.map((x) => x.path), ['wiki/lonely.md']);
  assert.equal(o[0].level, 'warning');
});

test('staleness warns on old verified date', () => {
  const root = makeVault({
    'index.md': '[a](wiki/a.md)\n',
    'wiki/a.md': page('concept', 'a', '# A\n', 'verified: 2026-01-01\n'),
  });
  assert.equal(by(run(root), 'staleness').length, 1);
});

test('bad trigger is an error', () => {
  const root = makeVault({
    'index.md': '[a](wiki/a.md)\n',
    'wiki/a.md': page('runbook', 'a', '# A\n<!-- vault:trigger path="(" -->\n## S\nx\n', fresh),
  });
  assert.equal(by(run(root), 'triggers').length, 1);
});

test('raw immutability: editing a committed raw file is an error, adding one is not', () => {
  const root = makeVault({ 'index.md': '# i\n', 'raw/one.md': 'original\n' });
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(root, 'raw/two.md'), 'new\n');
  assert.equal(by(run(root), 'raw-immutable').length, 0);
  fs.writeFileSync(path.join(root, 'raw/one.md'), 'changed\n');
  const f = by(run(root), 'raw-immutable');
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'raw/one.md');
});

test('links and doc tags inside inline code are examples, not citations', () => {
  const root = makeVault({
    'index.md': '[a](wiki/a.md)\n',
    'wiki/a.md': page('concept', 'a', '# A\nWrite `[doc: raw/example.md]` or `[x](nope.md)` like this.\n', fresh),
  });
  assert.equal(by(run(root), 'links').length, 0);
});
