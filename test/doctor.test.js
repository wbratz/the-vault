import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctor, formatDoctor } from '../src/doctor.js';
import { DEFAULTS, recordRoot } from '../src/config.js';
import { rootHash } from '../src/schedule.js';
import { makeVault } from './helpers.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const find = (fs_, name) => fs_.find((f) => f.name === name);
const noRun = () => ({ status: 1, stdout: '', stderr: '' });

function setup() {
  const root = makeVault();
  const home = tmp('home-');
  const bin = tmp('bin-');
  const projects = tmp('proj-');
  const env = { PATH: bin, THE_VAULT_HOME: path.join(home, 'tv'), VAULT_PROJECTS_DIR: projects, VAULT_PRIVATE_SESSIONS: path.join(home, 'private.txt') };
  return { root, home, bin, projects, env, now: Date.parse('2026-12-08T12:00:00Z') };
}
const run = (s, over = {}) => doctor(s.root, DEFAULTS, { env: s.env, home: s.home, now: s.now, platform: 'darwin', run: noRun, ...over });

test('a half-wired vault gets warnings, one per gap, and the summary counts them', () => {
  const s = setup();
  const f = run(s);
  assert.equal(find(f, 'vault.yaml').level, 'ok');
  assert.equal(find(f, 'claude').level, 'warn');
  assert.match(find(f, 'claude').message, /learning and integrating/);
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PreToolUse']) {
    assert.equal(find(f, `hook ${e}`).level, 'warn');
    assert.match(find(f, `hook ${e}`).message, /the-vault install/);
  }
  assert.equal(find(f, 'schedule').level, 'warn');
  assert.match(find(f, 'schedule').message, /SessionStart catch-up/);
  assert.equal(find(f, 'last tick').level, 'warn');
  assert.equal(find(f, 'cadence lock').level, 'ok');
  assert.equal(find(f, 'transcripts').level, 'ok');
  assert.equal(find(f, 'inbox/').level, 'warn');
  assert.equal(find(f, 'lessons/').level, 'warn');
  const text = formatDoctor(f);
  const lines = text.split('\n');
  assert.match(lines[0], /^ok  vault\.yaml: /);
  assert.match(lines.at(-1), /^\d+ problems$/);
  assert.equal(Number(lines.at(-1).split(' ')[0]), f.filter((x) => x.level !== 'ok').length);
});

test('wired hooks, installed schedule, claude on PATH, folders: all ok', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  fs.mkdirSync(path.join(s.root, '.claude'));
  fs.writeFileSync(
    path.join(s.root, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'the-vault hook session-start' }] }] } })
  );
  fs.mkdirSync(path.join(s.home, '.claude'));
  fs.writeFileSync(
    path.join(s.home, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ command: 'node x the-vault.js hook user-prompt-submit' }] }],
        PreToolUse: [{ matcher: 'Write', hooks: [{ command: 'the-vault hook pre-tool-use' }] }],
        Stop: [{ hooks: [{ command: 'the-vault hook stop' }] }],
        PreCompact: [{ hooks: [{ command: 'the-vault hook pre-compact' }] }],
      },
    })
  );
  fs.mkdirSync(path.join(s.root, 'inbox'));
  fs.mkdirSync(path.join(s.root, 'lessons'));
  const agents = path.join(s.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `com.the-vault.${rootHash(s.root)}.plist`), '<key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer>');
  fs.mkdirSync(path.join(s.root, '.the-vault'));
  fs.writeFileSync(path.join(s.root, '.the-vault', 'state.json'), JSON.stringify({ tick: { at: new Date(s.now - 3600e3).toISOString(), ok: true, summary: '3 pages' } }));
  recordRoot(s.root, s.env);
  const f = run(s);
  assert.deepEqual(f.filter((x) => x.level !== 'ok').map((x) => x.name), []);
  assert.equal(find(f, 'schedule').message, 'launchd at 03:00');
  assert.match(formatDoctor(f).split('\n').at(-1), /^0 problems$/);
});

test('a failed last tick fails and shows its summary; an old one is overdue', () => {
  const s = setup();
  fs.mkdirSync(path.join(s.root, '.the-vault'));
  const write = (at, ok) => fs.writeFileSync(path.join(s.root, '.the-vault', 'state.json'), JSON.stringify({ tick: { at: new Date(at).toISOString(), ok, summary: 'git push failed' } }));
  write(s.now - 3600e3, false);
  const bad = find(run(s), 'last tick');
  assert.equal(bad.level, 'fail');
  assert.match(bad.message, /git push failed/);
  assert.match(formatDoctor(run(s)).split('\n').at(-1), /\(1 failing\)$/);
  write(s.now - 40 * 3600e3, true);
  assert.equal(find(run(s), 'last tick').level, 'warn');
  assert.match(find(run(s), 'last tick').message, /overdue/);
});

test('missing vault.yaml types fails; a held lock and a stale lock warn differently', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'vault.yaml'), 'dirs: {raw: raw}\n');
  assert.equal(find(run(s), 'vault.yaml').level, 'fail');
  fs.mkdirSync(path.join(s.root, '.the-vault'));
  const lock = path.join(s.root, '.the-vault', 'cadence.lock');
  fs.writeFileSync(lock, `pid=${process.pid} label=tick since=x\n`);
  const held = find(run(s), 'cadence lock');
  assert.equal(held.level, 'warn');
  assert.match(held.message, /held by a running tick/);
  const old = new Date(s.now - 8 * 3600e3);
  fs.utimesSync(lock, old, old);
  assert.match(find(run({ ...s, now: Date.now() }), 'cadence lock').message, /stale/);
});

test('a default vault pointer to another vault warns; a missing transcripts folder warns', () => {
  const s = setup();
  recordRoot('/somewhere/else', s.env);
  fs.rmSync(s.projects, { recursive: true });
  const f = run(s);
  assert.equal(find(f, 'default vault').level, 'warn');
  assert.match(find(f, 'default vault').message, /[\\/]somewhere[\\/]else/);
  assert.equal(find(f, 'transcripts').level, 'warn');
});

test('uncommitted knowledge files in a git vault warn', async () => {
  const { spawnSync } = await import('node:child_process');
  const s = setup();
  spawnSync('git', ['init', '-q'], { cwd: s.root });
  fs.mkdirSync(path.join(s.root, 'wiki'));
  fs.writeFileSync(path.join(s.root, 'wiki', 'a.md'), 'a');
  const g = find(run(s), 'git');
  assert.equal(g.level, 'warn');
  assert.match(g.message, /1 uncommitted/);
});
