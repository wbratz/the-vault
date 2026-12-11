import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { runHook } from '../src/hook.js';
import { formatServed } from '../src/served.js';

const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'vserved-projects-'));
const stateEnv = () => ({ VAULT_PROJECTS_DIR: projects, VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) });
const user = (text, ts) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
const tool = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

function transcript(lines) {
  const f = path.join(fs.mkdtempSync(path.join(projects, 'vtr-')), 's.jsonl');
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}

test('stop: one line naming searches, pages read and notes stored in this turn only', () => {
  const root = makeVault({ 'wiki/a.md': page('concept', 'x'), 'index.md': '# i\n' });
  const t = transcript([
    user('earlier question', '2026-12-09T10:00:00Z'),
    tool('Read', { file_path: path.join(root, 'wiki/a.md') }), // an earlier turn: must not count
    user('what is the retry policy?', '2026-12-09T11:00:00Z'),
    tool('Bash', { command: 'the-vault search "retry policy"' }),
    tool('Read', { file_path: path.join(root, 'wiki/a.md') }),
    tool('Read', { file_path: path.join(root, 'vault.yaml') }),
    tool('Bash', { command: 'the-vault stage --name note --stdin <<EOF\nx\nEOF' }),
  ]);
  const r = runHook('stop', JSON.stringify({ cwd: root, transcript_path: t, session_id: 's1' }), stateEnv());
  const msg = JSON.parse(r.stdout).systemMessage;
  assert.equal(msg, 'the-vault · searched 1× · read 1 page · stored 1');
});

test('stop: names the rule a trigger delivered this turn', () => {
  const root = makeVault({
    'wiki/runbook.md': page(
      'runbook',
      'deploy',
      '<!-- vault:trigger tools="Edit|Write" path="deploy/.*" section="## Env" -->\n## Env\nkeep at 5\n'
    ),
  });
  const env = stateEnv();
  const t = transcript([user('raise it', '2026-12-09T11:00:00Z'), tool('Edit', { file_path: 'deploy/w.yaml' })]);
  runHook('pre-tool-use', JSON.stringify({ cwd: root, session_id: 's2', tool_name: 'Edit', tool_input: { file_path: 'deploy/w.yaml' } }), env);
  const msg = JSON.parse(runHook('stop', JSON.stringify({ cwd: root, transcript_path: t, session_id: 's2' }), env).stdout).systemMessage;
  assert.match(msg, /rule from wiki\/runbook\.md/);
});

test('stop: silent when nothing was served, on a headless run, with the switch, or outside a vault', () => {
  const root = makeVault({ 'wiki/a.md': page('concept', 'x') });
  const t = transcript([user('hi', '2026-12-09T11:00:00Z'), tool('Bash', { command: 'ls' })]);
  const input = JSON.stringify({ cwd: root, transcript_path: t, session_id: 's3' });
  assert.equal(runHook('stop', input, stateEnv()).stdout, '');
  const t2 = transcript([user('q', '2026-12-09T11:00:00Z'), tool('Bash', { command: 'the-vault search "x"' })]);
  const served = JSON.stringify({ cwd: root, transcript_path: t2, session_id: 's3' });
  assert.notEqual(runHook('stop', served, stateEnv()).stdout, '');
  assert.equal(runHook('stop', served, { ...stateEnv(), CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).stdout, '');
  assert.equal(runHook('stop', served, { ...stateEnv(), VAULT_SERVED: 'off' }).stdout, '');
  assert.equal(runHook('stop', JSON.stringify({ cwd: os.tmpdir(), transcript_path: t2 }), stateEnv()).stdout, '');
});

test('stop: text that only mentions the CLI (a heredoc, an echo) is not a search', () => {
  const root = makeVault({});
  const t = transcript([
    user('write a test', '2026-12-09T11:00:00Z'),
    tool('Bash', { command: 'cat > t.js <<EOF\nthe-vault search "x"\nthe-vault stage --name n --stdin\nEOF' }),
    tool('Bash', { command: 'echo the-vault search "x"' }),
    tool('Bash', { command: 'cd v && node ../bin/the-vault.js search "real"' }),
  ]);
  const msg = JSON.parse(runHook('stop', JSON.stringify({ cwd: root, transcript_path: t, session_id: 's4' }), stateEnv()).stdout).systemMessage;
  assert.equal(msg, 'the-vault · searched 1×');
});

test('stop: a missing or garbage transcript fails open', () => {
  const root = makeVault({});
  assert.equal(runHook('stop', JSON.stringify({ cwd: root, transcript_path: '/nonexistent' }), stateEnv()).stdout, '');
  const t = transcript(['not json', '{"type":']);
  assert.equal(runHook('stop', JSON.stringify({ cwd: root, transcript_path: t }), stateEnv()).stdout, '');
});

test('formatServed pluralises', () => {
  assert.equal(formatServed({ rules: [], searches: 2, pages: ['a.md', 'b.md'], stored: 0 }), 'the-vault · searched 2× · read 2 pages');
});
