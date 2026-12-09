import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readTurns, chunk, verify, learnSession, pick, buildPrompt } from '../src/learn.js';
import { loadConfig } from '../src/config.js';
import { search } from '../src/search.js';
import { lint } from '../src/lint.js';
import { encodeCwd } from '../src/recent.js';
import { makeVault } from './helpers.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'the-vault.js');
const ts = (min) => new Date(Date.now() - min * 60000).toISOString();
const line = (o) => JSON.stringify(o);

function config() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
  fs.mkdirSync(path.join(dir, 'projects'));
  return dir;
}

function session(cfg, cwd, id, turns, { entrypoint = 'cli', agentName = null, ageHours = 0 } = {}) {
  const d = path.join(cfg, 'projects', encodeCwd(cwd));
  fs.mkdirSync(d, { recursive: true });
  const base = { cwd, gitBranch: 'main', entrypoint, ...(agentName ? { agentName } : {}) };
  const rows = turns.map(([role, text, min], i) =>
    role === 'user'
      ? line({ ...base, type: 'user', timestamp: ts(min), message: { role: 'user', content: text } })
      : line({ ...base, type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } })
  );
  // a tool call and its result are not turns
  rows.splice(1, 0, line({ ...base, type: 'assistant', timestamp: ts(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }));
  rows.splice(2, 0, line({ ...base, type: 'user', timestamp: ts(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } }));
  const f = path.join(d, `${id}.jsonl`);
  fs.writeFileSync(f, rows.join('\n') + '\n');
  if (ageHours) {
    const t = new Date(Date.now() - ageHours * 3600000);
    fs.utimesSync(f, t, t);
  }
  return f;
}

const TURNS = [
  ['user', 'Raise RETRY_MAX_ATTEMPTS to 8 in the billing worker.', 50],
  ['assistant', 'The payments partner rate-limits at 5 attempts per minute, so 8 would get us blocked.', 49],
  ['user', 'Right, keep it at 5. The partner bans the whole API key for an hour if we exceed it, and that took us down in October.', 48],
  ['assistant', 'Understood. I will leave the retry limit at 5 and add a comment.', 47],
  ['user', 'Also run the worker tests with TZ=UTC or the invoice tests fail on my laptop.', 46],
];

const ITEMS = {
  items: [
    { type: 'decision', statement: 'RETRY_MAX_ATTEMPTS stays at 5.', why: 'The partner bans the API key for an hour above 5 attempts.', said_by: 'you', turn: 3, quote: 'keep it at 5. The partner bans the whole API key for an hour', in_code: false },
    { type: 'gotcha', statement: 'Invoice tests fail unless TZ=UTC is set.', why: 'They compare local dates.', said_by: 'you', turn: 5, quote: 'run the worker tests with TZ=UTC', in_code: false },
  ],
};

test('readTurns: typed prompts and assistant text only, in order', () => {
  const cfg = config();
  const f = session(cfg, '/w/billing', 'aaaaaaaa-1111', TURNS);
  const { turns, meta } = readTurns(f);
  assert.equal(turns.length, 5);
  assert.deepEqual(turns.map((t) => t.who), ['you', 'claude', 'you', 'claude', 'you']);
  assert.equal(turns[2].n, 3);
  assert.equal(meta.repo, 'billing');
  assert.equal(meta.entry, 'cli');
});

test('chunk splits on size and keeps order', () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({ n: i + 1, who: 'you', at: null, text: 'x'.repeat(100) }));
  const c = chunk(turns, 250);
  assert.deepEqual(c.map((x) => x.length), [2, 2, 2]);
  assert.match(buildPrompt(c[0]), /\[T1 you\] x+/);
});

test('verify keeps what code can stand behind and says why it dropped the rest', () => {
  const { turns } = readTurns(session(config(), '/w/billing', 'aaaaaaaa-2222', TURNS));
  const bad = [
    ITEMS.items[0],
    { ...ITEMS.items[1], quote: 'this was never said by anyone here' },
    { type: 'fact', statement: 'A fact with no reason.', why: '', said_by: 'you', turn: 1, quote: 'Raise RETRY_MAX_ATTEMPTS to 8', in_code: false },
    { type: 'fact', statement: 'The diff shows it.', why: 'x', said_by: 'you', turn: 1, quote: 'Raise RETRY_MAX_ATTEMPTS to 8', in_code: true },
    { type: 'fact', statement: 'The PR is open at abc1234def.', why: 'x', said_by: 'you', turn: 1, quote: 'Raise RETRY_MAX_ATTEMPTS to 8', in_code: false },
    { type: 'decision', statement: 'A decision quoted from the agent.', why: 'x', said_by: 'claude', turn: 2, quote: 'rate-limits at 5 attempts per minute', in_code: false },
    { type: 'fact', statement: 'Quote attributed to the wrong speaker.', why: 'x', said_by: 'you', turn: 2, quote: 'rate-limits at 5 attempts per minute', in_code: false },
    { type: 'fact', statement: 'Quote too short.', why: 'x', said_by: 'you', turn: 1, quote: 'Raise', in_code: false },
  ];
  const r = verify(bad, turns);
  assert.deepEqual(r.kept.map((k) => k.statement), ['RETRY_MAX_ATTEMPTS stays at 5.']);
  const reasons = r.dropped.map((d) => d.reason);
  for (const want of ['quote not found', 'no reason', 'already says', 'status', 'decision needs', 'too short']) {
    assert.ok(reasons.some((x) => x.includes(want)), `expected a drop for: ${want} in ${reasons}`);
  }
});

test('verify corrects a wrong turn number when the quote is real, and a later change drops the item', () => {
  const { turns } = readTurns(session(config(), '/w/billing', 'aaaaaaaa-3333', TURNS));
  const wrongTurn = { ...ITEMS.items[1], turn: 1 };
  assert.equal(verify([wrongTurn], turns).kept[0].turn, 5);
  const reversed = { ...ITEMS.items[0], superseded_by_turn: 5, superseded_quote: 'run the worker tests with TZ=UTC' };
  assert.equal(verify([reversed], turns).kept.length, 0);
  const fakeLater = { ...ITEMS.items[0], superseded_by_turn: 5, superseded_quote: 'we changed our minds completely' };
  assert.equal(verify([fakeLater], turns).kept.length, 1, 'a flag code cannot confirm is ignored');
  const earlier = { ...ITEMS.items[1], superseded_by_turn: 1, superseded_quote: 'Raise RETRY_MAX_ATTEMPTS to 8' };
  assert.equal(verify([earlier], turns).kept.length, 1, 'only a LATER turn can supersede');
});

test('verify keeps the later of two copies of the same point', () => {
  const { turns } = readTurns(session(config(), '/w/billing', 'aaaaaaaa-4444', TURNS));
  const a = { ...ITEMS.items[1], turn: 5 };
  const b = ITEMS.items[0];
  const c = { ...ITEMS.items[1], statement: 'Invoice tests fail unless TZ=UTC is set!' };
  const r = verify([a, b, c], turns);
  assert.equal(r.kept.length, 2);
});

test('learnSession writes a raw file, logs it, remembers its place, and picks up only new turns', () => {
  const root = makeVault({ 'wiki/a.md': '---\ntype: concept\nabout: [a]\n---\n# A\n' });
  const cfg = config();
  const f = session(cfg, root, 'cccccccc-5555', TURNS);
  const conf = loadConfig(root);
  let calls = 0;
  const runner = () => (calls++, ITEMS);
  const r = learnSession(root, conf, f, { runner, now: new Date('2026-12-08') });
  assert.equal(r.kept, 2);
  assert.equal(calls, 1);
  assert.match(r.file, /^raw\/session-knowledge\/\d{4}-\d{2}-\d{2}-cccccccc\.md$/);
  const md = fs.readFileSync(path.join(root, r.file), 'utf8');
  assert.match(md, /^# Session knowledge:/);
  assert.match(md, /## decision: RETRY_MAX_ATTEMPTS stays at 5\./);
  assert.match(md, /Why: The partner bans the API key/);
  assert.match(md, /You, turn 3: "keep it at 5\. The partner bans the whole API key for an hour"/);
  assert.match(fs.readFileSync(path.join(root, 'log.md'), 'utf8'), /## \[2026-12-08\] learn: session cccccccc/);

  // Same session again: nothing new, no model call.
  const again = learnSession(root, conf, f, { runner });
  assert.match(again.skipped, /nothing new/);
  assert.equal(calls, 1);

  // The session goes on: only the new turns are read, into a second file.
  fs.appendFileSync(f, line({ cwd: root, entrypoint: 'cli', type: 'user', timestamp: ts(1), message: { role: 'user', content: 'One more thing: deploys happen from the release branch only.' } }) + '\n');
  let prompt = '';
  const second = learnSession(root, conf, f, {
    runner: (p) => ((prompt = p), { items: [{ type: 'convention', statement: 'Deploys come from the release branch only.', why: 'A rule of the team.', said_by: 'you', turn: 6, quote: 'deploys happen from the release branch only', in_code: false }] }),
  });
  assert.match(second.file, /-2\.md$/);
  assert.match(prompt, /\[T6 you\]/);
  assert.doesNotMatch(prompt, /\[T1 you\]/);

  // raw/ is append-only: adding files is fine, lint stays quiet about it.
  assert.equal(lint(root, conf).filter((x) => x.level === 'error').length, 0);
});

test('a session with nothing that survives writes no file but is still remembered', () => {
  const root = makeVault();
  const cfg = config();
  const f = session(cfg, root, 'dddddddd-6666', TURNS);
  const r = learnSession(root, loadConfig(root), f, { runner: () => ({ items: [{ type: 'fact', statement: 'Invented.', why: 'x', said_by: 'you', turn: 1, quote: 'a sentence nobody typed here', in_code: false }] }) });
  assert.equal(r.kept, 0);
  assert.equal(r.file, null);
  assert.ok(!fs.existsSync(path.join(root, 'raw', 'session-knowledge')));
  assert.match(learnSession(root, loadConfig(root), f, { runner: () => assert.fail('no call') }).skipped, /nothing new/);
});

test('a failing extractor leaves no file and no state', () => {
  const root = makeVault();
  const f = session(config(), root, 'eeeeeeee-7777', TURNS);
  assert.throws(() => learnSession(root, loadConfig(root), f, { runner: () => { throw new Error('boom'); } }), /boom/);
  assert.ok(!fs.existsSync(path.join(root, '.the-vault')));
  assert.ok(!fs.existsSync(path.join(root, 'raw', 'session-knowledge')));
});

test('dry run reads nothing into a model and writes nothing', () => {
  const root = makeVault();
  const f = session(config(), root, 'ffffffff-8888', TURNS);
  const r = learnSession(root, loadConfig(root), f, { dryRun: true, runner: () => assert.fail('no call') });
  assert.equal(r.dryRun, true);
  assert.equal(r.chunks, 1);
  assert.ok(!fs.existsSync(path.join(root, '.the-vault')));
});

test('headless and teammate sessions are skipped', () => {
  const root = makeVault();
  const cfg = config();
  const h = session(cfg, root, 'hhhhhhhh-1', TURNS, { entrypoint: 'sdk-cli' });
  const t = session(cfg, root, 'tttttttt-1', TURNS, { agentName: 'reviewer' });
  const conf = loadConfig(root);
  assert.match(learnSession(root, conf, h, { runner: () => assert.fail('no call') }).skipped, /headless/);
  assert.match(learnSession(root, conf, t, { runner: () => assert.fail('no call') }).skipped, /teammate/);
});

test('pick: --settled wants idle, in-scope, non-private sessions; an explicit id must be unique', () => {
  const root = makeVault();
  const cfg = config();
  const env = { CLAUDE_CONFIG_DIR: cfg, VAULT_PRIVATE_SESSIONS: path.join(cfg, 'private.txt') };
  session(cfg, root, 'old00001-a', TURNS, { ageHours: 10 });
  session(cfg, root, 'fresh001-a', TURNS, { ageHours: 0 });
  session(cfg, '/elsewhere/other', 'away0001-a', TURNS, { ageHours: 10 });
  session(cfg, root, 'priv0001-a', TURNS, { ageHours: 10 });
  fs.writeFileSync(env.VAULT_PRIVATE_SESSIONS, '# no\npriv0001-a\n');
  const ids = (x) => x.map(([id]) => id).sort();
  assert.deepEqual(ids(pick(root, { settled: true }, env)), ['old00001-a']);
  assert.deepEqual(ids(pick(root, { settled: true, anyRepo: true }, env)), ['away0001-a', 'old00001-a']);
  assert.deepEqual(ids(pick(root, { session: 'fresh0' }, env)), ['fresh001-a']);
  assert.throws(() => pick(root, { session: 'priv0001' }, env), /private/);
  assert.throws(() => pick(root, { session: 'nope' }, env), /no session/);
});

test('search finds learned knowledge by default, below curated pages', () => {
  const root = makeVault({
    'wiki/retry.md': '---\ntype: decision\nabout: [retry]\n---\n# Retry limit stays at 5\n\nWhy: partner ban.\n',
    'raw/session-knowledge/2026-12-08-cccccccc.md': '# Retry limit stays at 5\n\nWhy: partner ban.\n',
    'raw/other.md': 'retry notes that are not session knowledge\n',
  });
  const hits = search(root, loadConfig(root), 'retry limit');
  assert.equal(hits[0].path, 'wiki/retry.md');
  assert.ok(hits.some((h) => h.path === 'raw/session-knowledge/2026-12-08-cccccccc.md'));
  assert.ok(!hits.some((h) => h.path === 'raw/other.md'));
});

test('CLI: learn --last end to end with a stand-in extractor (VAULT_LEARN_CMD)', () => {
  const root = makeVault();
  const cfg = config();
  session(cfg, root, 'cli00001-a', TURNS, { ageHours: 0 });
  const stub = path.join(root, 'stub.js');
  fs.writeFileSync(stub, `#!/usr/bin/env node\nlet s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write(JSON.stringify(${JSON.stringify(ITEMS)}))})\n`, { mode: 0o755 });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, VAULT_ROOT: root, VAULT_LEARN_CMD: stub };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(process.execPath, [BIN, 'learn', '--last'], { env, encoding: 'utf8', cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cli00001  .*kept 2 of 2/);
  assert.equal(fs.readdirSync(path.join(root, 'raw', 'session-knowledge')).length, 1);
  const s = spawnSync(process.execPath, [BIN, 'search', 'TZ UTC invoice'], { env, encoding: 'utf8', cwd: root });
  assert.match(s.stdout, /raw\/session-knowledge\//);
  const usage = spawnSync(process.execPath, [BIN, 'learn'], { env, encoding: 'utf8', cwd: root });
  assert.equal(usage.status, 2);
});
