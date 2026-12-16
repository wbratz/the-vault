import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVault, page } from './helpers.js';
import { runHook } from '../src/hook.js';
import { loadConfig } from '../src/config.js';
import { loadTranscript, buildLedger, vocabularyFor, dropped, recallSession, segments } from '../src/compaction.js';
import { productPhrases, sentFiles, outwardBody } from '../src/outward.js';
import { initVault } from '../src/init.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'the-vault.js');
const SID = '0a1b2c3d-1111-4222-8333-444455556666';

// A synthetic vault: a service, the vector store it uses, and the cloud platform the store runs on.
function vault() {
  return makeVault({
    'vocabulary/terms.yaml': [
      'orders-api:', '  def: "the order service"', '  kind: named',
      'quiverdb:', '  def: "vector store of orders-api"', '  kind: named',
      'nimbus-cloud:', '  def: "cloud platform"', '  kind: named',
      'gateway:', '  def: "the edge gateway"', '  kind: named',
    ].join('\n') + '\n',
    'vocabulary/labels.yaml': 'quiverdb:\n  alt: [Quiver DB]\nnimbus-cloud:\n  alt: [Nimbus Cloud]\ngateway:\n  alt: [Gateway]\n',
    'vocabulary/hierarchy.yaml': 'quiverdb: nimbus-cloud\n',
    'wiki/quiverdb.md': page('concept', 'quiverdb', '# Quiver DB\n\nThe vector store.\n'),
    'wiki/orders-api.md': page('concept', 'orders-api', '# Orders API\n'),
  });
}

let uid = 0;
const base = (cwd) => ({ sessionId: SID, cwd, entrypoint: 'cli', timestamp: '2026-12-16T10:00:00.000Z', uuid: `u${++uid}`, isSidechain: false });
const R = {
  user: (text) => ({ type: 'user', message: { role: 'user', content: text } }),
  say: (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  use: (id, name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }),
  result: (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: false }] } }),
  boundary: () => ({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'manual' } }),
  summary: (text) => ({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation. ' + text } }),
  hookCtx: (text) => ({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [text], hookEvent: 'SessionStart' } }),
  file: (p, content) => ({ type: 'attachment', attachment: { type: 'file', filename: p, content: { type: 'text', file: { filePath: p, content } } } }),
};

/** Write records as a transcript under a fresh projects folder. Returns {dir, file, env}. */
function transcript(records, cwd = '/work/shop') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vproj-'));
  const file = path.join(dir, '-work-shop', SID + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify({ ...base(cwd), ...r })).join('\n') + '\n');
  const env = { VAULT_AUTO: 'off', VAULT_PROJECTS_DIR: dir, VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) };
  return { dir, file, env };
}

// The session before its compaction: the store's name is read in a config file and used in a later call.
const before = () => [
  R.user('Add a latency alert for orders-api.'),
  R.use('t1', 'Read', { file_path: '/work/shop/config/orders.yaml' }),
  R.result('t1', 'service: orders-api\nvector_store: quiverdb   # hosted on Nimbus Cloud\nregion: west'),
  R.use('t2', 'Bash', { command: 'ls services' }),
  R.result('t2', 'billing-api\nreports-api\nsearch-indexer-zeta'),
  R.use('t3', 'Bash', { command: 'git log --oneline -3' }),
  R.result('t3', '9f8e7d6c5b Pin the store client (SHOP-412)\n1234abc fix\nsee https://example.com/shop/pull/77'),
  R.say('The store is quiverdb; I will also check the dashboards.'),
  R.use('t4', 'Bash', { command: 'shopctl metrics --store quiverdb' }),
  R.result('t4', 'p99 120ms'),
];

test('ledger: names from tool results and the user, not from the agent, listings or hook context', () => {
  const root = vault();
  const config = loadConfig(root);
  const { file } = transcript([
    ...before(),
    R.say('Maybe orders-api also talks to the gateway.'),
    R.hookCtx('Terms: quiverdb, orders-api, nimbus-cloud, gateway'),
    R.use('t5', 'Read', { file_path: path.join(root, 'index.md') }),
    R.result('t5', '- gateway: the edge'),
    R.use('t6', 'Bash', { command: 'cat notes.txt' }),
    R.result('t6', 'the gateway is fine'),
    R.use('t7', 'Bash', { command: 'cat roster.txt' }),
    R.result('t7', 'orders-api quiverdb Nimbus Cloud Gateway'),
  ]);
  const t = loadTranscript(file);
  const { entries } = buildLedger(t, 0, t.lines.length, vocabularyFor(root, config), config, '/work/shop');
  const terms = entries.filter((e) => e.kind === 'term').map((e) => e.term);
  assert.ok(terms.includes('quiverdb'));
  assert.ok(terms.includes('orders-api'));
  assert.ok(terms.includes('nimbus-cloud'));
  assert.ok(!terms.includes('gateway'), 'lowercase "gateway" is a common word; index reads, hook context and the agent are not evidence');
  assert.ok(terms.indexOf('quiverdb') < terms.indexOf('nimbus-cloud'), 'a specific store ranks above its platform');
  const q = entries.find((e) => e.term === 'quiverdb');
  assert.equal(q.used, true);
  assert.match(q.quote, /vector_store: quiverdb/);
  assert.equal(q.source, 'Read config/orders.yaml');
  const names = entries.map((e) => e.name);
  for (const id of ['SHOP-412', '9f8e7d6', 'https://example.com/shop/pull/77', '/work/shop/config/orders.yaml']) assert.ok(names.includes(id), id);
  assert.ok(names.includes('1234abc'), 'a short SHA from git output, keyed by 7 characters');
});

test('ledger: a line-number gutter from the Read tool is not part of a quote', () => {
  const root = vault();
  const config = loadConfig(root);
  const { file } = transcript([R.use('g', 'Read', { file_path: '/work/shop/a.yaml' }), R.result('g', '     1\tservice: x\n     2\tvector_store: quiverdb')]);
  const t = loadTranscript(file);
  const q = buildLedger(t, 0, t.lines.length, vocabularyFor(root, config), config, '/work/shop').entries.find((e) => e.term === 'quiverdb');
  assert.equal(q.quote, 'vector_store: quiverdb');
});

test('ledger: an ls listing and a dense name list are not reads', () => {
  const root = vault();
  const config = loadConfig(root);
  const { file } = transcript([
    R.use('a', 'Bash', { command: 'ls' }),
    R.result('a', 'quiverdb\norders-api'),
    R.use('b', 'Grep', { pattern: 'x' }),
    R.result('b', 'wiki/quiverdb.md: Quiver DB'),
    R.use('c', 'Bash', { command: 'cat list.txt' }),
    R.result('c', 'orders-api, quiverdb, Nimbus Cloud, Gateway'),
  ]);
  const t = loadTranscript(file);
  const { entries } = buildLedger(t, 0, t.lines.length, vocabularyFor(root, config), config, '/');
  assert.deepEqual(entries.filter((e) => e.kind === 'term'), []);
});

test('pre-compact hook prints plain instructions from the segment since the last boundary and saves the ledger', () => {
  const root = vault();
  const { file, env } = transcript([
    R.use('old', 'Bash', { command: 'cat a' }),
    R.result('old', 'orders-api only'),
    R.boundary(),
    R.summary('Facts ledger: orders-api.'),
    ...before(),
  ]);
  const r = runHook('pre-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', trigger: 'manual', hook_event_name: 'PreCompact' }), { ...env, VAULT_ROOT: root });
  assert.equal(r.stderr, '');
  assert.doesNotMatch(r.stdout, /^\{/, 'plain text, not JSON');
  assert.match(r.stdout, /Facts ledger/);
  assert.match(r.stdout, /quiverdb: "service: orders-api vector_store: quiverdb|quiverdb: "vector_store: quiverdb/);
  assert.match(r.stdout, /\[line \d+\]/);
  assert.match(r.stdout, /SHOP-412/);
  assert.match(r.stdout, new RegExp(`recall --session ${SID}`));
  assert.ok(r.stdout.length < 10000);
  const saved = JSON.parse(fs.readFileSync(path.join(env.VAULT_STATE_DIR, `${SID}.ledger.json`), 'utf8'));
  assert.equal(saved.segmentStart, 3);
  assert.ok(saved.entries.some((e) => e.term === 'quiverdb'));
  const log = fs.readFileSync(path.join(env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8');
  assert.match(log, /"event":"pre-compact"/);
});

test('pre-compact: off switches and a transcript outside the projects folder print nothing', () => {
  const root = vault();
  const { file, env } = transcript(before());
  const stdin = JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', trigger: 'auto' });
  assert.equal(runHook('pre-compact', stdin, { ...env, VAULT_ROOT: root, VAULT_COMPACTION: 'off' }).stdout, '');
  assert.equal(runHook('pre-compact', stdin, { ...env, VAULT_ROOT: root, VAULT_PROJECTS_DIR: os.tmpdir() + '/elsewhere' }).stdout, '');
  fs.appendFileSync(path.join(root, 'vault.yaml'), 'compaction:\n  exclude: true\n');
  assert.equal(runHook('pre-compact', stdin, { ...env, VAULT_ROOT: root }).stdout, '');
});

function compacted(summary, extra = []) {
  return transcript([...before(), R.boundary(), R.summary(summary), ...extra]);
}

test('session-start after compaction compares with the summary when it is already on disk', () => {
  const root = vault();
  const { file, env } = transcript(before());
  runHook('pre-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', trigger: 'manual' }), { ...env, VAULT_ROOT: root });
  fs.appendFileSync(file, [R.boundary(), R.summary('We added an alert for orders-api. The store runs on Nimbus Cloud. SHOP-412 matters.')].map((r) => JSON.stringify({ ...base('/work/shop'), ...r })).join('\n') + '\n');
  const r = runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', source: 'compact' }), { ...env, VAULT_ROOT: root });
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /left out these names/);
  assert.match(text, /- quiverdb: "vector_store: quiverdb/);
  assert.match(text, /line 3\)/);
  assert.doesNotMatch(text, /- orders-api:/, 'kept by the summary');
  assert.doesNotMatch(text, /- SHOP-412/, 'kept by the summary');
  const log = fs.readFileSync(path.join(env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ss = log.find((l) => l.event === 'session-start');
  assert.equal(ss.rebuilt, false);
  assert.ok(ss.dropped_names.includes('quiverdb'));
});

test('the real order: SessionStart(compact) runs before the summary is on disk, so PostCompact queues the restore for the next event, once', () => {
  const root = vault();
  const { file, env } = transcript(before());
  const e = { ...env, VAULT_ROOT: root };
  const hook = { session_id: SID, transcript_path: file, cwd: '/work/shop' };
  runHook('pre-compact', JSON.stringify({ ...hook, trigger: 'auto' }), e);
  const ss = runHook('session-start', JSON.stringify({ ...hook, source: 'compact' }), e);
  assert.doesNotMatch(JSON.parse(ss.stdout).hookSpecificOutput.additionalContext, /left out/);
  runHook('post-compact', JSON.stringify({ ...hook, trigger: 'auto', compact_summary: 'Alert for orders-api on Nimbus Cloud, SHOP-412.' }), e);
  const tool = runHook('pre-tool-use', JSON.stringify({ ...hook, tool_name: 'Bash', tool_input: { command: 'npm test' } }), e);
  const text = JSON.parse(tool.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /left out these names/);
  assert.match(text, /- quiverdb: "vector_store: quiverdb[^\n]*line 3\)/);
  assert.doesNotMatch(text, /- orders-api:/);
  assert.equal(runHook('pre-tool-use', JSON.stringify({ ...hook, tool_name: 'Bash', tool_input: { command: 'npm test' } }), e).stdout, '', 'once');

  runHook('post-compact', JSON.stringify({ ...hook, trigger: 'manual', compact_summary: 'Short.' }), e);
  const prompt = runHook('user-prompt-submit', JSON.stringify({ ...hook, prompt: 'carry on' }), e);
  assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /- quiverdb/);
  const log = fs.readFileSync(path.join(env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8');
  assert.match(log, /summary not on disk yet/);
});

test('claude: SessionStart(compact) leaves a restore queued by an earlier compaction for the next event', () => {
  const root = vault();
  const { file, env } = transcript(before());
  const e = { ...env, VAULT_ROOT: root };
  const hook = { session_id: SID, transcript_path: file, cwd: '/work/shop' };
  runHook('pre-compact', JSON.stringify(hook), e);
  runHook('post-compact', JSON.stringify({ ...hook, compact_summary: 'Short.' }), e);
  fs.appendFileSync(file, [R.boundary(), R.summary('Short.')].map((r) => JSON.stringify({ ...base('/work/shop'), ...r })).join('\n') + '\n');
  runHook('pre-compact', JSON.stringify(hook), e);
  const ss = runHook('session-start', JSON.stringify({ ...hook, source: 'compact' }), e);
  assert.doesNotMatch(JSON.parse(ss.stdout).hookSpecificOutput.additionalContext, /left out/);
});

test('session-start on resume rebuilds the ledger when none was saved; nothing when the summary kept everything', () => {
  const root = vault();
  const { file, env } = compacted('Short summary.');
  const r = runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', source: 'resume' }), { ...env, VAULT_ROOT: root });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /- quiverdb/);

  const all = 'orders-api quiverdb Nimbus Cloud SHOP-412 1234abc 9f8e7d6 https://example.com/shop/pull/77 /work/shop/config/orders.yaml';
  const k = compacted(all);
  const r2 = runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: k.file, cwd: '/work/shop', source: 'compact' }), { ...k.env, VAULT_ROOT: root });
  assert.doesNotMatch(JSON.parse(r2.stdout).hookSpecificOutput.additionalContext, /left out/);
});

test('session-start without a compaction, or on startup, adds no restore', () => {
  const root = vault();
  const { file, env } = transcript(before());
  for (const source of ['resume', 'startup']) {
    const r = runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', source }), { ...env, VAULT_ROOT: root });
    assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /left out/);
  }
});

test('post-compact logs how much of the ledger the summary kept', () => {
  const root = vault();
  const { file, env } = transcript(before());
  runHook('pre-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop' }), { ...env, VAULT_ROOT: root });
  const r = runHook('post-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', trigger: 'manual', compact_summary: 'orders-api and quiverdb' }), { ...env, VAULT_ROOT: root });
  assert.equal(r.stdout, '');
  const row = fs.readFileSync(path.join(env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.event === 'post-compact');
  assert.ok(row.kept >= 2 && row.dropped >= 1, JSON.stringify(row));
});

test('dropped: matches labels, separators and case; SHAs by their first 7 characters', () => {
  const ledger = { entries: [
    { kind: 'term', key: 'term:quiverdb', name: 'quiverdb', names: ['quiverdb', 'quiver db'] },
    { kind: 'id', key: 'sha:9f8e7d6', name: '9f8e7d6' },
    { kind: 'id', key: 'id:#77', name: 'PR #77' },
  ] };
  assert.deepEqual(dropped(ledger, 'Uses Quiver-DB. Commit 9f8e7d6c5b. Opened #77.'), []);
  assert.equal(dropped(ledger, 'Uses the vector store.').length, 3);
});

const pre = (command, extra = {}) => JSON.stringify({ session_id: SID, cwd: '/work/shop', tool_name: 'Bash', tool_input: { command }, ...extra });

test('outward write after compaction: a product name never read is flagged, every time, until it is read', () => {
  const root = vault();
  const { file, env } = compacted('The store runs on Nimbus Cloud.');
  const stdin = pre('gh pr create --title "Alert" --body "Adds a p99 alert on Nimbus Search for orders-api."', { transcript_path: file });
  const ctx = () => {
    const r = runHook('pre-tool-use', stdin, { ...env, VAULT_ROOT: root });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
  };
  assert.match(ctx(), /Named here but never read in this session: Nimbus Search/);
  assert.match(ctx(), /Named here but never read in this session: Nimbus Search/, 'repeats');
  fs.appendFileSync(file, [R.use('w1', 'WebFetch', { url: 'https://example.com' }), R.result('w1', 'Nimbus Search is a hosted index.')].map((r) => JSON.stringify({ ...base('/work/shop'), ...r })).join('\n') + '\n');
  assert.doesNotMatch(ctx(), /never read/);
});

test('outward write: the subjects it names get what the session read before the compaction, once', () => {
  const root = vault();
  const { file, env } = compacted('Summary.');
  const run = (body) => {
    const r = runHook('pre-tool-use', pre(`gh issue comment 5 --body "${body}"`, { transcript_path: file }), { ...env, VAULT_ROOT: root });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
  };
  const first = run('The alert reads quiverdb latency.');
  assert.match(first, /quiverdb \(vector store of orders-api\)/);
  assert.match(first, /- line 3 \(Read config\/orders\.yaml\): "vector_store: quiverdb/);
  assert.match(first, /pages: wiki\/quiverdb\.md/);
  assert.equal(run('Again about quiverdb.'), '', 'once per subject per compaction');
  assert.match(run('quiverdb on Nimbus Search.'), /quiverdb \(vector store/, 'shown again when a never-read name fires');
});

test('outward write: no compaction, not a write, or quoted mentions only: nothing', () => {
  const root = vault();
  const plain = transcript(before());
  const body = 'gh pr create --body "Nimbus Search"';
  assert.equal(runHook('pre-tool-use', pre(body, { transcript_path: plain.file }), { ...plain.env, VAULT_ROOT: root }).stdout, '');
  const k = compacted('Summary.');
  for (const cmd of ['echo "gh pr create --body Nimbus Search"', 'gh pr view 5', 'curl https://example.com/Nimbus', 'git commit -m "Use Nimbus Search"']) {
    assert.equal(runHook('pre-tool-use', pre(cmd, { transcript_path: k.file }), { ...k.env, VAULT_ROOT: root }).stdout, '', cmd);
  }
});

test('outward write: heredoc bodies, body files and loop variables are read; JSON keys are not names', () => {
  const root = vault();
  const { file, env } = compacted('Summary.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbody-'));
  fs.writeFileSync(path.join(dir, 'body.md'), 'Moves alerts to Nimbus Search.\n');
  fs.writeFileSync(path.join(dir, 'm1.json'), JSON.stringify({ 'Display Name Key': 'p99 on Prism Lens Pro' }));
  fs.writeFileSync(path.join(dir, 'm2.json'), JSON.stringify({ name: 'nothing here' }));
  const ctx = (command) => {
    const r = runHook('pre-tool-use', JSON.stringify({ session_id: SID, cwd: dir, tool_name: 'Bash', tool_input: { command }, transcript_path: file }), { ...env, VAULT_ROOT: root });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
  };
  assert.match(ctx("gh pr create --body-file body.md"), /never read in this session: Nimbus Search/);
  assert.match(ctx("gh pr create --body-file - <<'EOF'\nUses Nimbus Search now.\nEOF"), /Nimbus Search/);
  const loop = ctx('for m in m1 m2; do gh api repos/o/r/monitors --input $m.json; done');
  assert.match(loop, /Prism Lens Pro/);
  assert.doesNotMatch(loop, /Display Name Key/);
});

test('outward write: possessives, a leading common word and vocabulary phrases', () => {
  assert.deepEqual(productPhrases("The Nimbus Search index and Nimbus Cloud's Prism Lens"), ['Nimbus Search', 'Nimbus Cloud', 'Prism Lens']);
  assert.deepEqual(productPhrases('Test Plan\nSummary Of Changes\nThis Is A Very Long Title Here'), []);
  const root = vault();
  const { file, env } = compacted('Summary.');
  const r = runHook('pre-tool-use', pre('gh pr create --body "Runs on Nimbus Cloud with Quiver DB."', { transcript_path: file }), { ...env, VAULT_ROOT: root });
  assert.doesNotMatch(r.stdout, /never read/, 'Nimbus Cloud was read (a possessive or not) and Quiver DB is a vocabulary label');
});

test('outward write: MCP create tools and curated pages are writes; reads and other files are not', () => {
  const root = vault();
  const { file, env } = compacted('Summary.');
  const run = (tool_name, tool_input) => runHook('pre-tool-use', JSON.stringify({ session_id: SID, cwd: root, tool_name, tool_input, transcript_path: file }), { ...env, VAULT_ROOT: root }).stdout;
  assert.match(run('mcp__tracker__create_issue', { title: 'Alert on Nimbus Search' }), /Nimbus Search/);
  assert.equal(run('mcp__tracker__search_issues', { query: 'Nimbus Search' }), '');
  assert.match(run('Write', { file_path: path.join(root, 'wiki/alerts.md'), content: page('runbook', 'orders-api', '# Alerts\n\nUse Nimbus Search.\n') }), /Nimbus Search/);
  assert.equal(run('Write', { file_path: path.join(root, 'notes.txt'), content: 'Nimbus Search' }), '');
});

test('helpers: command segments, sent files and targets', () => {
  assert.deepEqual(segments('cd x && GH_TOKEN=$(gh auth token -u a) gh pr create --body "a b"; echo "gh pr create x"'), ['cd x', 'gh pr create --body', 'echo', 'gh auth token -u a']);
  assert.deepEqual(sentFiles('for v in a b; do curl -X POST -d @$v.json https://x; done'), ['a.json', 'b.json']);
  assert.deepEqual(sentFiles('gh api x -F body=@note.md --input payload.json').sort(), ['note.md', 'payload.json']);
  const w = outwardBody({ tool_name: 'Bash', tool_input: { command: 'gh pr create --repo Acme/Big-Repo --body "Uses Nimbus Search" https://Nimbus.Example/Path' } }, '/v', { dirs: { wiki: 'wiki' } });
  assert.doesNotMatch(w.body, /Acme|Nimbus\.Example/);
  assert.match(w.body, /Uses Nimbus Search/);
});

test('review fixes: a name at the start of a line or after a tab in a tool result counts as read', () => {
  const root = vault();
  const { file, env } = compacted('Summary.', [
    R.use('r1', 'Read', { file_path: '/work/shop/a.md' }), R.result('r1', 'header\nNimbus Search is our index'),
    R.use('r2', 'Read', { file_path: '/work/shop/b.md' }), R.result('r2', '     1\tPrism Store config'),
  ]);
  const r = runHook('pre-tool-use', pre('gh pr create --body "Nimbus Search and Prism Store"', { transcript_path: file }), { ...env, VAULT_ROOT: root });
  assert.doesNotMatch(r.stdout, /never read/);
});

test('review fixes: a secret in a command never reaches a source label', () => {
  const root = vault();
  const config = loadConfig(root);
  const { file } = transcript([R.use('s', 'Bash', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789" https://api.example.com/x' }), R.result('s', 'store: quiverdb')]);
  const t = loadTranscript(file);
  const { entries } = buildLedger(t, 0, t.lines.length, vocabularyFor(root, config), config, '/');
  assert.equal(entries.find((e) => e.term === 'quiverdb').source, 'Bash command');
});

test('review fixes: written first then echoed back stays flagged; the user naming it clears it', () => {
  const root = vault();
  const { file, env } = compacted('Summary.', [
    R.use('w', 'Bash', { command: 'gh pr create --body "Uses Nimbus Search"' }), R.result('w', 'https://example.com/pull/9'),
    R.use('v', 'Bash', { command: 'gh pr view 9' }), R.result('v', 'Uses Nimbus Search'),
  ]);
  const ctx = () => runHook('pre-tool-use', pre('gh pr edit 9 --body "Nimbus Search again"', { transcript_path: file }), { ...env, VAULT_ROOT: root }).stdout;
  assert.match(ctx(), /never read in this session: Nimbus Search/);
  fs.appendFileSync(file, JSON.stringify({ ...base('/work/shop'), ...R.user('Yes, it is Nimbus Search.') }) + '\n');
  assert.doesNotMatch(ctx(), /never read/);
});

test('review fixes: PR boilerplate is not a product name', () => {
  assert.deepEqual(productPhrases('## Root Cause\n**Rollback Plan:** none\nBreaking Changes: none\nSee [Claude Code](https://example.com)\nCo-Authored-By: Claude Opus 5.5 <x@example.com>'), []);
});

test('review fixes: writes hidden in substitutions, prefixes and attached flags are found; a GraphQL query is not a write', () => {
  const w = (command) => !!outwardBody({ tool_name: 'Bash', tool_input: { command } }, '/v', { dirs: { wiki: 'wiki' } });
  for (const c of ['PR_URL=$(gh pr create --title x --body y)', 'url=$(gh pr create --fill) && echo $url', 'echo "$(gh pr create --fill)"', 'timeout 30 gh pr create --fill', 'xargs -I{} gh issue comment {} --body x', 'curl -d@body.json https://x', 'gh api -XPOST repos/o/r/issues']) assert.ok(w(c), c);
  assert.ok(!w("gh api graphql -f query='query{viewer{login}}'"));
  assert.ok(w("gh api graphql -f query='mutation{addComment(input:{}){clientMutationId}}'"));
  assert.ok(outwardBody({ tool_name: 'mcp__tracker__createIssue', tool_input: { title: 'x' } }, '/v', { dirs: { wiki: 'wiki' } }));
  assert.ok(!outwardBody({ tool_name: 'mcp__tracker__getIssue', tool_input: { id: 'x' } }, '/v', { dirs: { wiki: 'wiki' } }));
  assert.deepEqual(sentFiles('gh pr create --body-file "notes file.md"'), ['notes file.md']);
  assert.deepEqual(sentFiles('gh pr create --body-file ~/n.md'), [path.join(os.homedir(), 'n.md')]);
});

test('review fixes: subagent calls and private sessions get no compaction layers; an earlier ledger is not reused', () => {
  const root = vault();
  const { dir, file, env } = compacted('Summary.');
  const e = { ...env, VAULT_ROOT: root };
  const body = pre('gh pr create --body "Nimbus Search"', { transcript_path: file });
  assert.match(runHook('pre-tool-use', body, e).stdout, /never read/);
  assert.equal(runHook('pre-tool-use', pre('gh pr create --body "Nimbus Search"', { transcript_path: file, agent_id: 'a1', agent_type: 'general' }), e).stdout, '');
  fs.writeFileSync(path.join(dir, 'private.txt'), SID + '\n');
  assert.equal(runHook('pre-tool-use', body, { ...e, VAULT_PRIVATE_SESSIONS: path.join(dir, 'private.txt') }).stdout, '');

  // A ledger saved for the first compaction must not be compared with the second summary.
  const k = transcript(before());
  const ke = { ...k.env, VAULT_ROOT: root };
  const hook = { session_id: SID, transcript_path: k.file, cwd: '/work/shop' };
  runHook('pre-compact', JSON.stringify(hook), ke);
  fs.appendFileSync(k.file, [R.boundary(), R.summary('Short.'), R.use('n', 'Bash', { command: 'cat n' }), R.result('n', 'nothing'), R.boundary()].map((r) => JSON.stringify({ ...base('/work/shop'), ...r })).join('\n') + '\n');
  runHook('post-compact', JSON.stringify({ ...hook, compact_summary: 'Short.' }), ke);
  assert.equal(runHook('user-prompt-submit', JSON.stringify({ ...hook, prompt: 'go on' }), ke).stdout, '');
  assert.match(fs.readFileSync(path.join(k.env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8'), /from an earlier compaction/);
});

test('review fixes: PreToolUse output stays under the cap with a restore, a long trigger and a warning together', () => {
  const root = vault();
  fs.writeFileSync(path.join(root, 'wiki/big.md'), page('runbook', 'orders-api', '<!-- vault:trigger command="gh pr" -->\n## Big\n\n' + 'x '.repeat(4000) + '\n'));
  const { file, env } = transcript(before());
  const e = { ...env, VAULT_ROOT: root };
  const hook = { session_id: SID, transcript_path: file, cwd: '/work/shop' };
  runHook('pre-compact', JSON.stringify(hook), e);
  fs.appendFileSync(file, [R.boundary(), R.summary('Short.')].map((r) => JSON.stringify({ ...base('/work/shop'), ...r })).join('\n') + '\n');
  runHook('post-compact', JSON.stringify({ ...hook, compact_summary: 'Short.' }), e);
  const r = runHook('pre-tool-use', pre('gh pr create --body "Nimbus Search on quiverdb"', { transcript_path: file }), e);
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.length < 10000, String(text.length));
  assert.match(text, /never read in this session: Nimbus Search/);
});

test('recall --session finds the session\'s own reads across compactions, with lines and segments', () => {
  const { dir, file } = compacted('Summary.', [R.use('z', 'Bash', { command: 'cat b' }), R.result('z', 'quiverdb latency budget is 200ms')]);
  const rows = recallSession(file, 'quiverdb');
  assert.deepEqual(rows.map((r) => [r.line, r.segment]), [[3, 1], [14, 2]]);
  const cli = spawnSync(process.execPath, [BIN, 'recall', '--session', SID.slice(0, 8), 'quiverdb latency'], { encoding: 'utf8', env: { ...process.env, VAULT_PROJECTS_DIR: dir, VAULT_PRIVATE_SESSIONS: path.join(dir, 'none.txt') } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /line 14 · after the last compaction · Bash: cat b\n {2}quiverdb latency budget is 200ms/);
  fs.writeFileSync(path.join(dir, 'private.txt'), SID + '\n');
  const priv = spawnSync(process.execPath, [BIN, 'recall', '--session', SID, 'quiverdb'], { encoding: 'utf8', env: { ...process.env, VAULT_PROJECTS_DIR: dir, VAULT_PRIVATE_SESSIONS: path.join(dir, 'private.txt'), CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(priv.status, 1);
  assert.match(priv.stderr, /private/);
});

test('init writes the Compact Instructions section into CLAUDE.md', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vinit-')), 'v');
  initVault({ dir, git: false });
  const md = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
  assert.match(md, /^## Compact Instructions$/m);
  assert.match(md, /"Facts ledger"/);
});

test('speed: a 100 MB transcript stays under the budget for every layer', { skip: !process.env.VAULT_PERF && 'set VAULT_PERF=1' }, () => {
  const root = vault();
  const filler = 'x'.repeat(2000);
  const recs = [];
  let bytes = 0;
  for (let i = 0; bytes < 100 * 1024 * 1024; i++) {
    recs.push(R.use('p' + i, 'Bash', { command: 'cat f' + i }), R.result('p' + i, `${filler} line ${i} orders-api on Nimbus Cloud`));
    bytes += 2600;
    if (i === 20000) recs.push(R.boundary(), R.summary('Summary.'));
  }
  recs.push(...before(), R.boundary(), R.summary('Summary.'));
  const { file, env } = transcript(recs);
  const time = (fn) => { const t0 = Date.now(); fn(); return Date.now() - t0; };
  const e = { ...env, VAULT_ROOT: root };
  const ms = {
    preCompact: time(() => runHook('pre-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop' }), e)),
    restore: time(() => runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', source: 'compact' }), e)),
    postCompact: time(() => runHook('post-compact', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', compact_summary: 'Summary.' }), e)),
    resumeRebuild: time(() => runHook('session-start', JSON.stringify({ session_id: SID, transcript_path: file, cwd: '/work/shop', source: 'resume' }), { ...e, VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) })),
    outward: time(() => runHook('pre-tool-use', pre('gh pr create --body "Nimbus Search and quiverdb"', { transcript_path: file }), e)),
  };
  console.log(`size ${(fs.statSync(file).size / 1048576).toFixed(0)} MB`, ms);
  for (const [k, v] of Object.entries(ms)) assert.ok(v < Number(process.env.VAULT_PERF_MS || 1000), `${k} took ${v} ms`);
});
