import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVault, page } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { activation, catalog, resolveSource } from '../src/hosts/index.js';
import { metadata, patchTargets } from '../src/hosts/codex.js';
import { readSession, toolUses } from '../src/transcripts.js';
import { recent, render } from '../src/recent.js';
import { runHook } from '../src/hook.js';
import { runLearn, loadState, renderFile } from '../src/learn.js';
import { runIntegrate } from '../src/integrate.js';
import { appendPending, drainLessons, mineLessons, sessionLessonLine } from '../src/lessons.js';
import { addRule } from '../src/rules.js';
import { acquireLock } from '../src/lock.js';
import { kickCatchUp } from '../src/schedule.js';
import { tick } from '../src/tick.js';
import { configureCodexHooks, inspectCodexHooks } from '../src/install-codex.js';
import { doctor } from '../src/doctor.js';

const fixtures = new URL('./fixtures/codex/', import.meta.url);
const rows = fs.readFileSync(new URL('rollout-synthetic.jsonl', fixtures), 'utf8').trimEnd().split('\n');
const payloads = JSON.parse(fs.readFileSync(new URL('hooks.json', fixtures), 'utf8'));
const BIN = fileURLToPath(new URL('../bin/the-vault.js', import.meta.url));
const NOW = Date.now();
const BEFORE = NOW - 2 * 86400000;
const START = NOW - 86400000;
const stamp = (ms) => new Date(ms).toISOString();
const ID = payloads.start.session_id;
const decision = 'The retry limit must remain five because a sixth request overloads the service.';
const canary = 'ghp_' + 'Q'.repeat(32);

function setup(files = {}, { capture = true, max = 3 } = {}) {
  const root = makeVault({ 'wiki/retries.md': page('concept', 'retries', '# Retry policy\n'), ...files });
  const cwd = path.join(root, 'synthetic');
  fs.mkdirSync(cwd);
  const home = path.join(root, 'codex-home');
  const sources = path.join(home, 'sessions');
  fs.mkdirSync(sources, { recursive: true });
  const env = {
    ...process.env, VAULT_ROOT: root, VAULT_AUTO: 'off', VAULT_STATE_DIR: path.join(root, '.delivery'),
    VAULT_PROJECTS_DIR: path.join(root, 'claude-projects'), VAULT_PRIVATE_SESSIONS: path.join(root, 'private.txt'),
    VAULT_CODEX_SESSIONS_DIR: sources, CODEX_HOME: home, THE_VAULT_HOME: path.join(root, '.config'),
  };
  fs.mkdirSync(env.VAULT_PROJECTS_DIR);
  fs.appendFileSync(path.join(root, 'vault.yaml'),
    '\ncodex:\n  capture: ' + capture + '\n  repos:\n    - ' + JSON.stringify(cwd.replaceAll('\\', '/')) +
    '\n  include_headless: false\nsession_knowledge:\n  settle_hours: 0\n  since: ' + stamp(BEFORE).slice(0, 10) + '\ntriggers:\n  max_per_event: ' + max + '\n');
  const config = loadConfig(root);
  if (capture) activation(root, config, BEFORE);
  return { root, config, cwd, env, sources };
}

function rollout(s, id = ID, meta = {}, extra = []) {
  const record = JSON.parse(rows[0]);
  Object.assign(record.payload, { cwd: s.cwd, id, session_id: id, timestamp: stamp(START) }, meta);
  record.timestamp = stamp(START);
  const file = path.join(s.sources, 'rollout-synthetic-' + id + '.jsonl');
  const body = rows.slice(1, -1).map((row, i) => JSON.stringify({ ...JSON.parse(row), timestamp: stamp(START + (i + 1) * 1000) }));
  fs.writeFileSync(file, [JSON.stringify(record), ...body, ...extra, rows.at(-1)].join('\n'));
  fs.utimesSync(file, new Date(NOW - 500), new Date(NOW - 500));
  return file;
}

function claude(s, id = ID) {
  const d = path.join(s.env.VAULT_PROJECTS_DIR, 'fixture');
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, id + '.jsonl');
  fs.writeFileSync(f, JSON.stringify({ entrypoint: 'cli', cwd: s.cwd, timestamp: stamp(START + 60000),
    type: 'user', message: { content: 'Claude discussed the sandbox fixture.' } }) + '\n');
  return f;
}

function hook(s, event, input = {}, host = 'codex') {
  const result = runHook(event, JSON.stringify({ cwd: s.cwd, session_id: 'active-thread', turn_id: 'turn-one', ...input }), s.env, host);
  assert.equal(result.stderr, '');
  return result.stdout ? JSON.parse(result.stdout) : {};
}
const context = (result) => result.hookSpecificOutput?.additionalContext;
const denied = (result) => result.hookSpecificOutput?.permissionDecisionReason;
const pre = (s, command, other = {}) => hook(s, 'pre-tool-use', { ...payloads.patch, cwd: s.cwd, transcript_path: null, tool_input: { command, ...other }, turn_id: 'turn-one' });
const patch = (...body) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');
const add = (f) => ['*** Add File: ' + f, '+test'];
const update = (f) => ['*** Update File: ' + f, '@@', '-old', '+new'];
const trigger = (id, filename, tool = 'Write|Edit', delivery = 'after') =>
  '---\ntype: reference\nabout: [retries]\n---\n<!-- vault:trigger id="' + id + '" tools="' + tool +
  '" path="(^|/)' + filename + '$" deliver="' + delivery + '" -->\n# ' + id + '\n\nRetry cap remains five.\n';
const userEvent = (message) => JSON.stringify({ timestamp: stamp(START + 120000), type: 'event_msg', payload: { type: 'user_message', message } });

test('A02–A04, A26: metadata and normalized turns retain physical lines and ignore mirror/injected/malformed records', () => {
  const s = setup();
  const f = rollout(s);
  const m = metadata(f);
  assert.equal(m.sessionId, ID);
  assert.equal(m.sessionKey, 'codex-' + ID);
  assert.equal(m.cwd, s.cwd);
  assert.equal(m.repo, 'synthetic');
  assert.equal(m.branch, 'main');
  assert.equal(m.ts, stamp(START));
  const r = readSession(f, m);
  assert.deepEqual(r.turns.map((t) => [t.line, t.role]), [[4, 'user'], [8, 'assistant'], [11, 'user']]);
  assert.equal(r.turns[0].text, decision);
});

test('A02–A04: Codex 0.174.0 paginated rollouts expose typed prompts through completed items', () => {
  const s = setup();
  const records = fs.readFileSync(new URL('rollout-0.174-synthetic.jsonl', fixtures), 'utf8').trimEnd().split('\n');
  const meta = JSON.parse(records[0]);
  meta.payload.cwd = s.cwd;
  const file = path.join(s.sources, 'rollout-native.jsonl');
  fs.writeFileSync(file, [JSON.stringify(meta), ...records.slice(1)].join('\n'));
  const parsed = readSession(file, metadata(file));
  assert.equal(parsed.host, 'codex');
  assert.deepEqual(parsed.turns.map((x) => [x.line, x.role, x.text]), [[4, 'user', 'Keep retries at five.'], [5, 'assistant', 'Understood.']]);
});

test('A05, A06, A09: mixed recall orders by typed prompt and isolates host identity and origins', () => {
  const s = setup();
  rollout(s);
  claude(s);
  for (const [id, meta] of Object.entries({ headless: { source: 'exec' }, agent: { source: { subagent: 'review' } },
    unknown: { source: 'unsupported' }, fork: { forked_from_id: ID }, inherited: { history_base: { path: 'unused' } } })) rollout(s, id, meta);
  const options = { ...s, now: NOW };
  rollout(s, 'worker', { source: 'exec', originator: 'the-vault-extraction' });
  s.config.codex.include_headless = true;
  assert.deepEqual(catalog(s.root, s.config, { env: s.env, only: 'codex:worker' }), []);
  s.config.codex.include_headless = false;
  assert.deepEqual(recent(options).map((r) => r.sessionKey), [ID, 'codex-' + ID]);
  const active = recent({ ...options, exclude: ID, excludeHost: 'codex' });
  assert.deepEqual(active.map((r) => r.sessionKey), [ID]);
  assert.match(render(active), /\[claude\]/);
  assert.match(render(recent(options)), /\[codex\]/);
  const out = hook(s, 'user-prompt-submit', { session_id: ID, prompt: 'What did we just talk about?' });
  assert.match(context(out), /Claude discussed/);
  assert.doesNotMatch(context(out), /sixth request/);
  assert.equal(recent({ ...options, scope: 'repo', cwd: s.root }).length, 0);
});

test('A07, A08, A18, A19, A40: lifecycle context and Stop are deterministic and ordinary prompts never scan sessions', () => {
  const s = setup();
  assert.match(context(hook(s, 'session-start', { ...payloads.start, cwd: s.cwd, transcript_path: null })), /the-vault router/);
  addRule(s.root, s.config, { text: 'Apply the retry rule.', when: { session: true } });
  const original = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = (...args) => {
    if ([s.sources, s.env.VAULT_PROJECTS_DIR].includes(args[0])) scans++;
    return original(...args);
  };
  try {
    assert.match(context(hook(s, 'user-prompt-submit', { prompt: 'Short prompt' })), /Apply the retry rule/);
    assert.equal(scans, 0);
  } finally { fs.readdirSync = original; }
  const stop = hook(s, 'stop');
  assert.match(stop.systemMessage, /standing rules/);
  assert.deepEqual(Object.keys(stop), ['systemMessage']);
  assert.deepEqual(hook(s, 'stop'), {});
  hook(s, 'session-start', { source: 'compact' });
  assert.match(context(hook(s, 'user-prompt-submit', { prompt: 'Next prompt' })), /Apply the retry rule/);
});

test('A10–A16, A34: Bash and transactional patch rules share the delivery limit and match both move paths', () => {
  const s = setup({
    'wiki/after.md': trigger('after-add', 'new.json', 'Write'),
    'wiki/before.md': trigger('before-update', 'old.json', 'Edit', 'before'),
    'wiki/explicit.md': trigger('native-apply', 'moved.json', 'apply_patch'),
    'wiki/duplicate-match.md': trigger('both-move-paths', '(old|moved).json', 'Edit'),
    'wiki/bash.md': page('reference', 'retry', '<!-- vault:trigger tools="Bash" command="git commit" -->\n# Commit guidance\n'),
  }, { max: 2 });
  const workdir = path.join(s.cwd, 'sub');
  fs.mkdirSync(workdir);
  assert.deepEqual(patchTargets(patch(...add('new.json'), '*** Update File: old.json', '*** Move to: moved.json',
    '@@', ' *** Update File: ignored.json', '+*** Delete File: ignored.json'), workdir).map((t) => [path.basename(t.path), t.tool]),
  [['new.json', 'Write'], ['old.json', 'Edit'], ['moved.json', 'Edit']]);
  assert.deepEqual(patchTargets(patch(...add('new.json'), '*** Move to: ignored.json'), workdir), []);
  const cmd = patch(...add('new.json'), '*** Update File: old.json', '*** Move to: moved.json', '@@', '-old', '+new');
  const first = pre(s, cmd, { workdir });
  assert.match(denied(first), /wiki\/before\.md/);
  assert.doesNotMatch(denied(first), /wiki\/after\.md/);
  const second = pre(s, cmd, { workdir });
  assert.equal(denied(second), undefined);
  assert.match(context(second), /wiki\/after\.md/);
  assert.equal((context(second).match(/From wiki\//g) || []).length, 2);
  const third = pre(s, cmd, { workdir });
  assert.match(context(third), /wiki\/explicit\.md/);
  assert.deepEqual(pre(s, cmd, { workdir }), {});
  assert.match(context(hook(s, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'git commit -m "test change"' } })), /Commit guidance/);
  assert.deepEqual(hook(s, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'echo "git commit now"' } }), {});
  assert.match(hook(s, 'stop', { session_id: ID }).systemMessage, /rule from wiki\/before\.md/);
  assert.deepEqual(pre(s, patch(...update('old.json'))), {});
});

test('A17: unknown MCP output cannot clear or establish a route failure', () => {
  const s = setup({ 'wiki/route.md': page('reference', 'routes',
    '<!-- vault:route name="test" tools="mcp__example__read" down-when="unavailable" section="# Alternate route" -->\n# Alternate route\n\nRead a fixture.\n') });
  const payload = { tool_name: 'mcp__example__read' };
  assert.deepEqual(hook(s, 'post-tool-use', { ...payload, tool_response: 'unavailable' }), {});
  assert.equal(denied(hook(s, 'pre-tool-use', payload)), undefined);
  const confirmed = hook(s, 'post-tool-use', { ...payload, tool_response: payloads.mcp.tool_response });
  assert.equal(confirmed.hookSpecificOutput?.hookEventName, 'PostToolUse');
  assert.match(denied(hook(s, 'pre-tool-use', payload)), /route|Route/);
  assert.deepEqual(hook(s, 'post-tool-use', { ...payload, tool_response: 'ok' }), {});
  assert.ok(denied(hook(s, 'pre-tool-use', payload)));
  hook(s, 'post-tool-use', { ...payload, tool_response: { isError: false, content: [] } });
  assert.equal(denied(hook(s, 'pre-tool-use', payload)), undefined);
});

test('A20–A24, A27, A28: opt-in, cutoff, allowlists, native and qualified private IDs, symlinks, and unsupported schemas', () => {
  const s = setup({}, { capture: false });
  const file = rollout(s);
  assert.deepEqual(catalog(s.root, s.config, { env: s.env, now: NOW }), []);
  s.config.codex.capture = true;
  s.config.codex.repos = [];
  assert.deepEqual(catalog(s.root, s.config, { env: s.env, now: NOW }), []);
  s.config.codex.repos = [s.cwd];
  activation(s.root, s.config, BEFORE);
  claude(s);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, ID);
  assert.deepEqual(recent({ ...s, now: NOW }), []);
  assert.deepEqual(hook(s, 'session-start', { session_id: ID }), {});
  let calls = 0;
  const runner = () => { calls++; return { items: [] }; };
  assert.equal(runLearn(s.root, s.config, { env: s.env, now: NOW, only: ID, runner }).calls, 0);
  assert.equal(mineLessons(s.root, s.config, { env: s.env, now: NOW, files: [file] }).signals, 0);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(s.env.VAULT_STATE_DIR), false);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, 'claude:' + ID);
  assert.deepEqual(catalog(s.root, s.config, { env: s.env, now: NOW }).map((x) => x.host), ['codex']);
  const old = rollout(s, 'old', { timestamp: stamp(BEFORE - 86400000) });
  const unlisted = rollout(s, 'unlisted', { cwd: s.root });
  const escaped = path.join(s.root, 'outside');
  fs.mkdirSync(escaped);
  fs.copyFileSync(file, path.join(escaped, 'rollout-escape.jsonl'));
  fs.symlinkSync(escaped, path.join(s.sources, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const f of [old, unlisted, path.join(escaped, 'rollout-escape.jsonl'), path.join(s.sources, 'link', 'rollout-escape.jsonl')]) {
    assert.equal(resolveSource(f, s.root, s.config, { env: s.env, now: NOW }), null);
  }
  s.config.session_knowledge.skip = [s.cwd];
  assert.equal(runLearn(s.root, s.config, { env: s.env, now: NOW, only: ID, runner }).calls, 0);
  assert.equal(calls, 0);
  fs.writeFileSync(path.join(s.sources, 'rollout-opaque.jsonl'), '{"unknown":"schema"}\n');
  const diagnostics = [];
  catalog(s.root, s.config, { env: s.env, purpose: 'diagnostic', diagnostic: (k) => diagnostics.push(k) });
  assert.deepEqual(diagnostics, ['unsupported_codex_schema']);
  assert.deepEqual(hook(s, 'stop', { transcript_path: null }), {});
});

test('A25, A29–A33, A35–A36: filtered source evidence becomes a shared decision with zero unchanged-session calls', () => {
  const legacy = '# Legacy Claude raw bytes\r\n';
  const s = setup({ 'raw/session-knowledge/session-legacy-knowledge.md': legacy });
  const extra = [
    userEvent('That is not right. token=' + canary),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command',
      arguments: JSON.stringify({ command: 'echo ' + canary + ' > retry.json' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 't1', name: 'apply_patch',
      input: patch('*** Add File: retry.md', '+password=' + canary) } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'patch_apply_end', call_id: 't1', status: 'completed', success: true } }),
  ];
  const f = rollout(s, ID, {}, extra);
  const rawItem = { kind: 'decision', statement: 'Retry attempts must remain at or below five.', why: 'A sixth request overloads the service.',
    applies_to: ['retries'], said_by: 'user', quote: decision };
  const learnCalls = [];
  const op = { now: NOW, env: s.env, only: 'codex:' + ID, runner: (prompt) => {
    learnCalls.push(prompt);
    const items = learnCalls.length === 1 ? [rawItem, { ...rawItem, quote: 'invented evidence' },
      { ...rawItem, quote: 'I would prefer eight retry attempts.', said_by: 'assistant' },
      { ...rawItem, statement: canary }] : [];
    return { items };
  } };
  const learned = runLearn(s.root, s.config, op);
  assert.equal(learned.calls, 1);
  assert.equal(learned.items, 1);
  assert.equal(learned.dropped.quote, 1);
  assert.equal(learned.dropped.decision_not_user, 1);
  assert.equal(learned.dropped.secret, 1);
  assert.ok(!learnCalls[0].includes(canary));
  const raw = fs.readFileSync(path.join(s.root, learned.files[0]), 'utf8');
  assert.match(raw, /Host: codex/);
  assert.ok(raw.includes('Transcript timestamp: ' + stamp(START + 3000)));
  assert.match(raw, /transcript line 4/);
  assert.ok(!raw.includes(canary));
  assert.doesNotMatch(JSON.stringify(loadState(s.root)), new RegExp(canary));
  assert.equal(resolveSource('codex://' + ID, s.root, s.config, { env: s.env, now: NOW }).file, fs.realpathSync(f));
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[3]).payload.message, decision);
  assert.equal(fs.readFileSync(path.join(s.root, 'raw/session-knowledge/session-legacy-knowledge.md'), 'utf8'), legacy);
  assert.ok(!render(recent({ ...s, now: NOW })).includes(canary));
  assert.equal(toolUses(f, metadata(f)).length, 0);
  const r = runIntegrate(s.root, s.config, { env: s.env, only: learned.files[0], runner: (_prompt, { schema }) => schema.properties.tags
    ? { tags: [{ n: 1, about: ['retries'] }] }
    : { skip: false, heading: 'Retry limit', markdown: '- Retry attempts must remain at or below five. A sixth request overloads the service.' } });
  assert.equal(r.calls, 2);
  const wiki = fs.readFileSync(path.join(s.root, 'wiki/retries.md'), 'utf8');
  assert.match(wiki, /Retry attempts must remain at or below five/);
  fs.appendFileSync(path.join(s.root, 'wiki/retries.md'), '\n<!-- vault:trigger path="retry.json$" deliver="before" -->\n## Current cap\n' + wiki.match(/Retry attempts must remain at or below five\./)[0] + '\n');
  assert.match(denied(hook(s, 'pre-tool-use', { tool_name: 'Edit', tool_input: { file_path: 'retry.json' } }, 'claude')), /remain at or below five/);
  assert.equal(runLearn(s.root, s.config, op).calls, 0);
  assert.equal(runIntegrate(s.root, s.config, { env: s.env, runner: () => assert.fail('unchanged sources') }).calls, 0);
  const content = fs.readFileSync(f, 'utf8');
  fs.appendFileSync(f, '\n' + userEvent('The backoff is one second.') + '\n');
  assert.ok(fs.readFileSync(f, 'utf8').startsWith(content));
  assert.equal(runLearn(s.root, s.config, op).calls, 1);
  assert.match(learnCalls[1], /The backoff is one second/);
  assert.doesNotMatch(learnCalls[1], /sixth request overloads/);
});

test('A37, A39, A41: cadence locks, partial checkpoints, and changed-prefix refusal', () => {
  const s = setup();
  const f = rollout(s);
  s.config.session_knowledge.chunk_chars = 45;
  const prompts = [];
  const opts = { env: s.env, now: NOW, maxCalls: 1, runner: (p) => { prompts.push(p); return { items: [] }; } };
  const lock = acquireLock(s.root, 'test existing cadence');
  try {
    assert.equal(runLearn(s.root, s.config, opts).busy, true);
    assert.equal(tick(s.root, s.config, { ...opts, label: 'catch-up', now: new Date(NOW) }).busy, true);
  } finally { lock(); }
  assert.equal(runLearn(s.root, s.config, opts).calls, 1);
  assert.equal(loadState(s.root).sessions['codex-' + ID].next_chunk, 1);
  assert.equal(runLearn(s.root, s.config, opts).calls, 1);
  assert.notEqual(prompts[0], prompts[1]);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('a sixth request', 'a ninth request'));
  fs.utimesSync(f, new Date(NOW - 500), new Date(NOW - 500));
  const invalid = runLearn(s.root, s.config, opts);
  assert.equal(invalid.calls, 0);
  assert.equal(invalid.skipped.checkpoint_conflict, 1);
  assert.equal(runLearn(s.root, s.config, { ...opts, env: { ...s.env, VAULT_MODEL_WORKER: '1' } }).calls, 0);
  let spawns = 0;
  const schedule = { env: s.env, config: s.config, now: NOW, spawn: () => { spawns++; } };
  assert.equal(kickCatchUp(s.root, 'the-vault', schedule), true);
  assert.equal(kickCatchUp(s.root, 'the-vault', schedule), false);
  assert.equal(spawns, 1);
});

test('A38: simultaneous Codex invocations record each trigger once', async () => {
  const s = setup({ 'wiki/one.md': trigger('concurrent', 'one.json', 'Write', 'before') });
  const body = { session_id: ID, turn_id: 'turn-one', cwd: s.cwd, tool_name: 'apply_patch', tool_input: { command: patch(...add('one.json')) } };
  const one = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'hook', 'pre-tool-use', '--host', 'codex'], { env: s.env, windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (v) => { out += v; });
    child.on('error', reject);
    child.on('close', (code) => code ? reject(new Error('hook exited ' + code)) : resolve(JSON.parse(out)));
    child.stdin.write(JSON.stringify(body));
  });
  const result = await Promise.all(Array.from({ length: 5 }, one));
  assert.equal(result.filter(denied).length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(s.env.VAULT_STATE_DIR, 'codex-' + ID + '.json'), 'utf8'));
  assert.deepEqual(state.fired, ['concurrent']);
});

test('A21, A42: correction evidence is queued once and stops reaching lesson judges after private exclusion', () => {
  const s = setup();
  const file = rollout(s);
  const opts = { files: [file], env: s.env, now: NOW };
  assert.equal(mineLessons(s.root, s.config, opts).added, 1);
  assert.equal(mineLessons(s.root, s.config, opts).added, 0);
  const line = sessionLessonLine('synthetic', ID, 'That is not right. You forgot to retain the retry limit of five.',
    'repeated evidence', 'codex://' + ID, 11);
  assert.equal(appendPending(s.root, s.config, [line], NOW), 0);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, 'codex:' + ID);
  assert.equal(drainLessons(s.root, s.config, { ...opts, runner: () => { throw Error('private prompt sent'); } }).batches, 0);
});

test('unified exec transcripts use cmd and still filter credentials', () => {
  const s = setup();
  const exec = (cmd) => JSON.stringify({ type: 'response_item', payload: {
    type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd }),
  } });
  const file = rollout(s, ID, {}, [exec('echo ok'), exec('echo ' + canary)]);
  assert.deepEqual(toolUses(file, metadata(file)).map(([line, name, args]) => [line, name, args.command]), [[12, 'Bash', 'echo ok']]);
});

test('Codex capture requires a stable allowlist and honors qualified and shared skip IDs', () => {
  const s = setup();
  // path.relative(checkout, temp) can return an absolute path on a different Windows drive.
  rollout(s, ID, { cwd: process.cwd() });
  claude(s);
  const sessions = () => catalog(s.root, s.config, { env: s.env }).map((x) => x.host);
  s.config.codex.repos = ['.'];
  assert.deepEqual(sessions(), ['claude']);
  if (process.platform === 'win32') {
    s.config.codex.repos = ['\\'];
    assert.deepEqual(sessions(), ['claude']);
  }
  s.config.codex.repos = [process.cwd()];
  assert.deepEqual(sessions().sort(), ['claude', 'codex']);
  s.config.session_knowledge.private = ['codex:' + ID];
  assert.deepEqual(sessions(), ['claude']);
  s.config.session_knowledge.private = [];
  s.config.session_knowledge.skip = [ID];
  assert.deepEqual(sessions(), []);
});

test('manual integration checks private sessions even through alternate paths', () => {
  const name = 'session-codex-' + ID + '-knowledge.md';
  const rel = 'raw/session-knowledge/' + name;
  const s = setup({ [rel]: renderFile({ sid: 'codex-' + ID, scope: 'test', rel: 'codex://' + ID,
    host: 'codex', nativeId: ID, first: 1, last: 4, chunks: 1, firstTs: '', lastTs: '', items: [], stamp: '2026-12-09' }) });
  rollout(s);
  const options = { env: s.env, dryRun: true };
  assert.equal(runIntegrate(s.root, s.config, { ...options, only: rel }).due, 1);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, 'codex:' + ID);
  for (const only of [rel, path.resolve(s.root, rel), 'raw/./session-knowledge/' + name, path.normalize(rel)]) {
    assert.equal(runIntegrate(s.root, s.config, { ...options, only }).due, 0);
  }
});

test('a finished Claude transcript is never opened on replay, but a changed prefix is refused on append', (t) => {
  const s = setup();
  const file = claude(s);
  fs.utimesSync(file, new Date(START), new Date(START));
  const opts = { env: s.env, now: NOW, runner: () => ({ items: [] }) };
  assert.equal(runLearn(s.root, s.config, opts).calls, 1);
  let opens = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (path.basename(String(name)) === ID + '.jsonl') opens++;
    return open(name, ...args);
  });
  assert.equal(runLearn(s.root, s.config, opts).calls, 0);
  assert.equal(opens, 0);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('sandbox', 'changed') + original);
  const result = runLearn(s.root, s.config, { ...opts, only: ID });
  assert.equal(result.calls, 0);
  assert.equal(result.skipped.checkpoint_conflict, 1);
});

test('private or malformed transcript settings preserve Claude guidance, but never inject recall', () => {
  const s = setup();
  claude(s);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, 'claude:active-thread');
  const start = () => context(hook(s, 'session-start', {}, 'claude'));
  const recall = () => hook(s, 'user-prompt-submit', { prompt: 'What did we just discuss?' }, 'claude');
  assert.match(start(), /the-vault router/);
  assert.deepEqual(recall(), {});
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, '');
  fs.appendFileSync(path.join(s.root, 'vault.yaml'), 'session_knowledge:\n  skip: invalid\n');
  assert.match(start(), /the-vault router/);
  assert.deepEqual(recall(), {});
});

test('manual Claude learning overrides automatic exclude and since, but never privacy or Codex activation', () => {
  const s = setup();
  claude(s);
  rollout(s);
  Object.assign(s.config.session_knowledge, { exclude: true, since: '2099-01-01' });
  const opts = { env: s.env, dryRun: true };
  assert.equal(runLearn(s.root, s.config, opts).excluded, true);
  assert.deepEqual(runLearn(s.root, s.config, { ...opts, only: ID }).due_list.map((x) => x.sid), [ID]);
  s.config.session_knowledge.private = [ID];
  assert.equal(runLearn(s.root, s.config, { ...opts, only: ID }).due, 0);
});

test('recall combines host-neutral and legacy exclusions and respects explicit Claude scope', () => {
  const s = setup();
  claude(s);
  rollout(s);
  const env = { ...s.env, CLAUDE_CONFIG_DIR: path.join(s.root, 'claude-config') };
  delete env.VAULT_PRIVATE_SESSIONS;
  const ids = () => recent({ ...s, env }).map((row) => row.host);
  fs.mkdirSync(env.THE_VAULT_HOME, { recursive: true });
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(path.join(env.THE_VAULT_HOME, 'private-sessions.txt'), 'codex:' + ID);
  assert.deepEqual(ids(), ['claude']);
  s.config.session_knowledge.repos = [path.join(s.cwd, 'other')];
  assert.deepEqual(ids(), []);
  s.config.session_knowledge.repos = [];
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'private-sessions.txt'), 'claude:' + ID);
  assert.deepEqual(ids(), []);
  env.VAULT_PRIVATE_SESSIONS = s.env.VAULT_PRIVATE_SESSIONS;
  assert.deepEqual(ids(), ['claude', 'codex']);
});

test('Codex notes survive rollout deletion and capture changes, but still honor privacy and provenance', () => {
  const s = setup();
  const file = rollout(s);
  const item = { kind: 'decision', statement: 'Keep retries at five.', why: 'A sixth request overloads the service.',
    applies_to: ['retries'], said_by: 'user', quote: decision };
  const [rel] = runLearn(s.root, s.config, { env: s.env, now: NOW, runner: () => ({ items: [item] }) }).files;
  fs.unlinkSync(file);
  s.config.codex.repos = [];
  s.config.session_knowledge.exclude = true;
  const dry = () => runIntegrate(s.root, s.config, { env: s.env, dryRun: true });
  assert.equal(dry().due, 1);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, 'codex:' + ID);
  assert.equal(dry().due, 0);
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, '');
  const raw = path.join(s.root, rel);
  const text = fs.readFileSync(raw, 'utf8');
  fs.writeFileSync(raw, text.replace('Native session: ' + ID, 'Native session: different'));
  assert.match(dry().errors[0], /inconsistent Codex provenance/);
  assert.equal(dry().due, 0);
  fs.writeFileSync(raw, text);
  const lessons = [];
  const result = runIntegrate(s.root, s.config, { env: s.env, onLesson: (x) => lessons.push(x),
    runner: () => ({ tags: [{ n: 1, for_assistant: true }] }) });
  assert.deepEqual(result.sources_done, [rel]);
  assert.equal(lessons[0].source, rel);
});

test('doctor explains invalid capture configuration and identifies unsupported app clients', () => {
  const s = setup();
  rollout(s, 'unknown', { source: 'appServer', originator: 'new-client' });
  rollout(s, 'hidden', { source: 'appServer', originator: canary });
  s.config.codex.repos = ['.'];
  const f = doctor(s.root, s.config, { env: s.env, project: s.cwd, run: () => ({ status: 1 }) });
  assert.match(f.find((x) => x.name === 'codex.repos').message, /hooks and capture are disabled/);
  assert.match(f.find((x) => x.name === 'Codex origins').message, /new-client/);
  assert.ok(!JSON.stringify(f).includes(canary));
});

test('custom Codex launchers can be reinstalled and removed without touching similar commands', () => {
  const s = setup();
  const opts = { env: s.env, global: true };
  const file = path.join(s.env.CODEX_HOME, 'hooks.json');
  const existing = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other-the-vault hook stop --host codex' }] }] } };
  fs.writeFileSync(file, JSON.stringify(existing));
  const bin = 'node "/custom folder/launcher.js"';
  assert.equal(configureCodexHooks(s.cwd, bin, opts).changed, true);
  assert.equal(configureCodexHooks(s.cwd, bin, opts).changed, false);
  assert.equal(inspectCodexHooks(s.cwd, s.env).events.Stop, 1);
  configureCodexHooks(s.cwd, '', { ...opts, remove: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), existing);
});

test('Codex upgrade enables the SessionStart context budget and keeps its compaction matcher', () => {
  const s = setup();
  const file = path.join(s.env.CODEX_HOME, 'hooks.json');
  const opts = { env: s.env, global: true };
  const original = { matcher: '^(startup|resume|clear|compact)$', hooks: [
    { type: 'command', command: 'the-vault hook session-start --host codex', timeout: 15 },
    { type: 'command', command: 'custom-session-start', additionalContextLimit: 1000 },
  ] };
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [original] } }));
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', opts).changed, true);
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', opts).changed, false);
  const installed = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionStart[0];
  assert.match('compact', new RegExp(installed.matcher));
  assert.match('resume', new RegExp(installed.matcher));
  assert.deepEqual(installed.hooks, [{ ...original.hooks[0], additionalContextLimit: 9500 }, original.hooks[1]]);
});

test('A43–A47: installation preserves settings and doctor distinguishes duplicate configuration from trust', () => {
  const s = setup();
  const global = path.join(s.env.CODEX_HOME, 'hooks.json');
  const original = { description: 'Existing setup', hooks: { Stop: [{ description: 'Other stop', hooks: [{ type: 'command', command: 'other' }] }] } };
  fs.writeFileSync(global, JSON.stringify(original));
  const opts = { env: s.env, global: true };
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', opts).changed, true);
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', opts).changed, false);
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', { env: s.env }).changed, true);
  assert.equal(configureCodexHooks(s.cwd, 'the-vault', { env: s.env }).changed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(global, 'utf8')).hooks.Stop[0], original.hooks.Stop[0]);
  assert.equal(inspectCodexHooks(s.cwd, s.env).duplicate.length, 7);
  fs.writeFileSync(path.join(s.sources, 'rollout-unsupported.jsonl'), '{"other":"schema"}\n');
  const findings = doctor(s.root, s.config, { env: s.env, project: s.cwd, run: () => ({ status: 1 }) });
  assert.match(findings.find((x) => x.name === 'Codex hooks').message, /configuration only/);
  assert.equal(findings.find((x) => x.name === 'Codex duplicate wiring').level, 'warn');
  assert.match(findings.find((x) => x.name === 'Codex rollout schema').message, /^1 unsupported/);
  const claudeFile = path.join(s.cwd, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudeFile));
  fs.writeFileSync(claudeFile, '{"claude":true}');
  configureCodexHooks(s.cwd, '', { env: s.env, remove: true });
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), '{"claude":true}');
  configureCodexHooks(s.cwd, '', { ...opts, remove: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(global, 'utf8')), original);
  for (const bad of ['{"hooks":42}', '{ invalid']) {
    fs.writeFileSync(global, bad);
    assert.throws(() => configureCodexHooks(s.cwd, 'the-vault', opts), /Invalid Codex hook configuration/);
    assert.equal(fs.readFileSync(global, 'utf8'), bad);
  }
});
