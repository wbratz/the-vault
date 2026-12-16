import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHooks } from '../src/install.js';

function settingsWith(hooks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-install-'));
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  return root;
}
const read = (root) => JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
const commands = (settings, event) => settings.hooks[event].flatMap((g) => g.hooks.map((h) => h.command));

test('reinstall keeps another hook that shares a matcher group with ours', () => {
  const root = settingsWith({
    PreToolUse: [
      {
        matcher: 'Write|Edit|MultiEdit',
        hooks: [
          { type: 'command', command: 'the-vault hook pre-tool-use' },
          { type: 'command', command: 'other-linter check' },
        ],
      },
    ],
  });
  installHooks(root, 'the-vault');
  const cmds = commands(read(root), 'PreToolUse');
  assert.ok(cmds.includes('other-linter check'));
  assert.equal(cmds.filter((c) => c.includes('hook pre-tool-use')).length, 1);
});

test('reinstall is idempotent and leaves unrelated events alone', () => {
  const root = settingsWith({ Notification: [{ matcher: '', hooks: [{ type: 'command', command: 'notify-me' }] }], Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'my-stop' }] }] });
  installHooks(root, 'the-vault');
  installHooks(root, 'the-vault');
  const s = read(root);
  assert.deepEqual(commands(s, 'Notification'), ['notify-me']);
  assert.deepEqual(commands(s, 'Stop'), ['my-stop', 'the-vault hook stop']);
  assert.equal(commands(s, 'SessionStart').length, 1);
  assert.equal(commands(s, 'PreToolUse').length, 1);
  assert.deepEqual(commands(s, 'PreCompact'), ['the-vault hook pre-compact']);
  assert.deepEqual(commands(s, 'PostCompact'), ['the-vault hook post-compact']);
});

import { installGlobalHooks, removeGlobalHooks } from '../src/install.js';

test('global install writes the home settings, keeps other hooks, strips ours from the vault so none run twice', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-home-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'my-stop' }] }] } }));
  const root = settingsWith({});
  installHooks(root, 'the-vault');
  const r = installGlobalHooks(root, 'the-vault', home);
  assert.equal(r.file, path.join(home, '.claude', 'settings.json'));
  assert.equal(r.removedLocal, true);
  const g = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.equal(g.theme, 'dark');
  assert.ok(commands(g, 'Stop').includes('my-stop'));
  assert.ok(commands(g, 'Stop').includes('the-vault hook stop'));
  assert.ok(commands(g, 'SessionStart').includes('the-vault hook session-start'));
  assert.equal(read(root).hooks, undefined);
  // idempotent
  installGlobalHooks(root, 'the-vault', home);
  const g2 = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.equal(commands(g2, 'Stop').filter((c) => c.includes('hook stop')).length, 1);
});

test('remove takes out only our hooks and creates nothing when there are none', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-home-'));
  assert.equal(removeGlobalHooks(home).removed, false);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'my-stop' }] }] } }));
  const root = settingsWith({});
  installGlobalHooks(root, 'the-vault', home);
  assert.equal(removeGlobalHooks(home).removed, true);
  const g = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(g.hooks), ['Stop']);
  assert.deepEqual(commands(g, 'Stop'), ['my-stop']);
});

test('a global install refuses to touch an unparsable home settings file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-home-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ nope');
  assert.throws(() => installGlobalHooks(settingsWith({}), 'the-vault', home), /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), '{ nope');
});
