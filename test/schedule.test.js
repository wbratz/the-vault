import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitWords, scheduleInstall, scheduleUninstall, scheduleStatus, lastTick, overdue, kickCatchUp, rootHash } from '../src/schedule.js';
import { DEFAULTS, pointerFile } from '../src/config.js';
import { makeVault } from './helpers.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const BIN = 'node "/opt/my tools/bin/the-vault.js"';

/** A fake spawnSync. `tab` is the fake crontab; `systemd` says whether systemctl exists. */
function fake({ systemd = true, tab = '' } = {}) {
  const calls = [];
  const state = { tab };
  const run = (file, args, opts = {}) => {
    calls.push([file, ...args]);
    if (file === 'systemctl') return { status: systemd ? 0 : 1, stdout: '', stderr: '' };
    if (file === 'crontab' && args[0] === '-l') return state.tab ? { status: 0, stdout: state.tab } : { status: 1, stdout: '', stderr: 'no crontab' };
    if (file === 'crontab' && args[0] === '-') {
      state.tab = opts.input;
      return { status: 0 };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { run, calls, state };
}
const env = () => ({ ...process.env, THE_VAULT_HOME: tmp('tvhome-') });

test('splitWords handles quotes, escapes and Windows paths', () => {
  assert.deepEqual(splitWords('node "/abs path/bin/the-vault.js"'), ['node', '/abs path/bin/the-vault.js']);
  assert.deepEqual(splitWords("a 'b c' d\\ e \"f\\\"g\""), ['a', 'b c', 'd e', 'f"g']);
  assert.deepEqual(splitWords('  x   y  '), ['x', 'y']);
  assert.deepEqual(splitWords('""'), ['']);
  assert.deepEqual(splitWords('C:\\Program Files\\x.exe'.replace(' ', '\\ ')), ['C:\\Program Files\\x.exe']);
  assert.deepEqual(splitWords('"C:\\bin\\the-vault.js" tick'), ['C:\\bin\\the-vault.js', 'tick']);
  assert.deepEqual(splitWords(''), []);
});

test('macOS: writes a valid plist with split args, PATH, schedule and logs; unloads then loads', () => {
  const root = makeVault();
  const home = tmp('home-');
  const f = fake();
  const e = env();
  const r = scheduleInstall(root, { bin: BIN, at: '04:30', platform: 'darwin', home, run: f.run, env: e });
  const plist = path.join(home, 'Library', 'LaunchAgents', `com.the-vault.${rootHash(root)}.plist`);
  assert.deepEqual(r.files, [plist]);
  const t = fs.readFileSync(plist, 'utf8');
  assert.match(t, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  const strings = [...t.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  const args = t.split('<key>ProgramArguments</key>')[1].split('</array>')[0].match(/<string>([^<]*)<\/string>/g).map((s) => s.replace(/<\/?string>/g, ''));
  assert.deepEqual(args, ['node', '/opt/my tools/bin/the-vault.js', 'tick', '--root', path.resolve(root)]);
  assert.match(t, /<key>Hour<\/key><integer>4<\/integer><key>Minute<\/key><integer>30<\/integer>/);
  assert.ok(strings.some((s) => s.includes(path.dirname(process.execPath)) && s.includes('/opt/homebrew/bin')));
  assert.ok(strings.includes(path.join(root, '.the-vault', 'logs', 'tick.log')));
  assert.equal((t.match(/<plist/g) || []).length, 1);
  assert.deepEqual(r.commands, [`launchctl unload ${plist}`, `launchctl load ${plist}`]);
  assert.deepEqual(f.calls.map((c) => c[1]), ['unload', 'load']);
  // recorded as the default vault
  assert.equal(fs.readFileSync(pointerFile(e), 'utf8').trim(), path.resolve(root));
  // idempotent: same file, one plist
  scheduleInstall(root, { bin: BIN, at: '04:30', platform: 'darwin', home, run: f.run, env: e });
  assert.equal(fs.readdirSync(path.dirname(plist)).length, 1);
  assert.deepEqual(scheduleStatus(root, { platform: 'darwin', home }), { installed: true, kind: 'launchd', file: plist, at: '04:30' });
  const u = scheduleUninstall(root, { platform: 'darwin', home, run: f.run });
  assert.deepEqual(u.files, [plist]);
  assert.equal(scheduleStatus(root, { platform: 'darwin', home }).installed, false);
});

test('XML special characters in paths are escaped', () => {
  const root = makeVault();
  const home = tmp('home-');
  scheduleInstall(root, { bin: 'node "/a&b <c>/bin.js"', platform: 'darwin', home, run: fake().run, env: env() });
  const t = fs.readFileSync(path.join(home, 'Library', 'LaunchAgents', `com.the-vault.${rootHash(root)}.plist`), 'utf8');
  assert.match(t, /a&amp;b &lt;c&gt;/);
});

test('dryRun writes nothing, runs nothing, records nothing', () => {
  const root = makeVault();
  const home = tmp('home-');
  const f = fake();
  const e = env();
  const r = scheduleInstall(root, { bin: BIN, platform: 'darwin', home, run: f.run, dryRun: true, env: e });
  assert.equal(r.files.length, 1);
  assert.ok(!fs.existsSync(r.files[0]));
  assert.equal(f.calls.length, 0);
  assert.ok(!fs.existsSync(pointerFile(e)));
  assert.match(r.notes.join(' '), /dry run/);
});

test('Linux: systemd service and persistent timer, enabled with --user', () => {
  const root = makeVault();
  const home = tmp('home-');
  const f = fake();
  const r = scheduleInstall(root, { bin: BIN, at: '02:15', platform: 'linux', home, run: f.run, env: env() });
  const dir = path.join(home, '.config', 'systemd', 'user');
  const unit = `the-vault-${rootHash(root)}`;
  assert.deepEqual(r.files, [path.join(dir, `${unit}.service`), path.join(dir, `${unit}.timer`)]);
  const svc = fs.readFileSync(r.files[0], 'utf8');
  const exec = svc.split('\n').find((line) => line.startsWith('ExecStart='));
  assert.deepEqual(splitWords(exec.slice(10)), ['node', '/opt/my tools/bin/the-vault.js', 'tick', '--root', path.resolve(root)]);
  assert.match(svc, /Type=oneshot/);
  const timer = fs.readFileSync(r.files[1], 'utf8');
  assert.match(timer, /OnCalendar=\*-\*-\* 02:15:00/);
  assert.match(timer, /Persistent=true/);
  assert.match(timer, /WantedBy=timers.target/);
  assert.ok(r.commands.includes(`systemctl --user enable --now ${unit}.timer`));
  assert.deepEqual(scheduleStatus(root, { platform: 'linux', home, run: f.run }), { installed: true, kind: 'systemd', file: r.files[1], at: '02:15' });
  const u = scheduleUninstall(root, { platform: 'linux', home, run: f.run });
  assert.equal(u.files.length, 2);
  assert.ok(u.commands.some((c) => c.includes('disable --now')));
  assert.equal(scheduleStatus(root, { platform: 'linux', home, run: f.run }).installed, false);
});

test('Linux without systemctl: crontab block is added once, replaced on reinstall, and removed', () => {
  const root = makeVault();
  const home = tmp('home-');
  const f = fake({ systemd: false, tab: '0 1 * * * echo mine\n' });
  const opts = { bin: BIN, at: '05:07', platform: 'linux', home, run: f.run, env: env() };
  scheduleInstall(root, opts);
  scheduleInstall(root, { ...opts, at: '06:08' });
  const tab = f.state.tab;
  const h = rootHash(root);
  assert.equal(tab.split('\n').filter((l) => l === `# the-vault:${h}`).length, 2); // one begin, one end
  assert.match(tab, /^0 1 \* \* \* echo mine\n/);
  assert.match(tab, /\n8 6 \* \* \* PATH=.* node '\/opt\/my tools\/bin\/the-vault.js' tick --root .* >> .*tick\.log'? 2>&1\n/);
  assert.ok(!/5 7 \* \* \*/.test(tab));
  assert.deepEqual(scheduleStatus(root, { platform: 'linux', home, run: f.run }), { installed: true, kind: 'cron', file: null, at: '06:08' });
  scheduleUninstall(root, { platform: 'linux', home, run: f.run });
  assert.equal(f.state.tab.trim(), '0 1 * * * echo mine');
});

test('Windows: prints the schtasks command, runs it only when not a dry run, says untested', () => {
  const root = makeVault();
  const f = fake();
  const d = scheduleInstall(root, { bin: 'node "C:\\tools\\the-vault.js"', at: '3:00', platform: 'win32', run: f.run, dryRun: true, env: env() });
  assert.equal(f.calls.length, 0);
  assert.match(d.commands[0], new RegExp(`^schtasks /Create /TN "the-vault-${rootHash(root)}" /SC DAILY /ST 03:00 /TR "node C:\\\\tools\\\\the-vault.js tick --root `));
  assert.match(d.commands[0], / \/F$/);
  assert.match(d.notes.join(' '), /untested/);
  scheduleInstall(root, { bin: 'the-vault', platform: 'win32', run: f.run, env: env() });
  assert.equal(f.calls[0][0], 'schtasks');
  assert.ok(f.calls[0].includes('/Create'));
});

test('a bad time is rejected', () => {
  assert.throws(() => scheduleInstall(makeVault(), { bin: 'x', at: '25:00', platform: 'darwin', home: tmp('h-'), run: fake().run, env: env() }), /HH:MM/);
});

function writeTick(root, at, ok = true) {
  fs.mkdirSync(path.join(root, '.the-vault'), { recursive: true });
  fs.writeFileSync(path.join(root, '.the-vault', 'state.json'), JSON.stringify({ tick: { at: new Date(at).toISOString(), ok, summary: 'did things' } }));
}

test('lastTick and overdue', () => {
  const root = makeVault();
  const now = Date.parse('2026-12-08T12:00:00Z');
  assert.equal(lastTick(root), null);
  assert.equal(overdue(root, DEFAULTS, now), true);
  writeTick(root, now - 3 * 3600e3);
  assert.deepEqual(lastTick(root), { at: new Date(now - 3 * 3600e3).toISOString(), ok: true, summary: 'did things' });
  assert.equal(overdue(root, DEFAULTS, now), false);
  writeTick(root, now - 26 * 3600e3);
  assert.equal(overdue(root, DEFAULTS, now), true);
  assert.equal(overdue(root, { schedule: { stale_hours: 48 } }, now), false);
  fs.writeFileSync(path.join(root, '.the-vault', 'state.json'), 'not json');
  assert.equal(lastTick(root), null);
});

test('kickCatchUp spawns detached once, then is throttled; nothing when fresh', () => {
  const root = makeVault();
  const now = Date.parse('2026-12-08T12:00:00Z');
  const calls = [];
  const spawn = (cmd, args, o) => {
    calls.push({ cmd, args, o });
    return { on() {}, unref() { calls.at(-1).unref = true; } };
  };
  assert.equal(kickCatchUp(root, BIN, { now, spawn, env: {} }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'node');
  assert.deepEqual(calls[0].args, ['/opt/my tools/bin/the-vault.js', 'tick', '--root', path.resolve(root), '--catch-up']);
  assert.equal(calls[0].o.detached, true);
  assert.equal(calls[0].unref, true);
  assert.ok(fs.existsSync(path.join(root, '.the-vault', 'logs', 'catchup.log')));
  assert.equal(kickCatchUp(root, BIN, { now: now + 3600e3, spawn }), false);
  assert.equal(calls.length, 1);
  assert.equal(kickCatchUp(root, BIN, { now: now + 7 * 3600e3, spawn }), true);
  assert.equal(kickCatchUp(root, BIN, { now: now + 7 * 3600e3, spawn }), false);
  assert.equal(kickCatchUp(root, BIN, { now: now + 8 * 3600e3, spawn, force: true }), true);
  assert.equal(calls.length, 3);

  const fresh = makeVault();
  writeTick(fresh, now - 3600e3);
  assert.equal(kickCatchUp(fresh, BIN, { now, spawn }), false);
});

test('kickCatchUp never throws', () => {
  const root = makeVault();
  assert.equal(kickCatchUp(root, BIN, { spawn: () => { throw new Error('boom'); } }), false);
  assert.equal(kickCatchUp(root, '', { spawn: () => ({}) }), false);
  assert.equal(kickCatchUp('/nonexistent/\0bad', BIN, {}), false);
});
