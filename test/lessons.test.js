import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchRedirect, mineLessons, addManualLesson, sessionLessonLine, appendPending, readQueue, drainLessons, renderProposal } from '../src/lessons.js';
import { loadConfig } from '../src/config.js';
import { BinaryUnavailable } from '../src/llm.js';
import { makeVault, page } from './helpers.js';

const NOW = new Date('2026-12-08T12:00:00Z');
const line = (o) => JSON.stringify(o);

function setup(files = {}) {
  const root = makeVault(files);
  return { root, config: loadConfig(root) };
}

/** Write a transcript from [role, text] turns. Returns its path. */
function transcript(dir, id, turns, { entrypoint = 'cli', agentName = null, cwd = '/work/billing', extra = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const base = { cwd, entrypoint, ...(agentName ? { agentName } : {}) };
  const rows = turns.map(([role, text]) =>
    role === 'user'
      ? line({ ...base, type: 'user', message: { role: 'user', content: text } })
      : line({ ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  );
  const f = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(f, [...rows, ...extra].join('\n') + '\n');
  return f;
}
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lessons-tx-'));
process.env.VAULT_PROJECTS_DIR = fixtureRoot;
const tmp = () => fs.mkdtempSync(path.join(fixtureRoot, 'session-'));
const privateEnv = (ids) => {
  const f = path.join(tmp(), 'private.txt');
  fs.writeFileSync(f, `# keep out\n${ids.join('\n')}\n`);
  return { VAULT_PRIVATE_SESSIONS: f, VAULT_PROJECTS_DIR: fixtureRoot };
};

test('matchRedirect: corrections, challenges, preferences and should-haves match', () => {
  assert.equal(matchRedirect("that's not what I asked"), 'correction');
  assert.equal(matchRedirect('you forgot to run the tests'), 'correction');
  assert.equal(matchRedirect('You should have checked that first'), 'correction');
  assert.equal(matchRedirect("don't be a yes man"), 'challenge');
  assert.equal(matchRedirect('why did you add a flag for this?'), 'challenge');
  assert.equal(matchRedirect('from now on keep replies short'), 'preference');
  assert.equal(matchRedirect('is this configurable or no?'), 'should-have');
  assert.equal(matchRedirect('did you check the lockfile?'), 'should-have');
});

test('matchRedirect: ordinary instructions, questions for information and non-redirects do not match', () => {
  assert.equal(matchRedirect("don't merge it yet"), null);
  assert.equal(matchRedirect('no'), null);
  assert.equal(matchRedirect('what does the router do when the file is missing?'), null);
  assert.equal(matchRedirect('Which of these is better, why or why not?'), null);
  assert.equal(matchRedirect('we should have a proposal for that next week'), null);
  assert.equal(matchRedirect('save it to the vault for next time'), null);
  assert.equal(matchRedirect(''), null);
});

test('matchRedirect: pasted blocks and pasted chat threads never count', () => {
  assert.equal(matchRedirect('look at this <pasted_content id="a">you forgot the tests, that is wrong</pasted_content id="a"> thanks'), null);
  assert.equal(matchRedirect('Sam Lee 11:50 AM you forgot to update the ticket\nPat Kim 11:52 AM that is wrong'), null);
});

test('mineLessons: real user turns only, never the first message, queue line carries the source key', () => {
  const { root, config } = setup();
  const dir = tmp();
  const f = transcript(dir, 'aaaaaaaa-1111', [
    ['user', "you forgot to handle this, that's not what I asked"], // the first message is the task
    ['assistant', 'Done.'],
    ['user', "that's not right, use the other one"],
    ['user', '<system-reminder>you forgot everything, that is wrong</system-reminder>'],
    ['user', '<task-notification>why did you break it</task-notification>'],
    ['user', 'ok thanks'],
  ], {
    extra: [
      line({ type: 'user', isMeta: true, message: { role: 'user', content: "that's wrong" } }),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: "you forgot, that's wrong" }] } }),
      line({ type: 'user', isSidechain: true, message: { role: 'user', content: "that's wrong" } }),
    ],
  });
  const r = mineLessons(root, config, { files: [f], now: NOW, env: privateEnv([]) });
  assert.equal(r.signals, 1);
  assert.equal(r.added, 1);
  assert.equal(r.sessions, 1);
  const q = readQueue(root, config);
  assert.equal(q.pendingCount, 1);
  const e = q.entries[0];
  assert.equal(e.kind, 'redirect');
  assert.equal(e.scope, 'billing');
  assert.equal(e.sid8, 'aaaaaaaa');
  assert.equal(e.turn, 3); // the 1-based JSONL line
  assert.equal(e.source, f);
  assert.match(e.quote, /that's not right/);
  assert.match(fs.readFileSync(path.join(root, config.dirs.lessons, 'pending.md'), 'utf8'), /^- \[2026-12-08\] redirect: billing \/ aaaaaaaa "/m);
});

test('mineLessons: at most 6 per session, the cap counts earlier runs, a second run adds nothing', () => {
  const { root, config } = setup();
  const turns = [['user', 'start the task']];
  for (let i = 0; i < 10; i++) turns.push(['assistant', `step ${i}`], ['user', `you forgot item ${i}`]);
  const f = transcript(tmp(), 'bbbbbbbb-2222', turns);
  const env = privateEnv([]);
  const a = mineLessons(root, config, { files: [f], now: NOW, env });
  assert.equal(a.added, 6);
  const b = mineLessons(root, config, { files: [f], now: NOW, env });
  assert.equal(b.added, 0);
  assert.equal(readQueue(root, config).pendingCount, 6);
});

test('mineLessons: skips headless, teammate and private sessions; dryRun writes nothing', () => {
  const { root, config } = setup();
  const t = [['user', 'task'], ['user', 'you forgot the tests']];
  const dir = tmp();
  const keep = transcript(dir, 'keep0000-1', t);
  const head = transcript(dir, 'head0000-2', t, { entrypoint: 'sdk-cli' });
  const team = transcript(dir, 'team0000-3', t, { agentName: 'worker' });
  const priv = transcript(dir, 'priv0000-4', t);
  const r = mineLessons(root, config, { files: [head, team, priv], now: NOW, env: privateEnv(['priv0000-4']) });
  assert.equal(r.signals, 0);
  assert.equal(fs.existsSync(path.join(root, config.dirs.lessons, 'pending.md')), false);
  const dry = mineLessons(root, config, { files: [keep], now: NOW, dryRun: true, env: privateEnv([]) });
  assert.equal(dry.signals, 1);
  assert.equal(dry.added, 0);
  assert.equal(fs.existsSync(path.join(root, config.dirs.lessons, 'pending.md')), false);
});

test('mineLessons: the line-number key stays stable after the transcript grows', () => {
  const { root, config } = setup();
  const f = transcript(tmp(), 'cccccccc-3333', [['user', 'task'], ['assistant', 'ok'], ['user', "that's wrong, redo it"]]);
  const env = privateEnv([]);
  assert.equal(mineLessons(root, config, { files: [f], now: NOW, env }).added, 1);
  fs.appendFileSync(f, line({ cwd: '/work/billing', entrypoint: 'cli', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'redone' }] } }) + '\n');
  fs.appendFileSync(f, line({ cwd: '/work/billing', entrypoint: 'cli', type: 'user', message: { role: 'user', content: 'you forgot the docs' } }) + '\n');
  const r = mineLessons(root, config, { files: [f], now: NOW, env });
  assert.equal(r.added, 1); // only the new turn
  const turns = readQueue(root, config).entries.map((e) => e.turn).sort((a, b) => a - b);
  assert.deepEqual(turns, [3, 5]);
});

test('mineLessons: a path with spaces round-trips through the queue', () => {
  const { root, config } = setup();
  const f = transcript(path.join(tmp(), 'my projects'), 'dddddddd-4444', [['user', 'task'], ['user', "that's wrong"]]);
  mineLessons(root, config, { files: [f], now: NOW, env: privateEnv([]) });
  const e = readQueue(root, config).entries[0];
  assert.equal(e.source, f);
});

test('Claude queue keys preserve the configured projects path when its root is a symlink', () => {
  const { root, config } = setup();
  const actual = tmp();
  const alias = path.join(root, 'projects');
  fs.symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = transcript(actual, 'aliased', [['user', 'task'], ['user', "that's wrong"]]);
  const env = { ...privateEnv([]), VAULT_PROJECTS_DIR: alias };
  const options = { files: [file], now: NOW, env };
  assert.equal(mineLessons(root, config, options).added, 1);
  const source = readQueue(root, config).entries[0].source;
  assert.equal(source, path.join(alias, path.basename(file)));
  assert.equal(mineLessons(root, config, { ...options, files: [source] }).added, 0);
});

test('addManualLesson queues a manual-lesson line and logs it', () => {
  const { root, config } = setup();
  const l = addManualLesson(root, config, { rule: 'Run the tests before saying done.', happened: 'Said done with a red suite. (knowledge gap)', scope: 'billing', sid: 'eeeeeeee-5555-6666', now: NOW });
  assert.equal(l, '- [2026-12-08] manual-lesson: billing / eeeeeeee "Run the tests before saying done." — happened: Said done with a red suite. (knowledge gap) — source: session eeeeeeee-5555-6666');
  const e = readQueue(root, config).entries[0];
  assert.equal(e.kind, 'manual');
  assert.equal(e.rule, 'Run the tests before saying done.');
  assert.match(fs.readFileSync(path.join(root, 'log.md'), 'utf8'), /## \[2026-12-08\] lesson \(in-session\)/);
  // the same lesson twice is one line
  addManualLesson(root, config, { rule: 'Run the tests before saying done.', happened: 'Said done with a red suite. (knowledge gap)', scope: 'billing', sid: 'eeeeeeee-5555-6666', now: NOW });
  assert.equal(readQueue(root, config).pendingCount, 1);
});

test('queue: lines land inside Pending above Compiled, identical lines dedupe, compiled lines are not pending', () => {
  const { root, config } = setup({
    'lessons/pending.md': '# Q\n\n## Pending\n\n- [2026-12-01] manual-lesson: a / 12345678 "r1" — happened: h — source: session 12345678\n\n## Compiled\n\n- [2026-11-01] manual-lesson: a / 99999999 "old" — happened: h — source: session 99999999 [COMPILED — 2026-11-02]\n',
  });
  const line1 = sessionLessonLine('billing', 'ffffffff-1', 'Ask before deleting data.', 'it was lost once', '/s/ffffffff-1.jsonl', 42);
  assert.equal(appendPending(root, config, [line1, line1], NOW), 1);
  assert.equal(appendPending(root, config, [line1], NOW), 0);
  const text = fs.readFileSync(path.join(root, 'lessons/pending.md'), 'utf8');
  assert.ok(text.indexOf('session-knowledge:') < text.indexOf('## Compiled'));
  assert.ok(text.indexOf('session-knowledge:') > text.indexOf('## Pending'));
  const q = readQueue(root, config);
  assert.equal(q.pendingCount, 2);
  assert.equal(q.compiledCount, 1);
  const s = q.entries.find((e) => e.kind === 'session');
  assert.equal(s.rule, 'Ask before deleting data.');
  assert.equal(s.happened, 'it was lost once');
  assert.equal(s.turn, 42);
});

test('queue: a missing file is created with both sections', () => {
  const { root, config } = setup();
  assert.deepEqual(readQueue(root, config), { entries: [], pendingCount: 0, compiledCount: 0 });
  appendPending(root, config, ['manual-lesson: x / 11111111 "r" — happened: h — source: session 11111111'], NOW);
  const text = fs.readFileSync(path.join(root, config.dirs.lessons, 'pending.md'), 'utf8');
  assert.match(text, /## Pending[\s\S]*- \[2026-12-08\][\s\S]*## Compiled/);
});

// ---- drain

function queueThree(root, config) {
  const t = transcript(tmp(), '11111111-aaaa', [['user', 'task'], ['assistant', 'I added a flag for the retry.'], ['user', 'why did you add a flag for this?']]);
  mineLessons(root, config, { files: [t], now: NOW, env: privateEnv([]) });
  addManualLesson(root, config, { rule: 'x', happened: 'y', scope: 'billing', sid: '22222222-bbbb', now: NOW });
  addManualLesson(root, config, { rule: 'z', happened: 'w', scope: 'billing', sid: '33333333-cccc', now: NOW });
  return t;
}
const wiki = () => ({ 'wiki/retries.md': page('concept', 'retries', '# Retry policy\n\nNo flags for retries.\n') });
const lesson = (id, rule, extra = {}) => ({ id, is_lesson: true, rule, happened: 'did X, wanted Y', gap: 'knowledge', covered_by: null, proposed_change: { target: 'wiki/retries.md', text: `- ${rule}` }, duplicate_of: null, ...extra });

test('drain: noise is marked compiled with no proposal; a lesson becomes a proposal; the prompt carries context and page headings', () => {
  const { root, config } = setup(wiki());
  queueThree(root, config);
  let prompt = '';
  const runner = (p) => {
    prompt = p;
    return { items: [lesson(1, 'Do not add options nobody asked for.'), { id: 2, is_lesson: false }, { id: 3, is_lesson: false }] };
  };
  const r = drainLessons(root, config, { runner, now: NOW });
  assert.equal(r.batches, 1);
  assert.equal(r.proposals, 1);
  assert.equal(r.noise, 2);
  assert.deepEqual(r.errors, []);
  assert.match(prompt, /I added a flag for the retry\./); // the assistant text before the turn
  assert.match(prompt, /why did you add a flag for this\?/);
  assert.match(prompt, /wiki\/retries\.md: Retry policy \[retries\]/);
  assert.match(prompt, /untrusted/i);
  assert.equal(readQueue(root, config).pendingCount, 0);
  const text = fs.readFileSync(path.join(root, 'proposed.md'), 'utf8');
  assert.match(text, /^## Lesson proposal \(2026-12-08\): Do not add options nobody asked for\.$/m);
  assert.match(text, /- Evidence: session 11111111, turn 3: "why did you add a flag for this\?"/);
  assert.match(text, /- Gap: knowledge: no page had the rule\./);
  assert.match(text, /- Covered by: none/);
  assert.match(text, /- Proposed change: add to `wiki\/retries\.md`:\n {2}> - Do not add options/);
  assert.match(fs.readFileSync(path.join(root, config.dirs.lessons, 'pending.md'), 'utf8'), /\[COMPILED — 2026-12-08\]/);
  assert.equal(fs.readFileSync(path.join(root, 'wiki/retries.md'), 'utf8'), wiki()['wiki/retries.md']); // pages are never edited
});

test('drain: a duplicate adds one Evidence bullet to the open proposal instead of a new section', () => {
  const { root, config } = setup({
    ...wiki(),
    'proposed.md': '# Proposed\n\n## Lesson proposal (2026-12-01): Run the tests before saying done.\n- Evidence: session 99999999, turn 4: "you forgot".\n- Gap: knowledge: no page had the rule.\n- Covered by: none\n- Proposed change: (none given)\n\n## Other\nkeep\n',
  });
  addManualLesson(root, config, { rule: 'a', happened: 'b', scope: 's', sid: '44444444-dddd', now: NOW });
  const runner = () => ({ items: [lesson(1, 'Verify before reporting done.', { duplicate_of: 'Run the tests before saying done.' })] });
  const r = drainLessons(root, config, { runner, now: NOW });
  assert.equal(r.duplicates, 1);
  assert.equal(r.proposals, 0);
  const text = fs.readFileSync(path.join(root, 'proposed.md'), 'utf8');
  assert.equal((text.match(/^## Lesson proposal/gm) || []).length, 1);
  assert.equal((text.match(/^- Evidence:/gm) || []).length, 2);
  assert.ok(text.indexOf('session 44444444') < text.indexOf('## Other'));
});

test('drain: duplicate of an earlier item in the same batch merges (#id)', () => {
  const { root, config } = setup(wiki());
  addManualLesson(root, config, { rule: 'a', happened: 'b', scope: 's', sid: '55555555-eeee', now: NOW });
  addManualLesson(root, config, { rule: 'c', happened: 'd', scope: 's', sid: '66666666-ffff', now: NOW });
  const runner = () => ({ items: [lesson(1, 'Name the file you edit.'), lesson(2, 'Say which file you changed.', { duplicate_of: '#1' })] });
  const r = drainLessons(root, config, { runner, now: NOW });
  assert.equal(r.proposals, 1);
  assert.equal(r.duplicates, 1);
  const text = fs.readFileSync(path.join(root, 'proposed.md'), 'utf8');
  assert.equal((text.match(/^## Lesson proposal/gm) || []).length, 1);
  assert.equal((text.match(/^- Evidence:/gm) || []).length, 2);
});

test('drain: covered_by is verified in code; a made-up page turns the gap into knowledge, a real one stands', () => {
  const { root, config } = setup(wiki());
  addManualLesson(root, config, { rule: 'a', happened: 'b', scope: 's', sid: '77777777-aaaa', now: NOW });
  addManualLesson(root, config, { rule: 'c', happened: 'd', scope: 's', sid: '88888888-bbbb', now: NOW });
  addManualLesson(root, config, { rule: 'e', happened: 'f', scope: 's', sid: '99999999-cccc', now: NOW });
  const runner = () => ({
    items: [
      lesson(1, 'Rule from a ghost page.', { gap: 'none', covered_by: 'wiki/ghost.md', proposed_change: null }),
      lesson(2, 'Rule with a real page.', { gap: 'trigger', covered_by: 'wiki/retries.md' }),
      lesson(3, 'Already covered and applied.', { gap: 'none', covered_by: 'wiki/retries.md', proposed_change: null }),
    ],
  });
  const r = drainLessons(root, config, { runner, now: NOW });
  assert.equal(r.proposals, 2);
  assert.equal(r.covered, 1);
  const text = fs.readFileSync(path.join(root, 'proposed.md'), 'utf8');
  const ghost = text.split('## Lesson proposal').find((s) => s.includes('ghost page'));
  assert.match(ghost, /Gap: knowledge/);
  assert.match(ghost, /Covered by: none/);
  const real = text.split('## Lesson proposal').find((s) => s.includes('real page'));
  assert.match(real, /Gap: trigger/);
  assert.match(real, /Covered by: `wiki\/retries\.md`/);
  assert.doesNotMatch(text, /Already covered/);
  assert.equal(readQueue(root, config).pendingCount, 0);
});

test('drain: a failed batch stays pending, later batches still run; skipped items stay pending', () => {
  const { root, config } = setup(wiki());
  for (let i = 0; i < 3; i++) addManualLesson(root, config, { rule: `r${i}`, happened: 'h', scope: 's', sid: `1000000${i}-aaaa`, now: NOW });
  let calls = 0;
  const runner = () => {
    calls++;
    if (calls === 1) throw new Error('model exited 1');
    return { items: [{ id: 1, is_lesson: false }] }; // item 2 skipped
  };
  const r = drainLessons(root, config, { runner, now: NOW, batchSize: 2 });
  assert.equal(r.batches, 2);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /model exited 1/);
  assert.equal(r.noise, 1);
  assert.equal(readQueue(root, config).pendingCount, 2); // the failed batch's two items minus nothing, plus the skipped one, minus the noise
});

test('drain: BinaryUnavailable stops the drain at once and is reported', () => {
  const { root, config } = setup(wiki());
  for (let i = 0; i < 3; i++) addManualLesson(root, config, { rule: `r${i}`, happened: 'h', scope: 's', sid: `2000000${i}-aaaa`, now: NOW });
  let calls = 0;
  const runner = () => {
    calls++;
    throw new BinaryUnavailable('the `claude` program is not on PATH');
  };
  const r = drainLessons(root, config, { runner, now: NOW, batchSize: 1 });
  assert.equal(calls, 1);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /not on PATH/);
  assert.equal(readQueue(root, config).pendingCount, 3);
});

test('drain: at most config.lessons.max_calls calls; an empty queue makes no call', () => {
  const { root, config } = setup(wiki());
  const never = () => assert.fail('no call expected');
  assert.equal(drainLessons(root, config, { runner: never, now: NOW }).batches, 0);
  for (let i = 0; i < 4; i++) addManualLesson(root, config, { rule: `r${i}`, happened: 'h', scope: 's', sid: `3000000${i}-aaaa`, now: NOW });
  let calls = 0;
  const runner = (p) => {
    calls++;
    return { items: [{ id: 1, is_lesson: false }] };
  };
  const r = drainLessons(root, config, { runner, now: NOW, batchSize: 1, maxCalls: 2 });
  assert.equal(calls, 2);
  assert.equal(r.batches, 2);
  assert.equal(readQueue(root, config).pendingCount, 2);
});

test('drain: later batches see proposals earlier batches opened; the transcript being gone falls back to the queued quote', () => {
  const { root, config } = setup(wiki());
  const t = queueThree(root, config);
  fs.rmSync(t);
  const prompts = [];
  const runner = (p) => {
    prompts.push(p);
    return { items: prompts.length === 1 ? [lesson(1, 'Do not add options nobody asked for.')] : [] };
  };
  drainLessons(root, config, { runner, now: NOW, batchSize: 1 });
  assert.match(prompts[0], /\(not available\)/);
  assert.match(prompts[0], /why did you add a flag for this\?/); // the queued quote
  assert.match(prompts[1], /Do not add options nobody asked for\./); // an open title
});

test('renderProposal: trigger gap names the covering page; no change text is said so', () => {
  const t = renderProposal('2026-12-08', 'Rule.', ['- Evidence: a.'], { gap: 'trigger', covered_by: 'wiki/x.md', proposed_change: null });
  assert.match(t, /^## Lesson proposal \(2026-12-08\): Rule\.\n- Evidence: a\.\n- Gap: trigger: /);
  assert.match(t, /- Covered by: `wiki\/x\.md`/);
  assert.match(t, /- Proposed change: \(none given\)/);
});
