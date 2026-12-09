import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitSync, gitSyncSignal, ensureIgnored } from '../src/gitsync.js';
import { makeVault } from './helpers.js';

const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (root, rel, text = 'x\n') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

function repo(files = {}) {
  const root = makeVault(files);
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.name', 'T');
  sh(root, 'config', 'user.email', 't@example.com');
  return root;
}
const cfg = { git: { commit: true, push: false } };

test('commits only the scoped knowledge paths, never engine or config edits', () => {
  const root = repo();
  write(root, 'wiki/a.md', 'a');
  write(root, 'hot.md', 'h');
  write(root, 'src/engine.js', 'edit in progress');
  const r = gitSync(root, cfg, { message: 'tick: test' });
  assert.equal(r.committed, true);
  assert.equal(r.files, 3); // wiki/a.md, hot.md and the .gitignore the run itself maintains
  assert.match(sh(root, 'log', '-1', '--format=%s'), /tick: test/);
  const tracked = sh(root, 'ls-files').split('\n');
  assert.ok(tracked.includes('wiki/a.md') && tracked.includes('hot.md'));
  assert.ok(!tracked.includes('src/engine.js') && !tracked.includes('vault.yaml'));
  assert.equal(gitSync(root, cfg).committed, false);
  assert.equal(gitSync(root, cfg).note, 'nothing to commit');
});

test('skips a file over 95 MB and lists it; the rest commits', () => {
  const root = repo();
  write(root, 'wiki/small.md', 's');
  const big = path.join(root, 'raw', 'huge.jsonl');
  fs.mkdirSync(path.dirname(big), { recursive: true });
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 96 * 1024 * 1024);
  const r = gitSync(root, cfg);
  assert.equal(r.committed, true);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0], /raw\/huge\.jsonl/);
  const tracked = sh(root, 'ls-files').split('\n');
  assert.ok(tracked.includes('wiki/small.md') && !tracked.includes('raw/huge.jsonl'));
});

test('no-op in a non-repo and when git.commit is false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-'));
  fs.mkdirSync(path.join(dir, 'wiki'));
  fs.writeFileSync(path.join(dir, 'wiki', 'a.md'), 'a');
  const r = gitSync(dir, cfg);
  assert.deepEqual([r.committed, r.pushed, r.note], [false, false, 'not a git repo']);
  assert.ok(!fs.existsSync(path.join(dir, '.gitignore')));
  const root = repo();
  write(root, 'wiki/a.md');
  assert.equal(gitSync(root, { git: { commit: false } }).committed, false);
  assert.equal(sh(root, 'status', '--porcelain').includes('wiki'), true);
});

test('uses a fallback identity only when the repo has none', () => {
  const root = makeVault();
  const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: { ...process.env, ...env } });
  write(root, 'wiki/a.md');
  const r = gitSync(root, cfg, { env });
  assert.equal(r.committed, true);
  assert.equal(spawnSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: root, encoding: 'utf8' }).stdout.trim(), 'the-vault <the-vault@localhost>');
});

test('ensureIgnored is idempotent and gitSync calls it', () => {
  const root = repo();
  assert.equal(ensureIgnored(root), true);
  assert.equal(ensureIgnored(root), false);
  gitSync(root, cfg);
  const lines = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').filter((l) => l === '.the-vault/');
  assert.equal(lines.length, 1);
  const noNl = makeVault();
  fs.writeFileSync(path.join(noNl, '.gitignore'), 'node_modules');
  ensureIgnored(noNl);
  assert.equal(fs.readFileSync(path.join(noNl, '.gitignore'), 'utf8'), 'node_modules\n.the-vault/\n');
});

function withRemote() {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-'));
  sh(bare, 'init', '-q', '--bare', '-b', 'main');
  const a = repo({ 'wiki/log.md': 'base\n' });
  sh(a, 'add', '-A');
  sh(a, 'commit', '-q', '-m', 'base');
  sh(a, 'remote', 'add', 'origin', bare);
  sh(a, 'push', '-q', '-u', 'origin', 'main');
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-'));
  sh(b, 'clone', '-q', bare, '.');
  sh(b, 'config', 'user.name', 'B');
  sh(b, 'config', 'user.email', 'b@example.com');
  return { bare, a, b };
}

test('pushes after a rebase pull; unpushed shows in the signal before', () => {
  const { a, b } = withRemote();
  write(a, 'wiki/new.md', 'n');
  gitSync(a, { git: { commit: true, push: false } });
  assert.deepEqual(gitSyncSignal(a), { uncommitted: 0, unpushed: 1 });
  write(a, 'wiki/more.md', 'm');
  assert.equal(gitSyncSignal(a).uncommitted, 1);
  const r = gitSync(a, { git: { commit: true, push: true } });
  assert.equal(r.pushed, true);
  assert.deepEqual(gitSyncSignal(a), { uncommitted: 0, unpushed: 0 });
  sh(b, 'pull', '-q');
  assert.ok(fs.existsSync(path.join(b, 'wiki', 'new.md')));
});

test('a rebase that conflicts is aborted, the branch is kept, and the error is thrown', () => {
  const { a, b } = withRemote();
  write(b, 'wiki/log.md', 'from b\n');
  sh(b, 'commit', '-q', '-am', 'b');
  sh(b, 'push', '-q');
  write(a, 'wiki/log.md', 'from a\n');
  assert.throws(() => gitSync(a, { git: { commit: true, push: true } }), /git pull --rebase failed.*rebase aborted/s);
  assert.equal(sh(a, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.ok(!fs.existsSync(path.join(a, '.git', 'rebase-merge')) && !fs.existsSync(path.join(a, '.git', 'rebase-apply')));
  assert.equal(gitSyncSignal(a).unpushed, 1);
});

test('a failing push throws git\'s message', () => {
  const { a, bare } = withRemote();
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho nope >&2\nexit 1\n', { mode: 0o755 });
  write(a, 'wiki/x.md');
  assert.throws(() => gitSync(a, { git: { commit: true, push: true } }), /git push failed/);
});

test('signal is zeros outside a repo', () => {
  assert.deepEqual(gitSyncSignal(fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-'))), { uncommitted: 0, unpushed: 0 });
});
