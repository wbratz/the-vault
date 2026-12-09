import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initVault, parseTypes } from '../src/init.js';
import { lint } from '../src/lint.js';
import { loadConfig } from '../src/config.js';
import { loadTriggers } from '../src/triggers.js';
import { search } from '../src/search.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/the-vault.js');
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vinit-')), 'my-vault');

test('a fresh vault lints clean, searches, and its example trigger in a code fence is not live', () => {
  const dir = tmp();
  const r = initVault({ dir, name: 'Acme', git: false });
  assert.ok(r.created.includes('vault.yaml') && r.created.includes('wiki/how-this-vault-works.md') && r.created.includes('CLAUDE.md'));
  const cfg = loadConfig(r.root);
  assert.deepEqual(lint(r.root, cfg), []);
  assert.deepEqual(loadTriggers(r.root, cfg), { triggers: [], problems: [] });
  assert.equal(search(r.root, cfg, 'frontmatter')[0].path, 'wiki/how-this-vault-works.md');
});

test('refuses an existing vault, and skips files that already exist', () => {
  const dir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hot.md'), 'mine\n');
  const r = initVault({ dir, git: false });
  assert.deepEqual(r.skipped, ['hot.md']);
  assert.equal(fs.readFileSync(path.join(dir, 'hot.md'), 'utf8'), 'mine\n');
  assert.throws(() => initVault({ dir, git: false }), /already has a vault\.yaml/);
});

test('custom types drive the starter page type and lint', () => {
  const dir = tmp();
  const r = initVault({ dir, types: ['runbook', 'incident'], git: false });
  const page = fs.readFileSync(path.join(r.root, 'wiki/how-this-vault-works.md'), 'utf8');
  assert.match(page, /^type: runbook$/m);
  assert.deepEqual(lint(r.root, loadConfig(r.root)), []);
});

test('parseTypes validates', () => {
  assert.deepEqual(parseTypes('Concept, decision , concept'), ['concept', 'decision']);
  assert.throws(() => parseTypes('Bad Type'), /lowercase/);
  assert.throws(() => parseTypes(' , '), /at least one/);
});

test('hooks option writes settings; git init happens outside a repo and is skipped with git:false', () => {
  const a = initVault({ dir: tmp(), hooks: true, bin: 'the-vault', git: true });
  assert.ok(fs.existsSync(path.join(a.root, '.claude/settings.json')));
  assert.equal(a.git, true);
  assert.ok(fs.existsSync(path.join(a.root, '.git')));
  const b = initVault({ dir: tmp(), git: false });
  assert.equal(b.git, false);
});

test('CLI: init --yes creates a vault, then lint passes; bad types exit 2', () => {
  const dir = tmp();
  const ok = spawnSync(process.execPath, [BIN, 'init', dir, '--yes', '--name', 'CLI Vault', '--no-git'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Created vault/);
  assert.equal(spawnSync(process.execPath, [BIN, 'lint'], { cwd: dir, encoding: 'utf8' }).status, 0);
  const bad = spawnSync(process.execPath, [BIN, 'init', tmp(), '--yes', '--types', 'Bad Type'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /lowercase/);
});

test('a fresh vault is ready for the automatic loop: queues, state ignored, config valid, and a tick on it runs clean', async () => {
  const { tick } = await import('../src/tick.js');
  const dir = tmp();
  const r = initVault({ dir, name: 'Acme', git: false });
  for (const f of ['inbox/.gitkeep', 'lessons/.gitkeep', 'proposed.md', 'applied.md']) assert.ok(r.created.includes(f), f);
  assert.match(fs.readFileSync(path.join(r.root, '.gitignore'), 'utf8'), /\.the-vault\//);
  assert.match(fs.readFileSync(path.join(r.root, 'CLAUDE.md'), 'utf8'), /stage/i);
  const cfg = loadConfig(r.root);
  assert.equal(cfg.schedule.at, '03:00');
  assert.equal(cfg.git.push, false);
  const env = { ...process.env, VAULT_PROJECTS_DIR: path.join(os.tmpdir(), 'no-such-projects-' + Math.random()) };
  const res = tick(r.root, cfg, { runner: () => { throw new Error('nothing to do: no model call'); }, env, noGit: true });
  assert.equal(res.ok, true, res.summary);
  assert.deepEqual(lint(r.root, loadConfig(r.root)).filter((f) => f.level === 'error'), []);
});
