import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeVault, page } from './helpers.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/the-vault.js');
const DEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../examples/demo-vault');
const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...opts });

test('search from inside the demo vault finds the retry policy', () => {
  const r = run(['search', 'retry policy'], { cwd: DEMO });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /wiki\/decisions\/retry-policy\.md/);
});

test('search --json is valid JSON', () => {
  const r = run(['search', 'idempotency', '--json'], { cwd: DEMO });
  assert.ok(Array.isArray(JSON.parse(r.stdout)));
});

test('lint exits 0 on the demo vault and 1 when there is an error', () => {
  assert.equal(run(['lint'], { cwd: DEMO }).status, 0);
  const root = makeVault({ 'wiki/bad.md': '# no frontmatter\n' });
  assert.equal(run(['lint'], { cwd: root }).status, 1);
});

test('outside a vault: clear message, exit 2', () => {
  const r = run(['search', 'x'], { cwd: fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nv-')), env: { ...process.env, THE_VAULT_HOME: fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nv-home-')) } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no vault\.yaml/);
});

test('hook always exits 0, even on garbage input', () => {
  const r = run(['hook', 'pre-tool-use'], { input: 'garbage', cwd: DEMO });
  assert.equal(r.status, 0);
});

test('install writes both hooks and is idempotent', () => {
  const root = makeVault({ 'index.md': '# i\n' });
  const existing = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify(existing));
  assert.equal(run(['install', '--bin', 'the-vault'], { cwd: root }).status, 0);
  assert.equal(run(['install', '--bin', 'the-vault'], { cwd: root }).status, 0);
  const s = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8'));
  assert.equal(s.hooks.SessionStart.length, 1);
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.ok(s.hooks.PreToolUse.some((g) => g.hooks[0].command === 'echo mine'));
  assert.ok(s.hooks.PreToolUse.some((g) => g.hooks[0].command === 'the-vault hook pre-tool-use'));
});

test('--version prints the package version', () => {
  const v = JSON.parse(fs.readFileSync(path.resolve(path.dirname(BIN), '../package.json'), 'utf8')).version;
  assert.equal(run(['--version']).stdout.trim(), v);
});

test('router hint names a command that works: node "<abs>" when vault is not on PATH', () => {
  const r = spawnSync(process.execPath, [BIN, 'hook', 'session-start'], {
    input: JSON.stringify({ cwd: DEMO }),
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/bin:/bin' },
  });
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /node ".*bin[\\/]the-vault\.js" search/);
});

test('init --hooks installs for every project, in a temp HOME only; install --remove undoes it', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nv-g-'));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, THE_VAULT_HOME: path.join(tmp, '.tv'), VAULT_AUTO: 'off' };
  const dir = path.join(tmp, 'v');
  const r = run(['init', dir, '--yes', '--hooks', '--no-git', '--bin', 'x'], { env, cwd: tmp });
  assert.equal(r.status, 0, r.stderr);
  const g = path.join(tmp, '.claude', 'settings.json');
  assert.ok(fs.existsSync(g), 'home settings written');
  assert.match(fs.readFileSync(g, 'utf8'), /hook session-start/);
  assert.equal(fs.existsSync(path.join(dir, '.claude', 'settings.json')), false, 'not duplicated in the vault');
  // a session from an unrelated folder finds the vault through the pointer
  const elsewhere = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nv-else-'));
  const h = spawnSync(process.execPath, [BIN, 'hook', 'session-start'], { encoding: 'utf8', env, cwd: elsewhere, input: '{}' });
  assert.match(h.stdout, /the-vault router/);
  const rm = run(['install', '--remove'], { env, cwd: tmp });
  assert.match(rm.stdout, /hooks removed/);
  assert.equal(fs.readFileSync(g, 'utf8').includes('the-vault'), false);
});

test('init --local-hooks keeps the hooks inside the vault and leaves the home alone', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nv-l-'));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, THE_VAULT_HOME: path.join(tmp, '.tv'), VAULT_AUTO: 'off' };
  const dir = path.join(tmp, 'v');
  assert.equal(run(['init', dir, '--yes', '--local-hooks', '--no-git', '--bin', 'x'], { env, cwd: tmp }).status, 0);
  assert.ok(fs.existsSync(path.join(dir, '.claude', 'settings.json')));
  assert.equal(fs.existsSync(path.join(tmp, '.claude', 'settings.json')), false);
});
