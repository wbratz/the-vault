import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault } from './helpers.js';
import { runHook } from '../src/hook.js';
import { loadTranscript, parseRange, recallSession } from '../src/compaction.js';
import { renderTranscript, tailOf, lookupBlock, pruneLookups, lookupDir, TAIL_CHARS } from '../src/lookup.js';

// Synthetic Claude Code transcripts: a session that tried one cache size, then settled on another.
const SID = '7c1d2e3f-2222-4333-8444-555566667777';
let uid = 0;
const base = () => ({ sessionId: SID, cwd: '/work/garden', entrypoint: 'cli', timestamp: '2026-12-18T10:00:00.000Z', uuid: `u${++uid}`, isSidechain: false });
const R = {
  user: (text) => ({ type: 'user', message: { role: 'user', content: text } }),
  meta: (text) => ({ type: 'user', isMeta: true, message: { role: 'user', content: text } }),
  say: (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  think: () => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }] } }),
  use: (id, name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }),
  result: (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: false }] } }),
  side: (text) => ({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  boundary: () => ({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto' } }),
  summary: (text) => ({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation. ' + text } }),
};
const line = (r) => JSON.stringify({ ...base(), ...r });

function setup(records) {
  const root = makeVault({});
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'vproj-'));
  const file = path.join(projects, '-work-garden', SID + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(line).join('\n') + '\n');
  const env = { VAULT_AUTO: 'off', VAULT_ROOT: root, VAULT_PROJECTS_DIR: projects, VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')), VAULT_PRIVATE_SESSIONS: path.join(root, 'private.txt') };
  return { root, file, env };
}
const append = (s, records) => fs.appendFileSync(s.file, records.map(line).join('\n') + '\n');
const hook = (s, event, extra = {}, env = {}) => runHook(event, JSON.stringify({ session_id: SID, transcript_path: s.file, cwd: '/work/garden', ...extra }), { ...s.env, ...env });
const ctx = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');
const log = (s) => fs.readFileSync(path.join(s.env.VAULT_STATE_DIR, 'compaction.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

const session = () => [
  R.user('Pick a cache size for the seed index. PLANTED-FACT: the greenhouse door code is 4471.'),
  R.think(),
  R.use('a', 'Bash', { command: 'seedctl bench --cache 64' }),
  R.result('a', 'p99 41ms <system-reminder>hook noise</system-reminder>'),
  R.say('64 MB gives p99 41ms. Trying 256.'),
  R.meta('<command-name>/skill</command-name> skill text'),
  R.side('a subagent thought'),
  R.use('b', 'Bash', { command: 'seedctl bench --cache 256' }),
  R.result('b', 'p99 12ms'),
  R.user('Use 256, not 64. SENTINEL-END-OLIVE'),
  R.say('Settled: cache 256 MB.'),
];

test('render: one entry per turn with its transcript line and role; reminders, thinking, meta and sidechains left out', () => {
  const s = setup(session());
  const { text, starts } = renderTranscript(loadTranscript(s.file));
  assert.match(text, /^\[L1 user\] Pick a cache size/);
  assert.match(text, /\[L3 tool call\] Bash: seedctl bench --cache 64/);
  assert.match(text, /\[L4 tool result\] Bash: p99 41ms/);
  assert.match(text, /\[L5 assistant\] 64 MB gives p99 41ms/);
  assert.match(text, /\[L10 user\] Use 256, not 64\. SENTINEL-END-OLIVE/);
  assert.doesNotMatch(text, /hook noise|private reasoning|skill text|subagent thought/);
  assert.equal(starts.length, 8);
  for (const at of starts) assert.equal(text[at], '[');
});

test('render: tool calls clipped to 500 characters, tool results to 1,500, credentials withheld', () => {
  const s = setup([
    R.use('a', 'Write', { file_path: '/work/garden/x.txt', content: 'c'.repeat(3000) }),
    R.result('a', 'r'.repeat(5000)),
    R.use('b', 'Bash', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789" https://example.com' }),
    R.result('b', 'ok'),
  ]);
  const { text } = renderTranscript(loadTranscript(s.file));
  const call = text.split('\n\n').find((e) => e.startsWith('[L1 '));
  const res = text.split('\n\n').find((e) => e.startsWith('[L2 '));
  assert.equal(call.slice('[L1 tool call] '.length).split(' … [')[0].length, 500);
  assert.match(call, / … \[\d+ more characters\]$/);
  assert.equal(res.slice('[L2 tool result] '.length).split(' … [')[0].length, 1500);
  assert.match(text, /\[L3 tool call\] \[withheld: looks like it holds a credential\]/);
  assert.doesNotMatch(text, /abcdefghijklmnop/);
});

test('render: an earlier compaction shows as a marker and its summary', () => {
  const s = setup([R.user('first'), R.boundary(), R.summary('We chose 64.'), R.user('second')]);
  const { text } = renderTranscript(loadTranscript(s.file));
  assert.match(text, /\[L2 compaction\]/);
  assert.match(text, /\[L3 summary\] This session is being continued[^\n]*We chose 64\./);
  assert.match(text, /\[L4 user\] second/);
});

test('render: a Codex rollout through the same reader; a reply recorded twice is shown once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcodex-'));
  const file = path.join(dir, 'rollout-2026-12-18T10-00-00-01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl');
  const rec = (type, payload) => JSON.stringify({ timestamp: '2026-12-18T10:00:00.000Z', type, payload });
  fs.writeFileSync(file, [
    rec('session_meta', { id: '01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/garden', source: 'cli' }),
    rec('event_msg', { type: 'user_message', message: 'Bench the cache.' }),
    rec('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'seedctl bench' }) }),
    rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'p99 12ms' }),
    rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'hook context' }] }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Cache 256 wins.' }] }),
    rec('event_msg', { type: 'agent_message', message: 'Cache 256 wins.' }),
    rec('compacted', { message: 'Summary: cache 256.', replacement_history: [] }),
  ].join('\n') + '\n');
  const { text } = renderTranscript(loadTranscript(file));
  assert.match(text, /\[L2 user\] Bench the cache\./);
  assert.match(text, /\[L3 tool call\] Bash: seedctl bench/);
  assert.match(text, /\[L4 tool result\] Bash: p99 12ms/);
  assert.equal(text.match(/Cache 256 wins/g).length, 1);
  assert.doesNotMatch(text, /hook context/);
  assert.match(text, /\[L8 compaction\][\s\S]*\[L8 summary\] Summary: cache 256\./);
});

test('codex code mode: a command\'s output from its CommandExecution event is in the readable copy once, and is not evidence the model read it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcodex-'));
  const file = path.join(dir, 'rollout-2026-12-18T11-00-00-01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl');
  const rec = (type, payload) => JSON.stringify({ timestamp: '2026-12-18T11:00:00.000Z', type, payload });
  const call = (id, js) => rec('response_item', { type: 'custom_tool_call', name: 'exec', call_id: id, status: 'completed', input: js });
  const ran = (cmd, out) => rec('event_msg', { type: 'item_completed', turn_id: 't', item: { type: 'CommandExecution', id: 'exec-' + cmd.length, command: ['/bin/zsh', '-lc', cmd], status: 'completed', aggregated_output: out, exit_code: 0 } });
  const wrap = (id, text) => rec('response_item', { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text }] });
  const long = 'PIER-LANTERN-91c2 ' + 'tidewater '.repeat(30);
  fs.writeFileSync(file, [
    rec('session_meta', { id: '01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff', timestamp: '2026-12-18T11:00:00.000Z', cwd: '/work/garden', source: 'cli' }),
    rec('event_msg', { type: 'user_message', message: 'Seed the feed.' }),
    call('c1', 'const r = await tools.exec_command({cmd:"feed seed"}); text({exit_code:r.exit_code});'),
    ran('feed seed', 'MOSS_TILE=slate-0f3a\n'),
    wrap('c1', '{"exit_code":0}'),
    call('c2', 'const r = await tools.exec_command({cmd:"feed first"}); text(r);'),
    ran('feed first', long),
    wrap('c2', JSON.stringify({ exit_code: 0, output: long })),
    rec('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c3', arguments: JSON.stringify({ cmd: 'feed second' }) }),
    rec('response_item', { type: 'function_call_output', call_id: 'c3', output: 'REEF-COPY-77aa second run output' }),
    ran('feed second', 'REEF-COPY-77aa second run output'),
  ].join('\n') + '\n');
  const t = loadTranscript(file);
  const { text } = renderTranscript(t);
  assert.match(text, /\[L4 tool result\] Bash: MOSS_TILE=slate-0f3a/);
  assert.match(text, /\[L5 tool result\] exec: Script completed[\s\S]*exit_code/, 'a wrapper result that is not a copy stays');
  assert.equal(text.match(/PIER-LANTERN-91c2/g).length, 1, 'the wrapper copy (JSON-escaped) is not shown again');
  assert.match(text, /\[L7 tool result\] Bash: PIER-LANTERN-91c2/);
  assert.equal(text.match(/REEF-COPY-77aa/g).length, 1, 'an output before its CommandExecution is not shown again');
  // The model saw only what its script returned: {"exit_code":0} for the seed, the whole output for the first run.
  const evidence = parseRange(t).evidence;
  assert.ok(!evidence.some((e) => e.text.includes('MOSS_TILE')), 'never shown to the model, so never read');
  assert.equal(recallSession(file, 'MOSS_TILE').length, 0);
  assert.ok(evidence.some((e) => e.tool === 'exec' && e.text.includes('PIER-LANTERN-91c2')), 'the wrapper output the model saw stays evidence');
  assert.equal(recallSession(file, 'PIER-LANTERN-91c2')[0].source, 'exec');
});

test('render: the same assistant text later in one turn is the newest state, not a copy', () => {
  const s = setup([
    R.user('run the tests until green'),
    R.say('Tests pass.'),
    R.use('a', 'Bash', { command: 'npm test' }), R.result('a', '1 failing'),
    R.say('Tests fail.'),
    R.use('b', 'Bash', { command: 'npm test' }), R.result('b', '0 failing'),
    R.say('Tests pass.'),
  ]);
  const { text } = renderTranscript(loadTranscript(s.file));
  assert.equal(text.match(/\] Tests pass\./g).length, 2);
  assert.ok(text.endsWith('[L8 assistant] Tests pass.'));
});

test('codex: the same short reply after an answer is a new message; a prompt recorded twice in a row is one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcodex-'));
  const file = path.join(dir, 'rollout-2026-12-18T12-00-00-01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff.jsonl');
  const rec = (type, payload) => JSON.stringify({ timestamp: '2026-12-18T12:00:00.000Z', type, payload });
  const say = (text) => rec('event_msg', { type: 'agent_message', message: text });
  fs.writeFileSync(file, [
    rec('session_meta', { id: '01b2c3d4-aaaa-4bbb-8ccc-ddddeeeeffff', timestamp: '2026-12-18T12:00:00.000Z', cwd: '/work/garden', source: 'cli' }),
    rec('event_msg', { type: 'user_message', message: 'Drop the old seed table?' }),
    rec('event_msg', { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'Drop the old seed table?' }] } }),
    say('It has rows. Reply yes to drop it.'),
    rec('event_msg', { type: 'user_message', message: 'no' }),
    say('Archive it instead? Reply no to skip.'),
    rec('event_msg', { type: 'user_message', message: 'no' }),
    say('Skipped.'),
  ].join('\n') + '\n');
  const t = loadTranscript(file);
  const { text } = renderTranscript(t);
  assert.equal(text.match(/Drop the old seed table/g).length, 1);
  assert.equal(text.match(/\[L\d+ user\] no/g).length, 2);
  assert.equal(parseRange(t).evidence.filter((e) => e.kind === 'user' && e.text === 'no').length, 2);
});

test('tail: at most the limit, starting at an entry; one long entry keeps its header', () => {
  const entries = Array.from({ length: 50 }, (_, i) => `[L${i + 1} user] ${'w'.repeat(200)}`);
  const text = entries.join('\n\n');
  const starts = [];
  let at = 0;
  for (const e of entries) { starts.push(at); at += e.length + 2; }
  const tail = tailOf(text, starts);
  assert.ok(tail.length <= TAIL_CHARS);
  assert.match(tail, /^\[L\d+ user\]/);
  assert.ok(text.endsWith(tail));
  const long = `[L9 tool result] ${'z'.repeat(9000)}END`;
  const t2 = tailOf(long, [0]);
  assert.ok(t2.length <= TAIL_CHARS);
  assert.match(t2, /^\[L9 tool result\] …z+END$/);
  assert.equal(tailOf('[L1 user] short', [0]), '[L1 user] short');
});

test('pre-compact writes the readable copy and its tail, private, numbered by the boundary count', () => {
  const s = setup([R.user('old'), R.boundary(), R.summary('Old summary.'), ...session()]);
  hook(s, 'pre-compact', { trigger: 'auto' });
  const dir = lookupDir(s.env);
  const txt = path.join(dir, `${SID}-2.txt`);
  const tail = path.join(dir, `${SID}-2.tail.txt`);
  if (process.platform !== 'win32') { // Windows has no POSIX permission bits
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(txt).mode & 0o777, 0o600);
    assert.equal(fs.statSync(tail).mode & 0o777, 0o600);
  }
  const body = fs.readFileSync(txt, 'utf8');
  assert.match(body, /\[L1 user\] old/);
  assert.match(body, /PLANTED-FACT: the greenhouse door code is 4471/);
  assert.match(fs.readFileSync(tail, 'utf8'), /SENTINEL-END-OLIVE/);
  const row = log(s).find((r) => r.event === 'pre-compact-lookup');
  assert.equal(row.lookup, 'v1');
  assert.equal(row.n, 2);
  assert.ok(row.chars > 0 && row.tail_chars > 0);
});

test('pre-compact: no readable copy when off, for a private session, a subagent, or VAULT_OFF', () => {
  const cases = [
    [{}, { VAULT_LOOKUP: 'off' }],
    [{}, { VAULT_COMPACTION: 'off' }],
    [{}, { VAULT_OFF: '1' }],
    [{ agent_id: 'sub-1' }, {}],
  ];
  for (const [extra, env] of cases) {
    const s = setup(session());
    hook(s, 'pre-compact', extra, env);
    assert.ok(!fs.existsSync(lookupDir(s.env)), JSON.stringify({ extra, env }));
  }
  const s = setup(session());
  fs.writeFileSync(s.env.VAULT_PRIVATE_SESSIONS, SID + '\n');
  hook(s, 'pre-compact');
  assert.ok(!fs.existsSync(lookupDir(s.env)), 'private');
  const k = setup(session());
  fs.appendFileSync(path.join(k.root, 'vault.yaml'), 'compaction:\n  lookup: false\n');
  hook(k, 'pre-compact');
  assert.ok(!fs.existsSync(lookupDir(k.env)), 'vault.yaml lookup: false');
});

test('pre-compact fails open: an unwritable state dir leaves no copy and the ledger still prints', () => {
  const s = setup(session());
  fs.writeFileSync(path.join(s.env.VAULT_STATE_DIR, 'compact'), 'a file where the folder should be');
  const r = hook(s, 'pre-compact');
  assert.equal(r.stderr, '');
  assert.ok(fs.statSync(path.join(s.env.VAULT_STATE_DIR, 'compact')).isFile());
  assert.equal(ctx(hook(s, 'session-start', { source: 'compact' })).includes('Grep that file'), false);
});

test('session-start(compact): the lookup block first, then the tail, then the router, under the cap', () => {
  const s = setup(session());
  hook(s, 'pre-compact', { trigger: 'auto' });
  const text = ctx(hook(s, 'session-start', { source: 'compact' }));
  const txt = path.join(lookupDir(s.env), `${SID}-1.txt`);
  assert.ok(text.startsWith(lookupBlock(txt)));
  assert.ok(lookupBlock(txt).length < 600);
  assert.match(text, /Before you say you don't know something, ask the user for it, redo work, or rely on a detail you are unsure of, you must first Grep that file for it \(Read around the hits\)\./);
  const tailAt = text.indexOf('the-vault: the end of this session before the compaction');
  assert.ok(tailAt > 0);
  assert.ok(text.indexOf('SENTINEL-END-OLIVE') > tailAt);
  assert.ok(text.length < 10000);
  const row = log(s).find((r) => r.event === 'session-start-lookup');
  assert.equal(row.lookup, 'v1');
  assert.equal(row.sizes.lookup, lookupBlock(txt).length);
  assert.ok(row.sizes.tail > 0 && row.sizes.router >= 0);
});

test('session-start(compact): a copy from an earlier compaction is not handed back as this one', () => {
  const s = setup(session());
  hook(s, 'pre-compact');
  append(s, [R.boundary(), R.summary('Short.'), R.user('more work after the first compaction')]);
  // This compaction's PreCompact did not write (say it failed): the earlier copy must not pose as the latest.
  const text = ctx(hook(s, 'session-start', { source: 'compact' }));
  assert.doesNotMatch(text, /Grep that file/);
});

test('session-start(resume): the tail only when nothing was typed after the compaction', () => {
  const s = setup(session());
  hook(s, 'pre-compact');
  append(s, [R.boundary(), R.summary('We picked 256.')]);
  const quiet = ctx(hook(s, 'session-start', { source: 'resume' }));
  assert.match(quiet, /Grep that file/);
  assert.match(quiet, /SENTINEL-END-OLIVE/);
  append(s, [R.user('next question'), R.say('answer')]);
  const typed = ctx(hook(s, 'session-start', { source: 'resume' }));
  assert.match(typed, /Grep that file/);
  assert.doesNotMatch(typed, /the end of this session before the compaction/);
});

test('session-start on startup, or with no copy, is unchanged', () => {
  const s = setup(session());
  hook(s, 'pre-compact');
  assert.doesNotMatch(ctx(hook(s, 'session-start', { source: 'startup' })), /Grep that file/);
  const k = setup(session());
  assert.doesNotMatch(ctx(hook(k, 'session-start', { source: 'compact' })), /Grep that file/);
});

test('retention: copies older than 14 days are deleted on the next PreCompact', () => {
  const s = setup(session());
  const dir = lookupDir(s.env);
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'gone-1.txt');
  const fresh = path.join(dir, 'kept-1.txt');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(fresh, 'x');
  const past = new Date(Date.now() - 15 * 86400e3);
  fs.utimesSync(old, past, past);
  hook(s, 'pre-compact');
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
  const left = fs.readdirSync(dir).length;
  assert.equal(pruneLookups(s.env, Date.now() + 15 * 86400e3), left);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('pre-compact reuses the previous copy and renders only what came after; the result equals a full render', () => {
  const s = setup(session());
  hook(s, 'pre-compact');
  append(s, [R.boundary(), R.summary('We picked 256.'), R.use('c', 'Bash', { command: 'seedctl warm' }), R.result('c', 'warmed SENTINEL-AFTER-FIRST')]);
  hook(s, 'pre-compact');
  const second = fs.readFileSync(path.join(lookupDir(s.env), `${SID}-2.txt`), 'utf8');
  assert.equal(second, renderTranscript(loadTranscript(s.file)).text + '\n');
  assert.match(fs.readFileSync(path.join(lookupDir(s.env), `${SID}-2.tail.txt`), 'utf8'), /SENTINEL-AFTER-FIRST/);
  const rows = log(s).filter((r) => r.event === 'pre-compact-lookup');
  assert.deepEqual(rows.map((r) => r.incremental), [false, true]);
});

test('a failed write leaves no pointer, so an old copy cannot pose as the latest; the miss is logged', () => {
  const s = setup(session());
  hook(s, 'pre-compact');
  append(s, [R.user('a cancelled compaction left no boundary'), R.say('ok')]);
  const dir = lookupDir(s.env);
  fs.mkdirSync(path.join(dir, `${SID}-1.tail.txt.blocker`));
  // Make the next write fail: the tail file's path becomes a folder.
  fs.rmSync(path.join(dir, `${SID}-1.tail.txt`));
  fs.renameSync(path.join(dir, `${SID}-1.tail.txt.blocker`), path.join(dir, `${SID}-1.tail.txt`));
  hook(s, 'pre-compact');
  assert.ok(!fs.existsSync(path.join(dir, `${SID}.json`)), 'no pointer after a failed write');
  assert.doesNotMatch(ctx(hook(s, 'session-start', { source: 'compact' })), /Grep that file/);
  assert.ok(log(s).some((r) => r.event === 'pre-compact-lookup' && /^failed/.test(r.note)));

  const k = setup(session());
  hook(k, 'pre-compact');
  append(k, [R.boundary(), R.summary('Short.'), R.user('later')]);
  hook(k, 'session-start', { source: 'compact' });
  const miss = log(k).find((r) => r.event === 'session-start-lookup');
  assert.equal(miss.note, 'no copy for this compaction');
  assert.equal(miss.boundaries_after, 1);
});

test('speed: render and inject on a 100 MB transcript', { skip: !process.env.VAULT_PERF && 'set VAULT_PERF=1' }, () => {
  const filler = 'x'.repeat(2000);
  const recs = [];
  let bytes = 0;
  for (let i = 0; bytes < 100 * 1024 * 1024; i++) {
    // Mostly small records (a call, a ~300-character result, a short reply), every tenth with a 2 KB result.
    recs.push(R.use('p' + i, 'Bash', { command: 'grep -n seed src/file' + i + '.js' }), R.result('p' + i, i % 10 ? `src/file.js:12: const seed = grow(${i});\n`.repeat(6) : `${filler} line ${i}`), R.say('Looked at file ' + i + '.'));
    bytes += i % 10 ? 1050 : 2900;
    if (i === 20000) recs.push(R.boundary(), R.summary('Summary.'));
  }
  recs.push(...session());
  const s = setup(recs);
  const time = (fn) => { const t0 = performance.now(); fn(); return Math.round(performance.now() - t0); };
  const pre = [];
  const inject = [];
  for (let k = 0; k < 10; k++) {
    fs.rmSync(lookupDir(s.env), { recursive: true, force: true }); // a cold, full render every time: the worst case
    pre.push(time(() => hook(s, 'pre-compact')));
    inject.push(time(() => hook(s, 'session-start', { source: 'compact' })));
  }
  const p90 = (a) => [...a].sort((x, y) => x - y)[Math.ceil(a.length * 0.9) - 1];
  console.log(`size ${(fs.statSync(s.file).size / 1048576).toFixed(0)} MB, pre-compact p90 ${p90(pre)} ms, session-start p90 ${p90(inject)} ms`);
  assert.ok(p90(pre) < 1000, `pre-compact p90 ${p90(pre)} ms`);
  assert.ok(p90(inject) < 500, `session-start p90 ${p90(inject)} ms`);
});
