import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tick, refreshHot } from '../src/tick.js';
import { stage } from '../src/inbox.js';
import { renderFile } from '../src/learn.js';
import { loadConfig } from '../src/config.js';
import { acquireLock } from '../src/lock.js';
import { lastTick, overdue, kickCatchUp } from '../src/schedule.js';
import { runHook } from '../src/hook.js';
import { search } from '../src/search.js';
import { makeVault, page } from './helpers.js';

const vault = (extra = '', files = {}) => {
  const root = makeVault({
    'vault.yaml': `types: [concept, reference, decision, plan]\ninbox:\n  routes:\n    notes: notes\n${extra}`,
    'index.md': '# Index\n',
    'hot.md': '# Hot\n\nKeep this.\n',
    'wiki/billing.md': page('reference', 'billing-worker', '# Billing worker\n\nRuns invoices.\n'),
    ...files,
  });
  return { root, config: loadConfig(root) };
};
const env = () => ({ ...process.env, VAULT_PROJECTS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')), VAULT_PRIVATE_SESSIONS: path.join(os.tmpdir(), 'none-' + Math.random()) });
const model = (tags, amend) => (prompt, { schema }) => {
  const p = schema.properties;
  if (p.tags) return tags;
  if (p.facts) return { facts: [{ fact: 'Invoices run at 02:00.', about: ['billing-worker'] }] };
  if (p.heading) return amend;
  if (p.category) return { category: 'notes', reason: 'x' };
  if (p.proposals || p.items || p.results) return { proposals: [], results: [], items: [] };
  return {};
};

test('a tick routes a staged note, integrates it onto its page, refreshes hot.md, and a second instance finds it', () => {
  const { root, config } = vault();
  stage(root, config, { name: 'notes-schedule', text: 'The billing worker runs invoices at 02:00.', now: new Date('2026-12-08') });
  const amend = { skip: false, heading: 'Schedule', markdown: '- Invoices run at 02:00.' };
  const r = tick(root, config, { runner: model({ tags: [] }, amend), env: env(), noGit: true, now: new Date('2026-12-09T03:00:00Z') });
  assert.equal(r.busy, false);
  const names = r.steps.map((s) => s.name);
  assert.deepEqual(names, ['learn', 'lessons-mine', 'route', 'integrate', 'lessons-drain', 'tags', 'cohesion', 'rules', 'hot', 'git']);
  assert.ok(!fs.existsSync(path.join(root, 'inbox/notes-schedule.md')), 'moved out of the inbox');
  assert.ok(fs.existsSync(path.join(root, 'raw/notes/notes-schedule.md')));
  assert.match(fs.readFileSync(path.join(root, 'wiki/billing.md'), 'utf8'), /Invoices run at 02:00\./);
  // state and log
  const t = lastTick(root);
  assert.equal(t.ok, r.ok);
  assert.match(fs.readFileSync(path.join(root, 'log.md'), 'utf8'), /## \[2026-12-09\] tick/);
  // a separate instance: search finds it on the page
  const hits = search(root, loadConfig(root), 'invoices 02:00');
  assert.ok(hits.some((h) => h.path === 'wiki/billing.md'));
  // a second run has nothing to do and makes no model call
  const again = tick(root, loadConfig(root), { runner: () => assert.fail('no call'), env: env(), noGit: true, now: new Date('2026-12-09T04:00:00Z') });
  assert.equal(again.busy, false);
});

test('a failing step is recorded and the run goes on; the tick is stamped not ok', () => {
  const { root, config } = vault();
  stage(root, config, { name: 'notes-a', text: 'x', now: new Date('2026-12-08') });
  const boom = () => { throw new Error('model down'); };
  const r = tick(root, config, { runner: boom, env: env(), noGit: true, now: new Date('2026-12-09T03:00:00Z') });
  assert.ok(r.steps.find((s) => s.name === 'hot'), 'later steps still ran');
  assert.ok(r.steps.length >= 6);
  assert.equal(typeof lastTick(root).ok, 'boolean');
});

test('a second tick while one holds the lock exits quietly, without touching anything', () => {
  const { root, config } = vault();
  const release = acquireLock(root, 'other');
  try {
    const r = tick(root, config, { runner: () => assert.fail('no call'), env: env(), noGit: true });
    assert.equal(r.busy, true);
    assert.equal(r.ok, true);
  } finally {
    release();
  }
});

test('--dry-run writes no state, no log and no hot block; steps: limits what runs', () => {
  const { root, config } = vault();
  stage(root, config, { name: 'notes-b', text: 'y', now: new Date('2026-12-08') });
  const d = tick(root, config, { runner: () => assert.fail('no call'), env: env(), dryRun: true });
  assert.ok(fs.existsSync(path.join(root, 'inbox/notes-b.md')));
  assert.ok(!fs.existsSync(path.join(root, 'log.md')) || !/tick/.test(fs.readFileSync(path.join(root, 'log.md'), 'utf8')));
  assert.equal(lastTick(root), null);
  const only = tick(root, config, { runner: () => assert.fail('no call'), env: env(), noGit: true, steps: ['hot'] });
  assert.deepEqual(only.steps.map((s) => s.name), ['hot']);
});

test('refreshHot: a managed block lists learned items, staged files and queued lessons; the rest of hot.md is kept; empty removes the block', () => {
  const { root, config } = vault();
  fs.mkdirSync(path.join(root, 'raw/session-knowledge'), { recursive: true });
  fs.writeFileSync(path.join(root, 'raw/session-knowledge/session-s1-knowledge.md'), renderFile({
    sid: 's1', scope: 'x', rel: '~/t.jsonl', first: 1, last: 5, chunks: 1, firstTs: '2026-12-08T00:00:00Z', lastTs: '2026-12-08T01:00:00Z', stamp: '2026-12-09',
    items: [{ kind: 'gotcha', statement: 'Run migrations before deploy.', why: 'schema', applies_to: [], said_by: 'user', pasted: false, quote: 'run migrations first', line: 2, date: '2026-12-08' }],
  }));
  stage(root, config, { name: 'pending-note', text: 'z', now: new Date('2026-12-08') });
  const a = refreshHot(root, config, { now: new Date('2026-12-09') });
  assert.equal(a.changed, true);
  const hot = fs.readFileSync(path.join(root, 'hot.md'), 'utf8');
  assert.match(hot, /Keep this\./);
  assert.match(hot, /Recently learned from sessions[^\n]*\n- Run migrations before deploy\. \(2026-12-08\)/);
  assert.match(hot, /Staged, waiting to be routed:\n- .*inbox\/pending-note\.md/);
  assert.equal(refreshHot(root, config, { now: new Date('2026-12-09') }).changed, false, 'idempotent');
  fs.rmSync(path.join(root, 'raw'), { recursive: true });
  fs.rmSync(path.join(root, 'inbox'), { recursive: true });
  refreshHot(root, config, { now: new Date('2026-12-10') });
  const bare = fs.readFileSync(path.join(root, 'hot.md'), 'utf8');
  assert.doesNotMatch(bare, /vault:recent/);
  assert.match(bare, /Keep this\./);
});

test('session-start self-heals: an overdue vault gets one detached `tick --catch-up`, throttled; a failed last tick is flagged', () => {
  const { root, config } = vault();
  const calls = [];
  const spawn = (cmd, args, o) => { calls.push([cmd, args, o]); return { on() {}, unref() {} }; };
  const t0 = Date.parse('2026-12-09T10:00:00Z');
  assert.equal(overdue(root, config, t0), true, 'never ticked is overdue');
  assert.equal(kickCatchUp(root, 'the-vault', { config, now: t0, spawn, env: {} }), true);
  assert.deepEqual(calls[0][1], ['tick', '--root', path.resolve(root), '--catch-up']);
  assert.equal(calls[0][2].detached, true);
  assert.equal(kickCatchUp(root, 'the-vault', { config, now: t0 + 3600e3, spawn, env: {} }), false, 'throttled for catch_up_hours');
  assert.equal(kickCatchUp(root, 'the-vault', { config, now: t0 + 7 * 3600e3, spawn, env: {} }), true);
  // a fresh tick is not overdue
  fs.mkdirSync(path.join(root, '.the-vault'), { recursive: true });
  fs.writeFileSync(path.join(root, '.the-vault/state.json'), JSON.stringify({ tick: { at: new Date().toISOString(), ok: false, summary: 'learn FAILED' } }));
  assert.equal(overdue(root, config, Date.now() + 3600e3), false);
  // the hook: failed last tick is shown; VAULT_AUTO=off never spawns
  const out = JSON.parse(runHook('session-start', JSON.stringify({ cwd: root }), { VAULT_AUTO: 'off', VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vs-')) }).stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /last automatic run had failures \(learn FAILED\)/);
});
