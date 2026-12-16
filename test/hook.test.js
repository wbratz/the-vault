import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { runHook } from '../src/hook.js';
import { renderRouter } from '../src/router.js';
import { loadConfig } from '../src/config.js';

const stateEnv = () => ({ VAULT_AUTO: 'off', VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) });

test('session-start prints a router that lists existing files and inlines nothing', () => {
  const root = makeVault({ 'hot.md': '# Hot\nSECRET-CONTENT\n', 'index.md': '# Index\n' });
  const { stdout } = runHook('session-start', JSON.stringify({ cwd: root }), { ...stateEnv() });
  const out = JSON.parse(stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  const text = out.hookSpecificOutput.additionalContext;
  assert.match(text, /- hot\.md/);
  assert.match(text, /- index\.md/);
  assert.doesNotMatch(text, /SECRET-CONTENT/);
  assert.ok(Buffer.byteLength(text) < 2048, `router is ${Buffer.byteLength(text)} bytes`);
});

test('router skips listed files that do not exist', () => {
  const root = makeVault({ 'index.md': '# i\n' });
  const text = renderRouter(root, loadConfig(root));
  assert.match(text, /- index\.md/);
  assert.doesNotMatch(text, /hot\.md/);
});

test('outside a vault: no output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novault-'));
  assert.equal(runHook('session-start', JSON.stringify({ cwd: dir }), stateEnv()).stdout, '');
});

test('VAULT_OFF=1: no output', () => {
  const root = makeVault({ 'index.md': '# i\n' });
  assert.equal(runHook('session-start', JSON.stringify({ cwd: root }), { VAULT_OFF: '1' }).stdout, '');
});

test('fails open on bad stdin and unknown events', () => {
  const root = makeVault();
  const bad = runHook('pre-tool-use', 'not json', { VAULT_ROOT: root, ...stateEnv() });
  assert.equal(bad.stdout, '');
  const unk = runHook('nope', '{}', { VAULT_ROOT: root });
  assert.equal(unk.stdout, '');
  assert.match(unk.stderr, /unknown hook event/);
});

test('a broken trigger regex never throws out of the hook', () => {
  const root = makeVault({
    'wiki/a.md': page('runbook', 'a', '<!-- vault:trigger path="(" -->\n## S\nbody\n'),
  });
  const r = runHook('pre-tool-use', JSON.stringify({ cwd: root, tool_name: 'Edit', tool_input: { file_path: 'x.yaml' }, session_id: 's' }), { ...stateEnv() });
  assert.equal(r.stdout, '');
});

test('pre-tool-use with a before trigger outputs a deny decision with the rule as the reason', () => {
  const root = makeVault({
    'wiki/d.md': page('runbook', 'd', '<!-- vault:trigger path="x\\.yaml$" section="## R" deliver="before" -->\n## R\n\nRULE-TEXT\n'),
  });
  const r = runHook('pre-tool-use', JSON.stringify({ cwd: root, session_id: 's', tool_name: 'Edit', tool_input: { file_path: 'x.yaml' } }), { ...stateEnv() });
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /RULE-TEXT/);
});
