import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

test('plugin manifest, marketplace and package versions agree', () => {
  const v = json('package.json').version;
  assert.equal(json('.claude-plugin/plugin.json').version, v);
  assert.equal(json('.claude-plugin/marketplace.json').plugins[0].version, v);
  assert.equal(json('.claude-plugin/marketplace.json').plugins[0].name, json('.claude-plugin/plugin.json').name);
});

test('plugin hooks call the CLI through ${CLAUDE_PLUGIN_ROOT} and cover all three events', () => {
  const h = json('hooks/hooks.json').hooks;
  assert.match(h.SessionStart[0].hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/the-vault\.js" hook session-start/);
  assert.match(h.PreToolUse[0].hooks[0].command, /hook pre-tool-use/);
  assert.equal(h.PreToolUse[0].matcher, 'Write|Edit|MultiEdit|Bash|mcp__.*');
  assert.match(h.PostToolUseFailure[0].hooks[0].command, /hook post-tool-use-failure/);
  assert.match(h.Stop[0].hooks[0].command, /hook stop/);
  assert.match(h.UserPromptSubmit[0].hooks[0].command, /hook user-prompt-submit/);
  assert.match(h.PreCompact[0].hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/the-vault\.js" hook pre-compact/);
  assert.match(h.PostCompact[0].hooks[0].command, /hook post-compact/);
  assert.equal(h.SessionStart[0].matcher, '', 'SessionStart must also fire on compact and resume');
});

test('package ships what the hooks and docs need and has no dependencies', () => {
  const p = json('package.json');
  assert.deepEqual(p.dependencies, {});
  for (const f of ['bin', 'src', 'hooks', '.claude-plugin', 'examples']) assert.ok(p.files.includes(f), f);
  assert.ok(fs.existsSync(path.join(ROOT, p.bin['the-vault'])));
});

test('release notes: the tag, the version and a dated changelog section must agree', async () => {
  const { releaseNotes } = await import('../scripts/release-notes.js');
  const log = '# Changelog\n\n## 1.2.0 (2026-01-02)\n\n### Add a thing\n\nText.\n\n## 1.1.0 (2026-01-01)\n\nOld.\n';
  assert.deepEqual(releaseNotes('v1.2.0', '1.2.0', log), { title: 'v1.2.0: add a thing', notes: '### Add a thing\n\nText.' });
  assert.throws(() => releaseNotes('v1.2.1', '1.2.0', log), /does not match/);
  assert.throws(() => releaseNotes('v2.0.0', '2.0.0', log), /no section for 2\.0\.0/);
  assert.throws(() => releaseNotes('v1.2.0', '1.2.0', log.replace('(2026-01-02)', '(unreleased)')), /needs a date/);
});
