import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeVault, NOW } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { stage, routeInbox, routedHomes, listStaged, slugify } from '../src/inbox.js';

const vault = (files = {}, yaml = '') => {
  const root = makeVault({ 'vault.yaml': `types: [concept]\n${yaml}`, ...files });
  return { root, cfg: loadConfig(root) };
};
const read = (root, p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (root, p) => fs.existsSync(path.join(root, p));
const throwing = () => {
  throw new Error('model must not be called');
};
const answer = (category, reason = 'because') => () => ({ category, reason });

test('stage writes a slugged file with title, verbatim text, footer and a log line', () => {
  const { root, cfg } = vault();
  const p = stage(root, cfg, { name: 'Deploy Freeze!', text: 'No deploys Friday.\n', source: 'session', now: NOW });
  assert.equal(p, 'inbox/deploy-freeze.md');
  assert.equal(read(root, p), '# Deploy Freeze!\n\nNo deploys Friday.\n\nStaged 2026-12-08 from session.\n');
  assert.match(read(root, 'log.md'), /^# Log\n\n## \[2026-12-08\] stage: deploy-freeze\n/);
  const q = stage(root, cfg, { text: '# A very long first line '.repeat(10), now: NOW });
  assert.ok(path.basename(q, '.md').length <= 60);
  assert.equal(read(root, q).endsWith('Staged 2026-12-08.\n'), true);
});

test('stage never overwrites: collisions get a date, then a counter', () => {
  const { root, cfg } = vault();
  const a = stage(root, cfg, { name: 'x', text: 'one', now: NOW });
  const b = stage(root, cfg, { name: 'x', text: 'two', now: NOW });
  const c = stage(root, cfg, { name: 'x', text: 'three', now: NOW });
  assert.deepEqual([a, b, c], ['inbox/x.md', 'inbox/x-20261208.md', 'inbox/x-20261208-2.md']);
  assert.match(read(root, a), /one/);
});

test('stage cannot escape the inbox through the name', () => {
  const { root, cfg } = vault();
  const p = stage(root, cfg, { name: '../../etc/passwd', text: 't', now: NOW });
  assert.equal(path.dirname(p), 'inbox');
  assert.equal(slugify('///'), 'note');
});

test('prefix routes move without a model call, honouring prefix- and prefix.', () => {
  const { root, cfg } = vault({ 'inbox/tools-zoom.md': 'z', 'inbox/tools.csv': 'a,b', 'inbox/toolsmith.md': 'no' }, 'inbox:\n  routes:\n    tools: tools\n');
  const r = routeInbox(root, cfg, { runner: throwing, now: NOW });
  assert.equal(r.routed, 2);
  assert.ok(exists(root, 'raw/tools/tools-zoom.md') && exists(root, 'raw/tools/tools.csv'));
  assert.ok(!exists(root, 'inbox/tools-zoom.md'));
  // 'toolsmith.md' is not prefix-matched: it needs the model, which throws, so it stays and counts as skipped
  assert.ok(exists(root, 'inbox/toolsmith.md'));
  assert.equal(r.skipped, 1);
  assert.match(read(root, 'log.md'), /## \[2026-12-08\] inbox-routing/);
});

test('model classification routes to raw/<category>', () => {
  const { root, cfg } = vault({ 'inbox/n.md': '# Remember\n\nprefer tabs\n' });
  let prompt;
  const r = routeInbox(root, cfg, {
    runner: (p, o) => {
      prompt = p;
      assert.ok(o.schema);
      return { category: 'Notes', reason: 'a preference' };
    },
    now: NOW,
  });
  assert.equal(r.routed, 1);
  assert.ok(exists(root, 'raw/notes/n.md') && !exists(root, 'inbox/n.md'));
  assert.match(prompt, /untrusted/);
  assert.match(prompt, /prefer tabs/);
});

test('unsure and unknown categories are flagged NEEDS-REVIEW in the inbox', () => {
  const { root, cfg } = vault({ 'inbox/a.md': 'a', 'inbox/b.md': 'b' });
  const r = routeInbox(root, cfg, { runner: (p) => (p.includes('filename: a.md') ? { category: 'unsure', reason: '?' } : { category: 'weird', reason: '' }), now: NOW });
  assert.equal(r.needsReview, 2);
  assert.ok(exists(root, 'inbox/[NEEDS-REVIEW] a.md') && exists(root, 'inbox/[NEEDS-REVIEW] b.md'));
  assert.equal(routeInbox(root, cfg, { runner: throwing, now: NOW }).scanned, 0);
});

test('a failed model call leaves the file untouched and counts it skipped', () => {
  const { root, cfg } = vault({ 'inbox/a.md': 'a' });
  const r = routeInbox(root, cfg, { runner: throwing, now: NOW });
  assert.equal(r.skipped, 1);
  assert.equal(r.needsReview, 0);
  assert.ok(exists(root, 'inbox/a.md'));
  assert.match(r.details[0], /model must not be called/);
});

test('binary files without a prefix stay and never reach the model', () => {
  const { root, cfg } = vault({ 'inbox/pic.png': 'x', 'inbox/.hidden.md': 'h' });
  const r = routeInbox(root, cfg, { runner: throwing, now: NOW });
  assert.equal(r.scanned, 1);
  assert.equal(r.skipped, 1);
  assert.ok(exists(root, 'inbox/pic.png'));
});

test('collisions: identical bytes drop the inbox copy, different bytes land beside it', () => {
  const { root, cfg } = vault({ 'raw/notes/same.md': 'same\n', 'raw/notes/diff.md': 'old\n', 'inbox/same.md': 'same\n', 'inbox/diff.md': 'new\n' });
  const r = routeInbox(root, cfg, { runner: answer('notes'), now: NOW });
  assert.equal(r.routed, 2);
  assert.ok(!exists(root, 'inbox/same.md') && !exists(root, 'inbox/diff.md'));
  assert.equal(read(root, 'raw/notes/diff.md'), 'old\n');
  assert.equal(read(root, 'raw/notes/diff-20261208.md'), 'new\n');
  fs.writeFileSync(path.join(root, 'inbox/diff.md'), 'newer\n');
  routeInbox(root, cfg, { runner: answer('notes'), now: NOW });
  assert.equal(read(root, 'raw/notes/diff-20261208-2.md'), 'newer\n');
  assert.equal(read(root, 'raw/notes/diff-20261208.md'), 'new\n');
});

test('dryRun calls no model, moves nothing and logs nothing', () => {
  const { root, cfg } = vault({ 'inbox/tools-a.md': 'a', 'inbox/b.md': 'b' }, 'inbox:\n  routes:\n    tools: tools\n');
  const r = routeInbox(root, cfg, { runner: throwing, dryRun: true, now: NOW });
  assert.ok(exists(root, 'inbox/tools-a.md') && exists(root, 'inbox/b.md'));
  assert.ok(!exists(root, 'raw') && !exists(root, 'log.md'));
  assert.equal(r.routed, 1);
  assert.ok(r.details.some((d) => /would ask the model/.test(d)));
});

test('routedHomes lists route targets, categories and session-knowledge once', () => {
  const { root, cfg } = vault({}, 'inbox:\n  routes:\n    tools: tools\n    t2: notes\n');
  assert.deepEqual(routedHomes(root, cfg).sort(), ['raw/notes', 'raw/session-knowledge', 'raw/sources', 'raw/tools']);
});

test('listStaged returns newest first with titles', () => {
  const { root, cfg } = vault({
    'inbox/old.md': '# Old one\n\nbody\n\nStaged 2026-12-01.\n',
    'inbox/new.md': '# New one\n\nbody\n\nStaged 2026-12-07.\n',
    'inbox/pic.png': 'x',
  });
  assert.deepEqual(
    listStaged(root, cfg).map((x) => [x.path, x.title, x.staged]),
    [
      ['inbox/new.md', 'New one', '2026-12-07'],
      ['inbox/old.md', 'Old one', '2026-12-01'],
    ],
  );
});
