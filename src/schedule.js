import fs from 'node:fs';
import { acquireLock } from './lock.js';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { recordRoot, loadConfig } from './config.js';

const COMMON_BIN = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * Split a command line the way a shell would: spaces separate words, single and double quotes group, a backslash
 * escapes a space, quote or backslash outside quotes (and a quote or backslash inside double quotes). Any other
 * backslash is literal, so a Windows path survives. `bin` is often `node "/abs path/bin/the-vault.js"`.
 * @param {string} s @returns {string[]}
 */
export function splitWords(s) {
  const out = [];
  let cur = '';
  let has = false;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
    } else if (q === '"') {
      if (c === '"') q = null;
      else if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      has = true;
    } else if (c === '\\' && (s[i + 1] === ' ' || s[i + 1] === '"' || s[i + 1] === "'" || s[i + 1] === '\\')) {
      cur += s[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (cur || has) out.push(cur);
  return out;
}

const shq = (a) => (/^[A-Za-z0-9_\/.:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
const dq = (a) => (/^[A-Za-z0-9_\/.:=@%+\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
const xml = (a) => String(a).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** @param {string} root */
export function rootHash(root) {
  return crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 8);
}

function parseAt(at) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(at));
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`schedule time must be HH:MM, got "${at}"`);
  return { h: +m[1], m: +m[2] };
}

const pad = (n) => String(n).padStart(2, '0');

function defaultRun(file, args, opts = {}) {
  return spawnSync(file, args, { encoding: 'utf8', ...opts });
}

function ctx(root, opts) {
  const home = opts.home || os.homedir();
  const hash = rootHash(root);
  const ok = (r) => !!r && r.status === 0 && !r.error;
  return {
    home,
    hash,
    platform: opts.platform || process.platform,
    run: opts.run || defaultRun,
    ok,
    env: opts.env || process.env,
    logDir: path.join(root, '.the-vault', 'logs'),
    plist: path.join(home, 'Library', 'LaunchAgents', `com.the-vault.${hash}.plist`),
    unitDir: path.join(home, '.config', 'systemd', 'user'),
    unit: `the-vault-${hash}`,
    task: `the-vault-${hash}`,
  };
}

function tickArgs(bin, root) {
  const words = splitWords(bin);
  if (!words.length) throw new Error('bin is empty');
  return [...words, 'tick', '--root', path.resolve(root)];
}

function pathValue(home) {
  const dirs = [path.dirname(process.execPath), ...COMMON_BIN, path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local')];
  return [...new Set(dirs)].join(':');
}

export function plistContent(root, args, at, { home, logFile }) {
  const { h, m } = parseAt(at);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.the-vault.${rootHash(root)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(pathValue(home))}</string>
  </dict>
  <key>WorkingDirectory</key><string>${xml(path.resolve(root))}</string>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>${m}</integer></dict>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
  <key>RunAtLoad</key><false/>
</dict>
</plist>
`;
}

function systemdFiles(root, args, at, c) {
  const { h, m } = parseAt(at);
  const service = `[Unit]
Description=the-vault tick for ${path.resolve(root)}

[Service]
Type=oneshot
WorkingDirectory=${path.resolve(root)}
Environment="PATH=${pathValue(c.home)}:/usr/bin:/bin"
ExecStart=${args.map((a) => (/^[A-Za-z0-9_\/.:=@%+-]+$/.test(a) ? a : `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)).join(' ')}
StandardOutput=append:${path.join(c.logDir, 'tick.log')}
StandardError=append:${path.join(c.logDir, 'tick.log')}
`;
  // Persistent=true: a run missed while the machine slept or was off fires on the next wake.
  const timer = `[Unit]
Description=the-vault daily tick for ${path.resolve(root)}

[Timer]
OnCalendar=*-*-* ${pad(h)}:${pad(m)}:00
Persistent=true

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

function cronBlock(root, args, at, c) {
  const { h, m } = parseAt(at);
  const pct = (t) => t.replace(/%/g, '\\%'); // cron turns an unescaped % into a newline
  const cmd = pct(args.map(shq).join(' '));
  const log = pct(shq(path.join(c.logDir, 'tick.log')));
  return [`# the-vault:${c.hash}`, `${m} ${h} * * * PATH=${pct(shq(pathValue(c.home) + ':/usr/bin:/bin'))} ${cmd} >> ${log} 2>&1`, `# the-vault:${c.hash}`].join('\n');
}

function stripBlock(text, hash) {
  const mark = `# the-vault:${hash}`;
  const lines = text.split('\n');
  const out = [];
  let inside = false;
  for (const l of lines) {
    if (l.trim() === mark) {
      inside = !inside;
      continue;
    }
    if (!inside) out.push(l);
  }
  return out.join('\n').replace(/\n+$/, '');
}

function readCrontab(c) {
  const r = c.run('crontab', ['-l']);
  return c.ok(r) ? String(r.stdout || '') : '';
}

function writeCrontab(c, text, commands, dryRun) {
  commands.push('crontab -');
  if (dryRun) return true;
  return c.ok(c.run('crontab', ['-'], { input: text.replace(/\n*$/, '\n') }));
}

function hasSystemd(c) {
  return c.ok(c.run('systemctl', ['--user', '--version']));
}

function windowsCommand(args, at, c) {
  parseAt(at);
  const tr = args.map(dq).join(' ');
  return `schtasks /Create /TN "${c.task}" /SC DAILY /ST ${at.padStart(5, '0')} /TR "${tr.replace(/"/g, '\\"')}" /F`;
}

/**
 * Install the daily job: `<bin> tick --root <root>` at `at`. Idempotent: installing again replaces.
 * @param {string} root
 * @param {{bin: string, at?: string, platform?: string, home?: string, dryRun?: boolean, run?: Function, env?: NodeJS.ProcessEnv}} opts
 * @returns {{platform: string, files: string[], commands: string[], notes: string[]}}
 */
export function scheduleInstall(root, opts) {
  const { bin, at = '03:00', dryRun = false } = opts;
  const c = ctx(root, opts);
  const args = tickArgs(bin, root);
  const res = { platform: c.platform, files: [], commands: [], notes: [] };
  const write = (file, text) => {
    res.files.push(file);
    if (dryRun) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const exec = (file, a, o) => {
    res.commands.push([file, ...a].join(' '));
    return dryRun ? { status: 0 } : c.run(file, a, o);
  };
  if (!dryRun) fs.mkdirSync(c.logDir, { recursive: true });

  if (c.platform === 'darwin') {
    write(c.plist, plistContent(root, args, at, { home: c.home, logFile: path.join(c.logDir, 'tick.log') }));
    exec('launchctl', ['unload', c.plist]); // a previous copy; failing because none was loaded is fine
    const r = exec('launchctl', ['load', c.plist]);
    if (!c.ok(r)) res.notes.push(`launchctl load failed: ${String(r?.stderr || r?.error?.message || '').trim() || 'unknown error'}`);
  } else if (c.platform === 'win32') {
    const cmd = windowsCommand(args, at, c);
    res.commands.push(cmd);
    res.notes.push('Windows support is untested.');
    if (!dryRun) {
      const r = c.run('schtasks', ['/Create', '/TN', c.task, '/SC', 'DAILY', '/ST', at.padStart(5, '0'), '/TR', args.map(dq).join(' '), '/F']);
      if (!c.ok(r)) res.notes.push(`schtasks failed: ${String(r?.stderr || r?.error?.message || '').trim()}`);
    }
  } else if (hasSystemd(c)) {
    const { service, timer } = systemdFiles(root, args, at, c);
    write(path.join(c.unitDir, `${c.unit}.service`), service);
    write(path.join(c.unitDir, `${c.unit}.timer`), timer);
    exec('systemctl', ['--user', 'daemon-reload']);
    const r = exec('systemctl', ['--user', 'enable', '--now', `${c.unit}.timer`]);
    if (!c.ok(r)) {
      // `systemctl --user --version` works where there is no user bus (containers, WSL, ssh): fall back to cron.
      res.notes.push(`systemctl enable failed (${String(r?.stderr || r?.error?.message || '').trim() || 'no user bus'}): used a crontab line instead.`);
      for (const f of [path.join(c.unitDir, `${c.unit}.service`), path.join(c.unitDir, `${c.unit}.timer`)]) {
        if (!dryRun) fs.rmSync(f, { force: true });
        res.files = res.files.filter((x) => x !== f);
      }
      const text = stripBlock(readCrontab(c), c.hash);
      const next = (text ? text + '\n' : '') + cronBlock(root, args, at, c);
      if (!writeCrontab(c, next, res.commands, dryRun)) res.notes.push('crontab write failed');
    }
  } else {
    const text = stripBlock(readCrontab(c), c.hash);
    const next = (text ? text + '\n' : '') + cronBlock(root, args, at, c);
    if (!writeCrontab(c, next, res.commands, dryRun)) res.notes.push('crontab write failed');
    res.notes.push('systemctl is not available: used a crontab line instead (no catch-up on wake; the SessionStart catch-up covers it).');
  }
  if (dryRun) res.notes.push('dry run: nothing was written or run.');
  else recordRoot(root, opts.env || process.env);
  return res;
}

/** Reverse scheduleInstall. @param {string} root @param {object} [opts] */
export function scheduleUninstall(root, opts = {}) {
  const { dryRun = false } = opts;
  const c = ctx(root, opts);
  const res = { platform: c.platform, files: [], commands: [], notes: [] };
  const rm = (file) => {
    if (!fs.existsSync(file)) return;
    res.files.push(file);
    if (!dryRun) fs.unlinkSync(file);
  };
  const exec = (file, a, o) => {
    res.commands.push([file, ...a].join(' '));
    return dryRun ? { status: 0 } : c.run(file, a, o);
  };
  if (c.platform === 'darwin') {
    if (fs.existsSync(c.plist)) exec('launchctl', ['unload', c.plist]);
    rm(c.plist);
  } else if (c.platform === 'win32') {
    exec('schtasks', ['/Delete', '/TN', c.task, '/F']);
    res.notes.push('Windows support is untested.');
  } else {
    const timer = path.join(c.unitDir, `${c.unit}.timer`);
    if (fs.existsSync(timer) && hasSystemd(c)) exec('systemctl', ['--user', 'disable', '--now', `${c.unit}.timer`]);
    rm(timer);
    rm(path.join(c.unitDir, `${c.unit}.service`));
    const tab = readCrontab(c);
    if (tab.includes(`# the-vault:${c.hash}`)) writeCrontab(c, stripBlock(tab, c.hash), res.commands, dryRun);
  }
  return res;
}

/**
 * Is the job installed on this machine, and when does it fire?
 * @param {string} root @param {object} [opts]
 * @returns {{installed: boolean, kind: string | null, file: string | null, at: string | null}}
 */
export function scheduleStatus(root, opts = {}) {
  const c = ctx(root, opts);
  const none = { installed: false, kind: null, file: null, at: null };
  try {
    if (c.platform === 'darwin') {
      if (!fs.existsSync(c.plist)) return none;
      const t = fs.readFileSync(c.plist, 'utf8');
      const h = /<key>Hour<\/key><integer>(\d+)/.exec(t);
      const m = /<key>Minute<\/key><integer>(\d+)/.exec(t);
      return { installed: true, kind: 'launchd', file: c.plist, at: h && m ? `${pad(+h[1])}:${pad(+m[1])}` : null };
    }
    if (c.platform === 'win32') {
      const r = c.run('schtasks', ['/Query', '/TN', c.task]);
      return c.ok(r) ? { installed: true, kind: 'schtasks', file: null, at: null } : none;
    }
    const timer = path.join(c.unitDir, `${c.unit}.timer`);
    if (fs.existsSync(timer)) {
      const m = /OnCalendar=\S+ (\d\d:\d\d)/.exec(fs.readFileSync(timer, 'utf8'));
      return { installed: true, kind: 'systemd', file: timer, at: m ? m[1] : null };
    }
    const tab = readCrontab(c);
    const m = new RegExp(`# the-vault:${c.hash}\\n(\\d+) (\\d+) `).exec(tab);
    if (m) return { installed: true, kind: 'cron', file: null, at: `${pad(+m[2])}:${pad(+m[1])}` };
  } catch {
    /* report not installed */
  }
  return none;
}

function stateFile(root) {
  return path.join(root, '.the-vault', 'state.json');
}

/** The last tick, as the tick wrote it, or null when there is none. @param {string} root @returns {{at: string, ok: boolean, summary: string} | null} */
export function lastTick(root) {
  try {
    const t = JSON.parse(fs.readFileSync(stateFile(root), 'utf8')).tick;
    if (!t || typeof t !== 'object') return null;
    return { at: String(t.at), ok: t.ok !== false, summary: String(t.summary ?? '') };
  } catch {
    return null;
  }
}

/** True when no tick has run yet, or the last one is older than `schedule.stale_hours`. @param {string} root @param {any} config @param {number} [now] */
export function overdue(root, config, now = Date.now()) {
  const t = lastTick(root);
  if (!t) return true;
  const at = Date.parse(t.at);
  if (Number.isNaN(at)) return true;
  const hours = config?.schedule?.stale_hours ?? 25;
  return now - at > hours * 3600 * 1000;
}

/**
 * SessionStart self-heal. If the tick is overdue and no catch-up was started in the last `schedule.catch_up_hours`,
 * start `<bin> tick --root <root> --catch-up` detached and return true. Never throws; a missing `claude` binary does
 * not matter here (the tick reports that itself). `force` skips both the overdue test and the throttle.
 * @param {string} root @param {string} bin
 * @param {{env?: NodeJS.ProcessEnv, now?: number | (() => number), force?: boolean, spawn?: Function, config?: any}} [opts]
 * @returns {boolean}
 */
export function kickCatchUp(root, bin, { env = process.env, now, force = false, spawn = nodeSpawn, config } = {}) {
  let release;
  try {
    release = acquireLock(root, 'catch-up dispatch', { file: path.join(root, '.the-vault', 'catchup-dispatch.lock') });
    const t = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
    const cfg = config || loadSchedule(root);
    const marker = path.join(root, '.the-vault', '.catchup-kick');
    if (!force) {
      if (!overdue(root, cfg, t)) return false;
      let last = 0;
      try {
        last = Number(fs.readFileSync(marker, 'utf8').trim()) || 0;
      } catch {
        /* never kicked */
      }
      if (t - last < (cfg?.schedule?.catch_up_hours ?? 6) * 3600 * 1000) return false;
    }
    const dir = path.join(root, '.the-vault');
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(marker, String(t) + '\n');
    const words = [...splitWords(bin), 'tick', '--root', path.resolve(root), '--catch-up'];
    const fd = fs.openSync(path.join(logs, 'catchup.log'), 'a');
    try {
      const child = spawn(words[0], words.slice(1), { detached: true, stdio: ['ignore', fd, fd], env, cwd: root, windowsHide: true });
      if (child && typeof child.on === 'function') child.on('error', () => {});
      if (child && typeof child.unref === 'function') child.unref();
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  } finally {
    if (release) release();
  }
}

function loadSchedule(root) {
  try {
    return loadConfig(root);
  } catch {
    return { schedule: { stale_hours: 25, catch_up_hours: 6 } };
  }
}
