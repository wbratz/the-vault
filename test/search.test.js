import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeVault, page, NOW } from './helpers.js';
import { search, tokenize, formatResults } from '../src/search.js';
import { loadConfig } from '../src/config.js';

test('tokenize splits separators and camelCase and keeps the joined form', () => {
  const t = tokenize('retry_policy RetryPolicy');
  for (const w of ['retry', 'policy', 'retrypolicy']) assert.ok(t.includes(w), w);
});

const files = {
  'wiki/a.md': page('decision', 'retries', '# Retry policy\n\nBackoff is exponential. Retries are capped.\n', 'verified: 2026-12-01\n'),
  'wiki/b.md': page('concept', 'keys', '# Idempotency keys\n\nA key makes a retry safe to repeat.\n', 'verified: 2026-12-01\n'),
  'wiki/c.md': page('concept', 'misc', '# Gardening\n\nTomatoes like sun.\n', 'verified: 2026-12-01\n'),
  'raw/r.md': '# Raw note\n\nretry backoff raw detail\n',
};

test('all-terms matches rank first, then partial matches fill in', () => {
  const root = makeVault(files);
  const r = search(root, loadConfig(root), 'retry backoff', { now: NOW });
  assert.equal(r[0].path, 'wiki/a.md');
  assert.equal(r[0].partial, false);
  assert.ok(r.some((x) => x.path === 'wiki/b.md' && x.partial));
  assert.ok(!r.some((x) => x.path === 'wiki/c.md'));
});

test('raw is excluded unless asked for', () => {
  const root = makeVault(files);
  assert.ok(!search(root, loadConfig(root), 'raw detail', { now: NOW }).some((x) => x.path.startsWith('raw/')));
  assert.ok(search(root, loadConfig(root), 'raw detail', { now: NOW, raw: true }).some((x) => x.path === 'raw/r.md'));
});

test('title and about matches outrank a body-only mention', () => {
  const root = makeVault({
    'wiki/t.md': page('concept', 'caching', '# Caching\n\nShort.\n', 'verified: 2026-12-01\n'),
    'wiki/u.md': page('concept', 'other', '# Other\n\nSome text. caching is mentioned once in passing.\n', 'verified: 2026-12-01\n'),
  });
  assert.equal(search(root, loadConfig(root), 'caching', { now: NOW })[0].path, 'wiki/t.md');
});

test('flags a stale page and prints the no-match hint', () => {
  const root = makeVault({ 'wiki/o.md': page('concept', 'old', '# Old thing\n\nbody\n', 'verified: 2026-01-01\n') });
  const r = search(root, loadConfig(root), 'old', { now: NOW });
  assert.ok(r[0].stale > 90);
  assert.match(formatResults(r, 'old'), /stale: \d+d old, re-check/);
  assert.match(formatResults([], 'zzz'), /retry with the concept/);
});

test('limit is respected', () => {
  const root = makeVault(files);
  assert.equal(search(root, loadConfig(root), 'retry backoff key', { now: NOW, limit: 1 }).length, 1);
});

test('source lane: a staged note is found by default, and drops out once a wiki page cites it', () => {
  const root = makeVault({
    'inbox/deploy-freeze.md': '# Deploy freeze\n\nNo deploys on Fridays after noon.\n\nStaged 2026-12-08.\n',
    'raw/notes/old-note.md': '# Old note\n\nzebra crossing detail\n',
  });
  const cfg = loadConfig(root);
  const r = search(root, cfg, 'deploys fridays', { now: NOW });
  assert.equal(r[0].path, 'inbox/deploy-freeze.md');
  assert.equal(r[0].lane, 'source');
  assert.match(formatResults(r, 'x'), /source: not on a wiki page yet/);
  assert.ok(search(root, cfg, 'zebra', { now: NOW }).some((x) => x.path === 'raw/notes/old-note.md'));

  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki/freeze.md'), page('concept', 'deploys', '# Freeze\n\nSee inbox/deploy-freeze.md for the origin.\n'));
  fs.writeFileSync(path.join(root, 'wiki/zebra.md'), page('concept', 'misc', '# Misc\n\nFrom old-note.md.\n'));
  assert.ok(!search(root, cfg, 'deploys fridays', { now: NOW }).some((x) => x.path === 'inbox/deploy-freeze.md'));
  assert.ok(!search(root, cfg, 'zebra', { now: NOW }).some((x) => x.path === 'raw/notes/old-note.md'));
  const rawHit = search(root, cfg, 'deploys fridays', { now: NOW, raw: true }).find((x) => x.path === 'inbox/deploy-freeze.md');
  assert.ok(rawHit);
  assert.notEqual(rawHit.lane, 'source');
});

test('source lane: a curated page outranks an equal match in the lane', () => {
  const root = makeVault({
    'wiki/q.md': page('concept', 'quokka', '# Quokka habits\n\nQuokka habits are documented here.\n', 'verified: 2026-12-01\n'),
    'inbox/q.md': '# Quokka habits\n\nQuokka habits are documented here.\n',
  });
  const r = search(root, loadConfig(root), 'quokka habits', { now: NOW });
  assert.equal(r[0].path, 'wiki/q.md');
  assert.equal(r[1].path, 'inbox/q.md');
  assert.ok(r[0].score > r[1].score);
});

test('source lane: session knowledge stays in the lane even when a page cites it', () => {
  const root = makeVault({
    'raw/session-knowledge/s.md': '# Session\n\nokapi gotcha\n',
    'wiki/c.md': page('concept', 'x', '# X\n\nsee s.md\n'),
  });
  const r = search(root, loadConfig(root), 'okapi', { now: NOW });
  assert.equal(r[0].lane, 'source');
});
