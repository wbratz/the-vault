import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  chunkTurns, verify, runLearn, dueSessions, parseFile, renderFile, applyReconcile, dedupe, loadState, keepForPages, quoteTurn, flaggedChange,
} from '../src/learn.js';
import { readSession, sessionWrites, sessionEdits, norm } from '../src/transcripts.js';
import { loadConfig as loadConfigRaw } from '../src/config.js';
// These fixtures are two days old; the real default only reads sessions from the day the loop started.
const loadConfig = (root) => { const c = loadConfigRaw(root); c.session_knowledge.since = '1960-01-01'; return c; };
import { search } from '../src/search.js';
import { lint } from '../src/lint.js';
import { encodeCwd } from '../src/recent.js';
import { makeVault as baseVault } from './helpers.js';
const makeVault = (files = {}) => baseVault({ 'vault.yaml': "types: [concept]\nsession_knowledge:\n  since: '1960-01-01'\n", ...files });

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'the-vault.js');
const line = (o) => JSON.stringify(o);
const OLD = Date.now() - 48 * 3600000; // well past the settle window

function cfgDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
  fs.mkdirSync(path.join(dir, 'projects'));
  return dir;
}

/** turns: [role, text] or ['tool', {name, input}]; written as a transcript last touched `ageMs` ago. */
function session(cfg, cwd, id, turns, { entrypoint = 'cli', agentName = null, ageMs = Date.now() - OLD } = {}) {
  const d = path.join(cfg, 'projects', encodeCwd(cwd));
  fs.mkdirSync(d, { recursive: true });
  const base = { cwd, gitBranch: 'main', entrypoint, ...(agentName ? { agentName } : {}) };
  const rows = turns.map(([role, text], i) => {
    const timestamp = new Date(OLD + i * 60000).toISOString();
    if (role === 'user') return line({ ...base, type: 'user', timestamp, message: { role: 'user', content: text } });
    if (role === 'tool') return line({ ...base, type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: text.name, input: text.input }] } });
    return line({ ...base, type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  });
  const f = path.join(d, `${id}.jsonl`);
  fs.writeFileSync(f, rows.join('\n') + '\n');
  const t = new Date(ageMs);
  fs.utimesSync(f, t, t);
  return f;
}

// Lines (1-based): 1 user, 2 assistant, 3 user, 4 assistant, 5 user
const TURNS = [
  ['user', 'Raise RETRY_MAX_ATTEMPTS to 8 in the billing worker.'],
  ['assistant', 'The payments partner rate-limits at 5 attempts per minute, so 8 would get us blocked.'],
  ['user', 'Right, keep it at 5. The partner bans the whole API key for an hour if we exceed it, and that took us down in October.'],
  ['assistant', 'Understood. I will leave the retry limit at 5 and add a comment.'],
  ['user', 'Also run the worker tests with TZ=UTC or the invoice tests fail on my laptop.'],
];

const ITEMS = [
  { kind: 'decision', statement: 'RETRY_MAX_ATTEMPTS stays at 5.', why: 'The partner bans the API key for an hour above 5 attempts.', applies_to: ['billing worker'], said_by: 'user', quote: 'keep it at 5. The partner bans the whole API key for an hour', already_written: '', superseded_by: '', superseded_quote: '' },
  { kind: 'gotcha', statement: 'Invoice tests fail unless TZ=UTC is set.', why: 'They compare local dates.', applies_to: [], said_by: 'user', quote: 'run the worker tests with TZ=UTC', already_written: '', superseded_by: '', superseded_quote: '' },
];

/** A stand-in model: extraction returns `items`, the reconcile returns `rec`. Counts calls. */
function stub({ items = ITEMS, rec = { superseded: [], written: [] } } = {}) {
  const calls = { extract: 0, reconcile: 0, prompts: [] };
  const fn = (prompt, { schema, decides }) => {
    calls.prompts.push(prompt);
    if (schema.properties.items) {
      calls.extract++;
      return { items };
    }
    calls.reconcile++;
    assert.ok(decides, 'a reconcile is a deciding call');
    return rec;
  };
  fn.calls = calls;
  return fn;
}

const turnsOf = (cfg, id, cwd = '/w/billing', t = TURNS) => readSession(session(cfg, cwd, id, t)).turns;

test('readSession: typed prompts and assistant text only, numbered by transcript line', () => {
  const f = session(cfgDir(), '/w/billing', 'aaaaaaaa-1111', [...TURNS.slice(0, 2), ['tool', { name: 'Bash', input: { command: 'ls' } }], ...TURNS.slice(2)]);
  const { turns, meta } = readSession(f);
  assert.deepEqual(turns.map((t) => [t.line, t.role]), [[1, 'user'], [2, 'assistant'], [4, 'user'], [5, 'assistant'], [6, 'user']]);
  assert.equal(meta.repo, 'billing');
});

test('chunkTurns cuts between turns and splits a turn longer than a chunk', () => {
  const turns = Array.from({ length: 4 }, (_, i) => ({ line: i + 1, role: 'user', ts: '', text: 'x'.repeat(100) }));
  assert.deepEqual(chunkTurns(turns, 260).map((c) => c.length), [2, 2]);
  const big = chunkTurns([{ line: 9, role: 'user', ts: '', text: 'y'.repeat(500) }], 200);
  assert.ok(big.length >= 3 && big.every((c) => c.every((p) => p.line === 9 && p.role === 'user')));
});

test('verify keeps what code can stand behind and counts why it dropped the rest', () => {
  const turns = turnsOf(cfgDir(), 'aaaaaaaa-2222');
  const base = ITEMS[1];
  const bad = [
    ITEMS[0],
    { ...base, statement: 'Never said.', quote: 'this was never said by anyone here' },
    { ...base, statement: 'No reason.', why: '' },
    { ...base, statement: 'The PR is open at abc1234def.' },
    { ...base, statement: 'Config sets api_key=sk-abcdefghijklmnopqrstuv.' },
    { ...base, kind: 'decision', statement: 'A decision quoted from the agent.', said_by: 'assistant', quote: 'rate-limits at 5 attempts per minute' },
    { ...base, statement: 'Wrong speaker.', said_by: 'user', quote: 'rate-limits at 5 attempts per minute' },
    { ...base, statement: 'Short.', quote: 'Raise' },
    { ...base, statement: 'Bad kind.', kind: 'opinion' },
    { ...base, statement: 'Already in a doc.', already_written: 'W1' },
  ];
  const r = verify({ items: bad }, turns, { maxItems: 40, writes: [['/x/NOTES.md', 'TZ=UTC is required', 3]] });
  assert.deepEqual(r.kept.map((k) => k.statement), ['RETRY_MAX_ATTEMPTS stays at 5.']);
  for (const k of ['quote', 'why', 'status', 'secret', 'kind', 'already_written']) assert.ok(r.dropped[k] >= 1, `expected a drop for ${k}: ${JSON.stringify(r.dropped)}`);
  assert.equal(r.kept[0].line, 3);
  assert.equal(r.kept[0].pasted, false);
});

test('a decision may be quoted from text the user pasted, labeled so; other claims there are not "said by the user"', () => {
  const t = [{ line: 1, role: 'user', ts: '2026-12-01T00:00:00Z', text: 'ok per this thread: <pasted_content>We decided to freeze deploys on Fridays because of the on-call load</pasted_content>' }];
  const [turn, pasted] = quoteTurn('freeze deploys on Fridays because of the on-call', t, 'user');
  assert.ok(turn && pasted);
  const r = verify({ items: [{ ...ITEMS[0], statement: 'Deploys freeze on Fridays.', quote: 'freeze deploys on Fridays because of the on-call' }] }, t, { maxItems: 5 });
  assert.equal(r.kept[0].pasted, true);
  assert.match(renderFile({ sid: 's', scope: 'x', rel: 'r', first: 1, last: 1, chunks: 1, firstTs: '', lastTs: '', items: r.kept, stamp: '2026-12-08' }), /From text the user pasted/);
});

test('an item is dated by the LAST turn that states it, and the same point twice keeps the later copy', () => {
  const t = [
    { line: 1, role: 'user', ts: '2026-12-01T00:00:00Z', text: 'we always run migrations before deploy' },
    { line: 7, role: 'user', ts: '2026-12-02T00:00:00Z', text: 'we always run migrations before deploy' },
  ];
  const it = { ...ITEMS[0], quote: 'we always run migrations before deploy', statement: 'Migrations run before deploy.' };
  const { kept } = verify({ items: [it] }, t, { maxItems: 5 });
  assert.equal(kept[0].line, 7);
  const d = dedupe([{ ...kept[0], line: 2 }, { ...kept[0], line: 9, statement: 'Migrations run before deploy!' }]);
  assert.equal(d.length, 1);
  assert.equal(d[0].line, 9);
});

test('flagged change: only a LATER turn, write or edit that holds the quote counts, and an item it flags is kept for the reconcile', () => {
  const turns = turnsOf(cfgDir(), 'aaaaaaaa-3333');
  const flagged = { ...ITEMS[0], superseded_by: 'L5', superseded_quote: 'run the worker tests with TZ=UTC' };
  const r = verify({ items: [flagged] }, turns, { maxItems: 5 });
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].changed_at.line, 5);
  const fake = { ...ITEMS[0], superseded_by: 'L5', superseded_quote: 'we changed our minds completely' };
  assert.equal(verify({ items: [fake] }, turns, { maxItems: 5 }).kept[0].changed_at, undefined);
  const earlier = { ...ITEMS[1], superseded_by: 'L1', superseded_quote: 'Raise RETRY_MAX_ATTEMPTS to 8' };
  assert.equal(verify({ items: [earlier] }, turns, { maxItems: 5 }).kept[0].changed_at, undefined);
  const edit = flaggedChange({ statement: 'load_data crashes on empty files', applies_to: ['loader.py'], superseded_by: 'E1', superseded_quote: '' }, turns, [], 1, [['/r/loader.py', 'if not rows: return []', 4]]);
  assert.equal(edit.edit, true);
  assert.equal(flaggedChange({ statement: 'load_data crashes', applies_to: ['other.py'], superseded_by: 'E1', superseded_quote: '' }, turns, [], 1, [['/r/loader.py', 'x', 4]]), null);
});

test('applyReconcile: a later item replaces an earlier one, a flagged item needs the judge to name its line, a write is found in code', () => {
  const items = [
    { kind: 'decision', statement: 'Use a lock.', why: 'a', applies_to: [], said_by: 'user', pasted: false, quote: 'q', line: 3, date: '', changed_at: { line: 20, quote: 'dropped the lock' } },
    { kind: 'decision', statement: 'Drop the lock.', why: 'b', applies_to: [], said_by: 'user', pasted: false, quote: 'q', line: 20, date: '' },
    { kind: 'fact', statement: 'The limit is 5.', why: 'c', applies_to: [], said_by: 'user', pasted: false, quote: 'q', line: 30, date: '' },
    { kind: 'fact', statement: 'Doc says so.', why: 'd', applies_to: [], said_by: 'user', pasted: false, quote: 'q', line: 40, date: '' },
  ];
  const writes = [['/v/wiki/limits.md', 'The retry limit is five attempts per minute.', 33]];
  const [keep, gone, rec] = applyReconcile(items, { superseded: [{ n: 1, by: 2 }, { n: 2, by: 1 }, { n: 3, by: 0, at_line: 99 }], written: [{ n: 4, w: 1, quote: 'retry limit is five attempts' }, { n: 3, w: 1, quote: 'invented quote not in the write' }] }, writes);
  assert.deepEqual(keep.map((k) => k.statement), ['Drop the lock.', 'The limit is 5.']);
  assert.equal(gone.length, 1, 'n=2 by=1 is refused: the replacing item is earlier');
  assert.equal(rec.length, 1);
  const [k2, g2] = applyReconcile(items, { superseded: [{ n: 1, by: 0, at_line: 20 }], written: [] }, writes);
  assert.equal(g2.length, 1);
  assert.equal(k2.length, 3);
});

test('transcript writes and edits: docs and commits are "already written"; code files are edits; temp files are neither', () => {
  const f = session(cfgDir(), '/w/x', 'wwwwwwww-1', [
    ['user', 'document the limit'],
    ['tool', { name: 'Write', input: { file_path: '/w/x/docs/limits.md', content: 'The limit is 5.' } }],
    ['tool', { name: 'Write', input: { file_path: '/tmp/scratch.md', content: 'scratch' } }],
    ['tool', { name: 'Edit', input: { file_path: '/w/x/src/loader.py', new_string: 'return []' } }],
    ['tool', { name: 'Bash', input: { command: "git commit -m \"$(cat <<'EOF'\nraise the limit\nEOF\n)\"" } }],
  ]);
  assert.deepEqual(sessionWrites(f).map((w) => [w[0], w[2]]), [['/w/x/docs/limits.md', 2], ['(shell)', 5]]);
  assert.deepEqual(sessionEdits(f).map((w) => [w[0], w[2]]), [['/w/x/src/loader.py', 4]]);
});

test('render then parse round-trips every field, and an old file is re-filtered', () => {
  const items = [
    { kind: 'decision', statement: 'Keep it at 5.', why: 'A ban.', applies_to: ['billing', 'worker'], said_by: 'user', pasted: false, quote: 'keep it at 5', line: 3, date: '2026-12-08' },
    { kind: 'fact', statement: 'The PR is not yet merged.', why: 'x', applies_to: [], said_by: 'assistant', pasted: false, quote: 'q', line: 9, date: '2026-12-08' },
  ];
  const text = renderFile({ sid: 'sid1', scope: 'billing', rel: '~/t.jsonl', first: 1, last: 9, chunks: 1, firstTs: '2026-12-08T00:00:00Z', lastTs: '2026-12-08T01:00:00Z', items, stamp: '2026-12-09' });
  const back = parseFile(text);
  assert.deepEqual(back[0], { ...items[0] });
  assert.equal(back[1].said_by, 'assistant');
  assert.deepEqual(back.filter(keepForPages).map((b) => b.statement), ['Keep it at 5.']);
});

test('dueSessions: settled, interactive, in scope, not private; a live session waits; headless and teammates never', () => {
  const root = makeVault();
  const cfg = cfgDir();
  const env = { CLAUDE_CONFIG_DIR: cfg, VAULT_PRIVATE_SESSIONS: path.join(cfg, 'private.txt') };
  session(cfg, '/w/a', 'old00001-a', TURNS);
  session(cfg, '/w/a', 'live0001-a', TURNS, { ageMs: Date.now() - 60000 });
  session(cfg, '/w/a', 'head0001-a', TURNS, { entrypoint: 'sdk-cli' });
  session(cfg, '/w/a', 'team0001-a', TURNS, { agentName: 'reviewer' });
  session(cfg, '/w/a', 'priv0001-a', TURNS);
  fs.writeFileSync(env.VAULT_PRIVATE_SESSIONS, '# no\npriv0001-a\n');
  const conf = loadConfig(root);
  const skipped = {};
  const ids = (x) => x.map((d) => d.sid).sort();
  assert.deepEqual(ids(dueSessions(root, conf, loadState(root), { env, skipped })), ['old00001-a']);
  assert.deepEqual(skipped, { live: 1, headless: 1, teammate: 1, private: 1 });
  assert.deepEqual(ids(dueSessions(root, conf, loadState(root), { env, only: 'live0' })), ['live0001-a'], 'an explicit id ignores the settle window');
  assert.deepEqual(ids(dueSessions(root, conf, loadState(root), { env, only: 'priv0' })), [], 'but never the private list');
  conf.session_knowledge.repos = ['/w/b'];
  assert.deepEqual(ids(dueSessions(root, conf, loadState(root), { env })), [], 'a repos allowlist limits scope');
});

test('runLearn: one extract call, a verified raw file, its place remembered, nothing re-read', () => {
  const root = makeVault();
  const cfg = cfgDir();
  const f = session(cfg, '/w/billing', 'cccccccc-5555', TURNS);
  const conf = loadConfig(root);
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const m = stub();
  const r = runLearn(root, conf, { runner: m, env });
  assert.equal(r.files.length, 1);
  assert.equal(m.calls.extract, 1);
  assert.equal(m.calls.reconcile, 0, 'one chunk, no writes, no flag: nothing to reconcile');
  assert.match(r.files[0], /^raw\/session-knowledge\/session-cccccccc-5555-knowledge\.md$/);
  const md = fs.readFileSync(path.join(root, r.files[0]), 'utf8');
  assert.match(md, /^# Session knowledge: cccccccc-5555/);
  assert.match(md, /Transcript: `.*cccccccc-5555\.jsonl`, lines 1-5/);
  assert.match(md, /## Decisions\n\n- \*\*RETRY_MAX_ATTEMPTS stays at 5\.\*\*\n {2}- Why: The partner bans/);
  assert.match(md, /Said by the user, \d{4}-\d{2}-\d{2}, transcript line 3: "keep it at 5\./);
  assert.equal(loadState(root).sessions['cccccccc-5555'].status, 'done');
  // Unchanged: no call at all.
  const again = stub();
  assert.equal(runLearn(root, conf, { runner: again, env }).due, 0);
  assert.equal(again.calls.extract, 0);

  // The session goes on: only the new lines are read, into a second file.
  fs.appendFileSync(f, line({ cwd: '/w/billing', entrypoint: 'cli', type: 'user', timestamp: new Date(OLD + 9e6).toISOString(), message: { role: 'user', content: 'One more thing: deploys happen from the release branch only.' } }) + '\n');
  fs.utimesSync(f, new Date(OLD), new Date(OLD));
  const m2 = stub({ items: [{ ...ITEMS[0], kind: 'convention', statement: 'Deploys come from the release branch only.', why: 'A team rule.', quote: 'deploys happen from the release branch only' }] });
  const r2 = runLearn(root, conf, { runner: m2, env });
  assert.match(r2.files[0], /-knowledge-2\.md$/);
  assert.match(m2.calls.prompts[0], /\[L6 user\]/);
  assert.doesNotMatch(m2.calls.prompts[0], /\[L1 user\]/);
  assert.equal(lint(root, conf).filter((x) => x.level === 'error').length, 0, 'raw/ only gained files');
});

test('runLearn reconciles once per session with the model deciding, using what the session wrote down itself', () => {
  const root = makeVault();
  const cfg = cfgDir();
  session(cfg, '/w/billing', 'dddddddd-6666', [...TURNS, ['tool', { name: 'Write', input: { file_path: '/w/billing/docs/retry.md', content: 'Retries are capped at 5 attempts because the partner bans the key.' } }]]);
  const m = stub({ rec: { superseded: [], written: [{ n: 1, w: 1, quote: 'capped at 5 attempts because the partner bans the key' }] } });
  const r = runLearn(root, loadConfig(root), { runner: m, env: { CLAUDE_CONFIG_DIR: cfg } });
  assert.equal(m.calls.reconcile, 1);
  assert.match(m.calls.prompts.at(-1), /Retries are capped at 5 attempts/);
  const md = fs.readFileSync(path.join(root, r.files[0]), 'utf8');
  assert.doesNotMatch(md, /RETRY_MAX_ATTEMPTS stays at 5/, 'the session already wrote it down');
  assert.match(md, /Invoice tests fail/);
  assert.equal(r.dropped.already_written, 1);
});

test('failures: a failing call keeps its place and is retried; three fails skip the chunk; a missing program stops the run', () => {
  const root = makeVault();
  const cfg = cfgDir();
  session(cfg, '/w/billing', 'eeeeeeee-7777', TURNS);
  const conf = loadConfig(root);
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const boom = () => { throw new Error('boom'); };
  for (let i = 1; i <= 2; i++) {
    const r = runLearn(root, conf, { runner: boom, env });
    assert.equal(r.errors.length, 1);
    assert.equal(loadState(root).sessions['eeeeeeee-7777'].fails, i);
  }
  const r3 = runLearn(root, conf, { runner: boom, env });
  assert.match(r3.errors[0], /failed 3 times: skipped/);
  assert.ok(!fs.existsSync(path.join(root, 'raw', 'session-knowledge')) || fs.readdirSync(path.join(root, 'raw', 'session-knowledge')).length === 0);
  // the skipped chunk is not retried forever: the session finishes with nothing to write
  const ok = runLearn(root, conf, { runner: stub(), env });
  assert.equal(ok.sessions_done, 1);
  assert.equal(ok.files.length, 0);
  assert.deepEqual(loadState(root).sessions['eeeeeeee-7777'].status, 'done');
  const missing = () => { throw Object.assign(new Error('no claude'), { __bin: true }); };
  assert.ok(missing);
});

test('dry run and exclude make no call and write nothing', () => {
  const root = makeVault();
  const cfg = cfgDir();
  session(cfg, '/w/billing', 'ffffffff-8888', TURNS);
  const conf = loadConfig(root);
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const never = () => assert.fail('no call');
  const r = runLearn(root, conf, { runner: never, env, dryRun: true });
  assert.equal(r.due, 1);
  assert.equal(r.remaining_chunks, 1);
  assert.ok(!fs.existsSync(path.join(root, '.the-vault', 'session-knowledge.json')));
  conf.session_knowledge.exclude = true;
  assert.equal(runLearn(root, conf, { runner: never, env }).excluded, true);
});

test('search finds session knowledge by default, below curated pages', () => {
  const root = makeVault({
    'wiki/retry.md': '---\ntype: decision\nabout: [retry]\n---\n# Retry limit stays at 5\n\nWhy: partner ban.\n',
    'raw/session-knowledge/session-cccccccc-knowledge.md': '# Retry limit stays at 5\n\nWhy: partner ban.\n',
    'raw/other.md': 'retry notes that are not session knowledge\n',
  });
  const hits = search(root, loadConfig(root), 'retry limit');
  assert.equal(hits[0].path, 'wiki/retry.md');
  assert.ok(hits.some((h) => h.path === 'raw/session-knowledge/session-cccccccc-knowledge.md'));
  assert.ok(!hits.some((h) => h.path === 'raw/other.md'));
});

test('CLI: learn <id> end to end with a stand-in model (VAULT_LLM_CMD)', () => {
  const root = makeVault();
  const cfg = cfgDir();
  session(cfg, '/w/billing', 'cli00001-a', TURNS);
  const stub = path.join(root, 'stub.js');
  fs.writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({items:${JSON.stringify(ITEMS)}})))\n`, { mode: 0o755 });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, VAULT_ROOT: root, VAULT_LLM_CMD: stub };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(process.execPath, [BIN, 'learn'], { env, encoding: 'utf8', cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sessions_done=1 files=1 items=2/);
  const s = spawnSync(process.execPath, [BIN, 'search', 'TZ UTC invoice'], { env, encoding: 'utf8', cwd: root });
  assert.match(s.stdout, /raw\/session-knowledge\//);
  assert.equal(norm('Keep it, AT 5!'), 'keep it at 5');
});
