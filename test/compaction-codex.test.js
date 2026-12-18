import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVault, page } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { activation } from '../src/hosts/index.js';
import { runHook } from '../src/hook.js';
import { loadTranscript, parseRange, buildLedger, vocabularyFor, shellText } from '../src/compaction.js';
import { outwardBody } from '../src/outward.js';
import { CODEX_HOOKS } from '../src/install-codex.js';

// Synthetic Codex rollouts in the record shapes of the Codex history crate: `session_meta` first, tool calls as
// `response_item` function/custom calls and outputs, user text as `event_msg` items, a compaction as one `compacted`
// record whose `payload.message` is the summary.
const BIN = fileURLToPath(new URL('../bin/the-vault.js', import.meta.url));
const NATIVE = '01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff';
const BEFORE = Date.now() - 2 * 86400e3;
const START = Date.now() - 86400e3;
const iso = (ms) => new Date(ms).toISOString();

function setup({ capture = true } = {}) {
  const root = makeVault({
    'vocabulary/terms.yaml': 'quiverdb:\n  def: "vector store of orders-api"\n  kind: named\norders-api:\n  def: "the order service"\n  kind: named\n',
    'wiki/quiverdb.md': page('concept', 'quiverdb', '# Quiver DB\n'),
  });
  const cwd = path.join(root, 'shop');
  fs.mkdirSync(cwd);
  const home = path.join(root, 'codex-home');
  const sources = path.join(home, 'sessions', '2026', '12', '16');
  fs.mkdirSync(sources, { recursive: true });
  fs.appendFileSync(path.join(root, 'vault.yaml'), `\ncodex:\n  capture: ${capture}\n  repos:\n    - ${JSON.stringify(cwd.replaceAll('\\', '/'))}\n`);
  if (capture) activation(root, loadConfig(root), BEFORE);
  const env = {
    ...process.env, VAULT_ROOT: root, VAULT_AUTO: 'off', VAULT_STATE_DIR: path.join(root, '.state'), CODEX_HOME: home,
    VAULT_CODEX_SESSIONS_DIR: path.join(home, 'sessions'), VAULT_PROJECTS_DIR: path.join(root, 'claude-projects'),
    VAULT_PRIVATE_SESSIONS: path.join(root, 'private.txt'), THE_VAULT_HOME: path.join(root, '.config'),
  };
  const file = path.join(sources, `rollout-2026-12-16T10-00-00-${NATIVE}.jsonl`);
  return { root, cwd, env, file };
}

const rec = (type, payload) => ({ timestamp: iso(START), type, payload });
const R = {
  meta: (cwd) => rec('session_meta', { id: NATIVE, session_id: NATIVE, timestamp: iso(START), cwd, originator: 'Codex Desktop', cli_version: '0.174.0', source: 'vscode' }),
  user: (text) => rec('event_msg', { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text, text_elements: [] }] } }),
  say: (text) => rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }),
  shell: (id, cmd) => rec('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) }),
  out: (id, output) => rec('response_item', { type: 'function_call_output', call_id: id, output }),
  custom: (id, name, input) => rec('response_item', { type: 'custom_tool_call', name, call_id: id, input }),
  customOut: (id, text) => rec('response_item', { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text }] }),
  dev: (text) => rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }),
  compacted: (message) => rec('compacted', { message, replacement_history: [] }),
};

const write = (s, records) => fs.writeFileSync(s.file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
const append = (s, records) => fs.appendFileSync(s.file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
const before = (s) => [
  R.meta(s.cwd),
  R.user('Add a latency alert for orders-api.'),
  R.shell('c1', 'cat config/orders.yaml'),
  R.out('c1', 'service: orders-api\nvector_store: quiverdb\nregion: west'),
  R.dev('the-vault router: quiverdb, orders-api'),
  R.say('The store is quiverdb.'),
];
const hook = (s, event, extra = {}) => {
  const r = runHook(event, JSON.stringify({ session_id: NATIVE, cwd: s.cwd, transcript_path: s.file, model: 'm', turn_id: 'turn-1', ...extra }), s.env, 'codex');
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
};
const ctx = (o) => o.hookSpecificOutput?.additionalContext || '';
const log = (s) => fs.readFileSync(path.join(s.env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('codex rollouts: tool outputs and user text are evidence; the agent, developer context and the summary are not', () => {
  const s = setup();
  write(s, [...before(s), R.compacted('Summary naming quiverdb.')]);
  const t = loadTranscript(s.file);
  assert.equal(t.format, 'codex');
  assert.deepEqual(t.boundaries, [7]);
  const r = parseRange(t);
  assert.deepEqual(r.evidence.map((e) => [e.kind, e.tool, e.line]), [['user', '', 2], ['tool', 'Bash', 4]]);
  assert.equal(r.evidence[1].input.command, 'cat config/orders.yaml');
  assert.deepEqual(r.summaries, [{ line: 7, text: 'Summary naming quiverdb.' }]);
  assert.ok(r.written.some((w) => w.text === 'The store is quiverdb.'));
});

test('codex compaction: SessionStart(compact) delivers lookup, tail and dropped names without a new user prompt', () => {
  const s = setup();
  write(s, [
    ...before(s), R.out('c1', 'Earlier lookup fact: the test label is spruce.'),
    R.say('Tail start sentinel. ' + 'a'.repeat(1200)),
    R.out('c1', 'Tail middle sentinel. ' + 'b'.repeat(1200)),
    R.say('Tail end sentinel. ' + 'c'.repeat(1200)),
  ]);
  assert.deepEqual(hook(s, 'pre-compact', { hook_event_name: 'PreCompact', trigger: 'auto' }), {});
  assert.ok(fs.existsSync(path.join(s.env.VAULT_STATE_DIR, `codex-${NATIVE}.ledger.json`)));
  const dir = path.join(s.env.VAULT_STATE_DIR, 'compact');
  const transcript = path.join(dir, `codex-${NATIVE}-1.txt`);
  const tailFile = path.join(dir, `codex-${NATIVE}-1.tail.txt`);
  const tail = fs.readFileSync(tailFile, 'utf8').trimEnd();
  assert.match(fs.readFileSync(transcript, 'utf8'), /Earlier lookup fact: the test label is spruce\./);
  assert.match(tail, /^\[L\d+ /);
  assert.ok(tail.length <= 4500);
  append(s, [R.compacted('We are adding an alert for orders-api.')]);
  assert.deepEqual(hook(s, 'post-compact', { hook_event_name: 'PostCompact', trigger: 'auto' }), {});
  const output = hook(s, 'session-start', { hook_event_name: 'SessionStart', source: 'compact', permission_mode: 'default' });
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  const text = ctx(output);
  assert.ok(text.startsWith('the-vault: this session was compacted.'));
  assert.ok(text.includes(transcript));
  assert.match(text, /or rely on a detail you are unsure of, you must first Grep/);
  assert.ok(text.indexOf(tail) > text.indexOf('the end of this session before the compaction'));
  for (const marker of ['Tail start sentinel.', 'Tail middle sentinel.', 'Tail end sentinel.']) assert.ok(tail.includes(marker));
  assert.ok(text.indexOf('left out these names') > text.indexOf(tail) + tail.length);
  assert.match(text, /the-vault router/);
  assert.match(text, /left out these names/);
  assert.match(text, /- quiverdb: "vector_store: quiverdb" \(Bash: cat config\/orders\.yaml, line 4\)/);
  assert.doesNotMatch(text, /- orders-api:/);
  assert.match(text, new RegExp(`recall --session ${NATIVE} `), 'the native id, which recall accepts');
  assert.doesNotMatch(ctx(hook(s, 'user-prompt-submit', { prompt: 'go on' })), /left out/, 'delivered once');
  const rows = log(s);
  assert.equal(rows.find((r) => r.event === 'post-compact').dropped, 1);
  assert.equal(rows.find((r) => r.event === 'pre-compact-lookup').tail_chars, tail.length);
  const delivered = rows.find((r) => r.event === 'session-start-lookup');
  assert.equal(delivered.lookup, 'v1');
  assert.ok(delivered.sizes.tail >= tail.length);
});

test('codex lookup on resume retains the file and only includes the tail if no later user prompt was recorded', () => {
  const s = setup();
  write(s, before(s));
  hook(s, 'pre-compact', { trigger: 'manual' });
  append(s, [R.compacted('Short.'), R.say('A continuation within the same turn.')]);
  const resume = () => ctx(hook(s, 'session-start', { source: 'resume' }));
  assert.match(resume(), /the end of this session before the compaction/);
  append(s, [R.user('A new request after compaction.')]);
  const text = resume();
  assert.match(text, /you must first Grep that file/);
  assert.doesNotMatch(text, /the end of this session before the compaction/);
});

test('codex compaction: when PostCompact found no summary, SessionStart(compact) compares with the summary on disk', () => {
  const s = setup();
  write(s, before(s));
  hook(s, 'pre-compact', { trigger: 'manual' });
  hook(s, 'post-compact', { trigger: 'manual' });
  append(s, [R.compacted('Short.')]);
  assert.match(ctx(hook(s, 'session-start', { source: 'compact' })), /- quiverdb/);
});

test('codex compaction: outward writes after a compaction are checked against the rollout', () => {
  const s = setup();
  write(s, [...before(s), R.compacted('Short.')]);
  const pre = (command) => ctx(hook(s, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command } }));
  const text = pre('gh pr create --body "Alert on Nimbus Search for quiverdb"');
  assert.match(text, /Named here but never read in this session: Nimbus Search/);
  assert.match(text, /- line 4 \(Bash: cat config\/orders\.yaml\): "vector_store: quiverdb"/);
  append(s, [R.custom('c2', 'exec', 'curl https://docs.example.com'), R.customOut('c2', 'Nimbus Search is a hosted index')]);
  assert.doesNotMatch(pre('gh pr create --body "Alert on Nimbus Search"'), /never read/);
  const patch = '*** Begin Patch\n*** Add File: ' + path.join(s.root, 'wiki', 'alerts.md') + '\n+Use Prism Lens Pro for alerts.\n*** End Patch';
  assert.match(ctx(hook(s, 'pre-tool-use', { tool_name: 'apply_patch', tool_input: { command: patch } })), /Prism Lens Pro/);
});

test('codex compaction: off without capture opt-in, for a private session, and with VAULT_COMPACTION=off', () => {
  const off = setup({ capture: false });
  write(off, [...before(off), R.compacted('Short.')]);
  assert.equal(ctx(hook(off, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'gh pr create --body "Nimbus Search"' } })), '');
  const s = setup();
  write(s, [...before(s), R.compacted('Short.')]);
  const body = { tool_name: 'Bash', tool_input: { command: 'gh pr create --body "Nimbus Search"' } };
  assert.equal(ctx(hook({ ...s, env: { ...s.env, VAULT_COMPACTION: 'off' } }, 'pre-tool-use', body)), '');
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, NATIVE + '\n');
  assert.equal(ctx(hook(s, 'pre-tool-use', body)), '');
  for (const blocked of [off, s]) {
    hook(blocked, 'pre-compact', { trigger: 'auto' });
    assert.equal(fs.existsSync(path.join(blocked.env.VAULT_STATE_DIR, 'compact')), false);
  }
  const disabled = setup();
  write(disabled, before(disabled));
  disabled.env.VAULT_OFF = '1';
  hook(disabled, 'pre-compact', { trigger: 'auto' });
  assert.equal(fs.existsSync(path.join(disabled.env.VAULT_STATE_DIR, 'compact')), false);
});

test('codex: the installer wires PreCompact and PostCompact; recall --session finds a rollout by id', () => {
  assert.deepEqual(CODEX_HOOKS.PreCompact, ['pre-compact', '^(manual|auto)$']);
  assert.deepEqual(CODEX_HOOKS.PostCompact, ['post-compact', '^(manual|auto)$']);
  const s = setup();
  write(s, [...before(s), R.compacted('Short.'), R.shell('c3', 'cat b'), R.out('c3', 'quiverdb latency budget 200ms')]);
  const r = spawnSync(process.execPath, [BIN, 'recall', '--session', NATIVE.slice(0, 8), 'quiverdb'], { encoding: 'utf8', env: s.env, cwd: s.root });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /line 4 · before compaction 1 · Bash: cat config\/orders\.yaml/);
  assert.match(r.stdout, /line 9 · after the last compaction · Bash: cat b/);
});

test('codex remote compaction: an empty message with an encrypted summary is compared with the kept plain messages, and says so', () => {
  const s = setup();
  write(s, before(s));
  hook(s, 'pre-compact', { trigger: 'auto' });
  append(s, [rec('compacted', { message: '', replacement_history: [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'quiverdb in developer context does not count' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a latency alert for orders-api.' }] },
    { type: 'compaction', encrypted_content: 'opaque' },
  ] })]);
  hook(s, 'post-compact', { trigger: 'auto' });
  const text = ctx(hook(s, 'session-start', { source: 'compact' }));
  assert.match(text, /Codex keeps its compaction summary encrypted/);
  assert.match(text, /- quiverdb/);
  assert.doesNotMatch(text, /- orders-api/, 'kept in plain text');
  assert.equal(log(s).find((r) => r.event === 'post-compact').encrypted, true);
});

test('codex: recall --session refuses a rollout capture does not allow (headless, outside the allowlist)', () => {
  const s = setup();
  const other = path.join(s.root, 'elsewhere');
  fs.mkdirSync(other);
  const id = '99b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff';
  const f = path.join(path.dirname(s.file), `rollout-2026-12-16T11-00-00-${id}.jsonl`);
  fs.writeFileSync(f, [rec('session_meta', { id, timestamp: iso(START), cwd: other, originator: 'codex_exec', source: 'exec' }), R.user('quiverdb secret plan')].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = spawnSync(process.execPath, [BIN, 'recall', '--session', id.slice(0, 8), 'quiverdb'], { encoding: 'utf8', env: s.env, cwd: s.root });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /secret plan/);
});

test('codex: array shell commands use their script; code-mode exec is not a shell; a prompt recorded twice counts once', () => {
  assert.equal(shellText(['bash', '-lc', 'rg -n quiverdb']), 'rg -n quiverdb');
  assert.ok(outwardBody({ tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'gh pr create --body "x"'] } }, '/v', { dirs: { wiki: 'wiki' } }));
  const s = setup();
  write(s, [R.meta(s.cwd),
    rec('response_item', { type: 'function_call', name: 'shell', call_id: 'a', arguments: JSON.stringify({ command: ['bash', '-lc', 'rg -n quiverdb'] }) }),
    R.out('a', 'wiki/quiverdb.md: quiverdb'),
    R.custom('b', 'exec', 'await tools.read("x")'), R.customOut('b', 'vector_store: quiverdb'),
    rec('event_msg', { type: 'user_message', message: 'Check orders-api.' }), R.user('Check orders-api.'),
    rec('response_item', { type: 'function_call', namespace: 'mcp__tracker', name: '_get_issue', call_id: 'm', arguments: '{}' }), R.out('m', 'ok')]);
  const t = loadTranscript(s.file);
  const r = parseRange(t);
  assert.equal(r.evidence.filter((e) => e.kind === 'user').length, 1);
  assert.equal(r.evidence.find((e) => e.line === 5).tool, 'exec');
  assert.equal(r.evidence.find((e) => e.text === 'ok').tool, 'mcp__tracker__get_issue');
  const config = loadConfig(s.root);
  const q = buildLedger(t, 0, t.lines.length, vocabularyFor(s.root, config), config, s.cwd).entries.find((e) => e.term === 'quiverdb');
  assert.equal(q.line, 5, 'the rg listing is not a read; the exec output is');
});

