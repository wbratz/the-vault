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
});
