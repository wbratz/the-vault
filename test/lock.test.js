import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireLock, CadenceBusy } from '../src/lock.js';
import { makeVault } from './helpers.js';

const lockFile = (root) => path.join(root, '.the-vault', 'cadence.lock');

test('mounts without hard links retain exclusive ownership, including while the record is empty', (t) => {
  const root = makeVault();
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  const release = acquireLock(root, 'first');
  assert.throws(() => acquireLock(root, 'second'), CadenceBusy);
  release();
  fs.writeFileSync(lockFile(root), '');
  assert.throws(() => acquireLock(root, 'too early'), CadenceBusy);
});

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', '0']);
  return r.pid; // exited, so the pid is free
}

test('acquire writes the holder, release removes the file', () => {
  const root = makeVault();
  const release = acquireLock(root, 'tick');
  const text = fs.readFileSync(lockFile(root), 'utf8');
  assert.match(text, new RegExp(`pid=${process.pid} label=tick since=\\d{4}-`));
  release();
  assert.ok(!fs.existsSync(lockFile(root)));
});

test('a second entry while the holder lives throws CadenceBusy naming the holder', () => {
  const root = makeVault();
  const release = acquireLock(root, 'first');
  assert.throws(
    () => acquireLock(root, 'second'),
    (e) => e instanceof CadenceBusy && /label=first/.test(e.message) && e.name === 'CadenceBusy'
  );
  release();
});

test('a lock held by a dead process is stolen', () => {
  const root = makeVault();
  fs.mkdirSync(path.dirname(lockFile(root)), { recursive: true });
  fs.writeFileSync(lockFile(root), `pid=${deadPid()} label=crashed since=2026-01-01T00:00:00Z\n`);
  const release = acquireLock(root, 'next');
  assert.match(fs.readFileSync(lockFile(root), 'utf8'), /label=next/);
  release();
});

test('a lock older than six hours is stolen even if the pid is alive', () => {
  const root = makeVault();
  fs.mkdirSync(path.dirname(lockFile(root)), { recursive: true });
  fs.writeFileSync(lockFile(root), `pid=${process.pid} label=hung since=2026-01-01T00:00:00Z\n`);
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(lockFile(root), old, old);
  const release = acquireLock(root, 'fresh');
  assert.match(fs.readFileSync(lockFile(root), 'utf8'), /label=fresh/);
  release();
});

test('release removes the file only if it is still ours', () => {
  const root = makeVault();
  const release = acquireLock(root, 'mine');
  fs.writeFileSync(lockFile(root), `pid=${process.pid} label=someone-else since=x\n`);
  release();
  assert.ok(fs.existsSync(lockFile(root)));
  assert.match(fs.readFileSync(lockFile(root), 'utf8'), /someone-else/);
});

test('waitSec polls and takes the lock once the holder releases; gives up after the wait', () => {
  const root = makeVault();
  const release = acquireLock(root, 'holder');
  const t0 = Date.now();
  assert.throws(() => acquireLock(root, 'waiter', { waitSec: 0.3, pollSec: 0.1 }), CadenceBusy);
  assert.ok(Date.now() - t0 >= 250);
  // release from a timer-free angle: a child process holds nothing, so remove then acquire with wait
  release();
  const r2 = acquireLock(root, 'waiter', { waitSec: 1, pollSec: 0.1 });
  r2();
});
