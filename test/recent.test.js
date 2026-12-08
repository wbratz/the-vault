import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recent, render, clean, encodeCwd, summarize } from '../src/recent.js';
import { matches, recallContext } from '../src/recall.js';
import { runHook } from '../src/hook.js';
import { makeVault } from './helpers.js';

const ts = (min) => new Date(Date.now() - min * 60000).toISOString();
const line = (o) => JSON.stringify(o);

function config() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
  fs.mkdirSync(path.join(dir, 'projects'));
  return dir;
}

/** Write a transcript. `turns` is [role, text, minutesAgo]. */
function session(cfg, cwd, id, turns, { entrypoint = 'cli', agentName = null, branch = 'main', title = null } = {}) {
  const d = path.join(cfg, 'projects', encodeCwd(cwd));
  fs.mkdirSync(d, { recursive: true });
  const base = { cwd, gitBranch: branch, entrypoint, ...(agentName ? { agentName } : {}) };
  const rows = turns.map(([role, text, min]) =>
    role === 'user'
      ? line({ ...base, type: 'user', timestamp: ts(min), message: { role: 'user', content: text } })
      : line({ ...base, type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } })
  );
  if (title) rows.push(line({ type: 'ai-title', aiTitle: title }));
  const f = path.join(d, `${id}.jsonl`);
  fs.writeFileSync(f, rows.join('\n') + '\n');
  return f;
}
const env = (cfg) => ({ CLAUDE_CONFIG_DIR: cfg });

test('lists interactive sessions newest prompt first, with repo, branch, prompts and last reply', () => {
  const cfg = config();
  session(cfg, '/w/billing', 'aaaaaaaa-1', [['user', 'fix the retry policy', 120], ['assistant', 'Raised nothing.', 119]], { title: 'Retry policy' });
  session(cfg, '/w/search', 'bbbbbbbb-2', [['user', 'add a search flag', 30], ['assistant', 'Added --raw.', 29]], { branch: 'feat-x' });
  const rows = recent({ env: env(cfg) });
  assert.deepEqual(rows.map((r) => r.sessionId), ['bbbbbbbb-2', 'aaaaaaaa-1']);
  assert.equal(rows[0].repo, 'search');
  assert.equal(rows[0].branch, 'feat-x');
  assert.deepEqual(rows[0].prompts, ['add a search flag']);
  assert.equal(rows[0].lastReply, 'Added --raw.');
  assert.equal(rows[1].title, 'Retry policy');
  assert.match(render(rows), /1\. .*search @ feat-x · session bbbbbbbb/);
});

test('skips headless runs, teammates, private sessions, the asking session, and old files', () => {
  const cfg = config();
  session(cfg, '/w/a', 'keep0000-1', [['user', 'real work', 10]]);
  session(cfg, '/w/a', 'head0000-2', [['user', 'headless', 5]], { entrypoint: 'sdk-cli' });
  session(cfg, '/w/a', 'team0000-3', [['user', 'teammate', 5]], { agentName: 'worker' });
  session(cfg, '/w/a', 'priv0000-4', [['user', 'secret', 5]]);
  session(cfg, '/w/a', 'self0000-5', [['user', 'this one', 1]]);
  const old = session(cfg, '/w/a', 'old00000-6', [['user', 'ancient', 10]]);
  const past = new Date(Date.now() - 10 * 86400000);
  fs.utimesSync(old, past, past);
  fs.writeFileSync(path.join(cfg, 'private-sessions.txt'), '# keep out\npriv0000-4\n');
  const rows = recent({ env: env(cfg), exclude: 'self0000-5' });
  assert.deepEqual(rows.map((r) => r.sessionId), ['keep0000-1']);
});

test('tool results and harness messages are not prompts; tags and pasted text are cleaned', () => {
  const cfg = config();
  const f = session(cfg, '/w/a', 'tool0000-1', [['user', 'the real question', 20]]);
  const d = path.dirname(f);
  fs.appendFileSync(f, line({ cwd: '/w/a', entrypoint: 'cli', type: 'user', timestamp: ts(5), message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }) + '\n');
  fs.appendFileSync(f, line({ cwd: '/w/a', entrypoint: 'cli', type: 'user', isMeta: true, timestamp: ts(4), message: { role: 'user', content: 'meta' } }) + '\n');
  fs.appendFileSync(f, line({ cwd: '/w/a', entrypoint: 'cli', type: 'user', timestamp: ts(3), message: { role: 'user', content: '<task-notification>done</task-notification>' } }) + '\n');
  const r = summarize(path.join(d, 'tool0000-1.jsonl'));
  assert.deepEqual(r.prompts, ['the real question']);
  assert.equal(clean('hi <system-reminder>noise</system-reminder> there <pasted_content id="x">SECRET</pasted_content id="x">', 200), 'hi there [pasted text]');
});

test('a /loop tick repeated word for word counts once; a bare slash command is ignored', () => {
  const cfg = config();
  const tick = '/loop check the deploy every five minutes and report back';
  session(cfg, '/w/a', 'loop0000-1', [['user', 'start the migration', 60], ['user', tick, 40], ['user', tick, 20], ['user', '/model', 10]]);
  assert.deepEqual(recent({ env: env(cfg) })[0].prompts, ['start the migration']);
});

test('a huge transcript is read as head and tail; the last prompt is found', () => {
  const cfg = config();
  const f = session(cfg, '/w/big', 'big00000-1', [['user', 'first thing', 500]]);
  const filler = line({ cwd: '/w/big', entrypoint: 'cli', type: 'assistant', timestamp: ts(400), message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(50000) }] } });
  fs.appendFileSync(f, Array(60).fill(filler).join('\n') + '\n'); // about 3 MB
  fs.appendFileSync(f, line({ cwd: '/w/big', entrypoint: 'cli', type: 'user', timestamp: ts(2), message: { role: 'user', content: 'the last prompt' } }) + '\n');
  const r = recent({ env: env(cfg) })[0];
  assert.equal(r.prompts.at(-1), 'the last prompt');
  assert.equal(r.firstPrompt, 'first thing');
});

test('scope repo limits to the current directory; no projects dir gives an empty list', () => {
  const cfg = config();
  session(cfg, '/w/a', 'aaaa0000-1', [['user', 'in a', 10]]);
  session(cfg, '/w/b', 'bbbb0000-2', [['user', 'in b', 5]]);
  assert.deepEqual(recent({ env: env(cfg), scope: 'repo', cwd: '/w/a' }).map((r) => r.sessionId), ['aaaa0000-1']);
  assert.deepEqual(recent({ env: { CLAUDE_CONFIG_DIR: '/nonexistent-dir' } }), []);
  assert.match(render([]), /not proof nothing was discussed/);
});

test('recall patterns match recall asks and nothing ordinary', () => {
  for (const p of ['what did we just talk about?', 'where did we leave off', 'where we left off', 'remind me what we were working on', 'recap our last session']) {
    assert.ok(matches(p), p);
  }
  for (const p of ['fix the retry policy', 'what is the router', 'we talked about this in the doc', '<task-notification>what did we just talk about</task-notification>', 'see <pasted_content id="1">what did we just talk about</pasted_content id="1"> and fix it']) {
    assert.ok(!matches(p), p);
  }
});

test('user-prompt-submit hook: injects sessions on a recall ask, silent otherwise, off by switch', () => {
  const cfg = config();
  session(cfg, '/w/other', 'oth00000-1', [['user', 'wire the staging pipeline', 15]]);
  const root = makeVault({ 'index.md': '# i\n' });
  const e = { ...env(cfg), VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vs-')) };
  const ask = JSON.stringify({ cwd: root, session_id: 'me', prompt: 'what did we just talk about' });
  const out = JSON.parse(runHook('user-prompt-submit', ask, e).stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /wire the staging pipeline/);
  assert.ok(out.hookSpecificOutput.additionalContext.length < 10000);
  assert.equal(runHook('user-prompt-submit', JSON.stringify({ cwd: root, prompt: 'fix the bug' }), e).stdout, '');
  assert.equal(runHook('user-prompt-submit', ask, { ...e, VAULT_RECALL: 'off' }).stdout, '');
});
