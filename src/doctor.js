import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from './yaml.js';
import { pointerFile } from './config.js';
import { projectsDir } from './recent.js';
import { scheduleStatus, lastTick, overdue } from './schedule.js';
import { gitSyncSignal } from './gitsync.js';
import { LOCK_FILE } from './lock.js';
import { catalog, captureReady, privateFiles } from './hosts/index.js';
import { sessionsDir } from './hosts/codex.js';
import { inspectCodexHooks, CODEX_HOOKS } from './install-codex.js';
import { hasSecret } from './privacy.js';
import { noteFiles, notesDir, unmatchedExcludes } from './notes.js';
import { asList } from './frontmatter.js';

const STALE_LOCK_MS = 6 * 3600 * 1000;

function onPath(prog, env) {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const e of exts) {
      try {
        fs.accessSync(path.join(dir, prog + e), fs.constants.X_OK);
        return true;
      } catch {
        /* next */
      }
    }
  }
  return false;
}

function version(program, env) {
  const executable = process.platform === 'win32' ? program + '.exe' : program;
  const r = spawnSync(executable, ['--version'], { env, encoding: 'utf8', windowsHide: true, timeout: 2500, maxBuffer: 65536 });
  return String(r.stdout || '').match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0] || 'version unavailable';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Does any command under `hooks.<event>` mention `needle`? */
function hookWired(settings, event, needle) {
  const entries = settings?.hooks?.[event];
  if (!Array.isArray(entries)) return false;
  return entries.some((e) => (e.hooks || []).some((h) => String(h.command || '').includes(needle)));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * Check this machine's wiring of the automatic loop. Read-only. Every finding is ok, warn or fail.
 * @param {string} root
 * @param {any} config
 * @param {{env?: NodeJS.ProcessEnv, home?: string, now?: number, platform?: string, run?: Function}} [opts]
 * @returns {{level: 'ok'|'warn'|'fail', name: string, message: string}[]}
 */
export function doctor(root, config, { env = process.env, home = os.homedir(), now = Date.now(), platform, run, project = root } = {}) {
  const out = [];
  const add = (level, name, message) => out.push({ level, name, message });

  // vault.yaml
  const yamlFile = path.join(root, 'vault.yaml');
  try {
    const y = parseYaml(fs.readFileSync(yamlFile, 'utf8')) || {};
    if (Array.isArray(y.types) && y.types.length) add('ok', 'vault.yaml', `${y.types.length} page types`);
    else add('fail', 'vault.yaml', 'has no `types:` list; every page needs a type from it');
  } catch (e) {
    add('fail', 'vault.yaml', fs.existsSync(yamlFile) ? `does not parse: ${e.message}` : 'is missing; run `the-vault init`');
  }

  // the person's own notes around the vault
  const notes = notesDir(root, config);
  if (notes) {
    if (!fs.existsSync(notes)) add('fail', 'notes', `${notes} (vault.yaml notes.path) does not exist`);
    else {
      const exclude = asList(config.notes.exclude);
      add('ok', 'notes', `${noteFiles(root, config).length} of your notes are searchable, read-only${exclude.length ? `; kept out: ${exclude.join(', ')}` : ''}`);
      const typo = unmatchedExcludes(notes, exclude);
      if (typo.length) add('warn', 'notes', `notes.exclude names nothing that exists: ${typo.join(', ')}. If that was a private folder, fix the name`);
    }
  }

  // claude program
  if (onPath('claude', env)) add('ok', 'claude', 'found on PATH (' + version('claude', env) + ')');
  else add('warn', 'claude', 'is not on PATH: learning and integrating need it; everything else works');

  if (onPath('codex', env)) add('ok', 'codex', 'found on PATH (' + version('codex', env) + ')');
  else add(captureReady(config) ? 'warn' : 'ok', 'codex', 'is not on PATH');
  const backend = env.VAULT_LLM_CMD ? 'VAULT_LLM_CMD' : env.VAULT_LEARN_CMD ? 'VAULT_LEARN_CMD' : 'claude -p';
  add('ok', 'extraction backend', backend + ' (shared by both hosts)');

  // hooks
  const settings = [path.join(root, '.claude', 'settings.json'), path.join(home, '.claude', 'settings.json')].map(readJson);
  const wired = (event, needle) => settings.some((s) => hookWired(s, event, needle));
  const hooks = [
    ['SessionStart', 'hook session-start', 'router'],
    ['UserPromptSubmit', 'hook user-prompt-submit', 'recall and rules'],
    ['PreToolUse', 'hook pre-tool-use', 'file triggers'],
    ['Stop', 'hook stop', 'the per-turn served line'],
    ['PreCompact', 'hook pre-compact', 'the facts ledger for compaction summaries'],
  ];
  for (const [event, needle, what] of hooks) {
    if (wired(event, needle)) add('ok', `hook ${event}`, `wired (${what})`);
    else add('warn', `hook ${event}`, `not found in .claude/settings.json or ~/.claude/settings.json (${what}); run \`the-vault install\``);
  }

  const twice = hooks.filter(([event, needle]) => hookWired(settings[0], event, needle) && hookWired(settings[1], event, needle) && path.resolve(root) !== path.resolve(home));
  if (twice.length) add('warn', 'hooks twice', `${twice.map((x) => x[0]).join(', ')} wired in both the vault and ~/.claude/settings.json, so they run twice in the vault; run \`the-vault install --global\` to keep only the global copy`);

  const codexHooks = inspectCodexHooks(project, env, home);
  const configured = Object.keys(CODEX_HOOKS).filter((e) => codexHooks.events[e]);
  add(!configured.length && !captureReady(config) || configured.length === 5 ? 'ok' : 'warn', 'Codex hooks',
    (configured.join(', ') || 'none detected') + ' (configuration only; review trust and execution in /hooks)');
  if (codexHooks.malformed) add('warn', 'Codex hook JSON', codexHooks.malformed + ' invalid configuration file(s)');
  if (codexHooks.duplicate.length || codexHooks.inline || codexHooks.plugins) {
    add('warn', 'Codex duplicate wiring', (codexHooks.duplicate.join(', ') || 'possible overlapping sources') +
      '; inline entries=' + codexHooks.inline + ', matching cached plugins=' + codexHooks.plugins);
  }

  // schedule
  const st = scheduleStatus(root, { home, platform, run, env });
  if (st.installed) {
    add('ok', 'schedule', `${st.kind}${st.at ? ` at ${st.at}` : ''}`);
    // A plugin update moves its version-keyed folder; the job then points at a script that is gone.
    try {
      const body = st.file ? fs.readFileSync(st.file, 'utf8') : '';
      for (const m of body.matchAll(/(\/[^\s"'<>]*the-vault\.js)/g)) {
        if (!fs.existsSync(m[1])) add('fail', 'schedule', `the job runs ${m[1]}, which no longer exists (plugin updated?); run \`the-vault schedule --install\` again`);
      }
    } catch {
      /* unreadable job file: status already said installed */
    }
  }
  else add('warn', 'schedule', 'not installed: only the SessionStart catch-up keeps the loop running; run `the-vault schedule --install`');

  // last tick
  const tick = lastTick(root);
  if (!tick) add('warn', 'last tick', 'none yet; run `the-vault tick`');
  else if (tick.ok === false) add('fail', 'last tick', `failed at ${tick.at}: ${tick.summary}`);
  else if (overdue(root, config, now)) add('warn', 'last tick', `overdue, last ran ${tick.at}: ${tick.summary}`);
  else add('ok', 'last tick', `${tick.at}: ${tick.summary}`);

  // cadence lock
  const lockFile = path.join(root, '.the-vault', LOCK_FILE);
  if (fs.existsSync(lockFile)) {
    let text = '';
    let age = 0;
    try {
      text = fs.readFileSync(lockFile, 'utf8').trim();
      age = now - fs.statSync(lockFile).mtimeMs;
    } catch {
      /* raced */
    }
    const pid = Number((/pid=(\d+)/.exec(text) || [])[1]);
    if (age > STALE_LOCK_MS || !alive(pid)) add('warn', 'cadence lock', `stale (${text || 'unreadable'}); the next run takes it over`);
    else add('warn', 'cadence lock', `held by a running tick (${text})`);
  } else add('ok', 'cadence lock', 'free');

  // git
  const sig = gitSyncSignal(root);
  if (sig.uncommitted > 0) add('warn', 'git', `${sig.uncommitted} uncommitted knowledge file(s)`);
  else if (config?.git?.push && sig.unpushed > 0) add('warn', 'git', `${sig.unpushed} commit(s) not pushed`);
  else add('ok', 'git', 'knowledge files are committed');

  const progress = Object.values(readJson(path.join(root, '.the-vault', 'session-knowledge.json'))?.sessions || {});
  add('ok', 'extraction progress', progress.filter((s) => s.status === 'done').length + ' completed, ' +
    progress.filter((s) => s.status === 'extracting').length + ' checkpointed');
  const codexDir = sessionsDir({ ...env, CODEX_HOME: env.CODEX_HOME || path.join(home, '.codex') });
  add(fs.existsSync(codexDir) || !captureReady(config) ? 'ok' : 'warn', 'Codex transcripts', fs.existsSync(codexDir) ? 'sessions root exists' : 'sessions root missing');
  const capture = captureReady(config);
  if (config.codex?.capture && !capture) {
    add('fail', 'codex.repos', 'Codex hooks and capture are disabled. Provide a nonempty list of absolute project paths or ~/ paths.');
  }
  const repos = Array.isArray(config?.codex?.repos) ? config.codex.repos.filter((r) => typeof r === 'string' && !hasSecret(r)) : [];
  add(config?.codex?.capture && !capture ? 'warn' : 'ok', 'Codex capture',
    (capture && !config.session_knowledge.exclude ? 'enabled' : 'disabled') + '; repository allowlist: ' + (repos.join(', ') || '(empty)') +
    '; headless: ' + (config?.codex?.include_headless === true ? 'opted in' : 'excluded') +
    '; activation: ' + (fs.existsSync(path.join(root, '.the-vault', 'codex-activated')) ? 'recorded' : 'pending'));
  for (const key of ['skip', 'private', 'repos']) {
    const list = config.session_knowledge[key] ?? [];
    if (!Array.isArray(list) || list.some((s) => typeof s !== 'string' || !s.trim())) {
      add('fail', 'session_knowledge.' + key, 'Expected a list of nonempty strings. Transcript processing is disabled.');
    }
  }
  add('ok', 'transcript privacy', 'off=' + (env.VAULT_OFF === '1') + ', recall=' + (env.VAULT_RECALL === 'off' ? 'off' : env.VAULT_RECALL_SCOPE === 'repo' ? 'repo' : 'all') +
    ', served=' + (env.VAULT_SERVED === 'off' ? 'off' : 'on') + ', since=' + (config.session_knowledge.since || '(default floor)') +
    ', skip entries=' + (config.session_knowledge.skip?.length ?? 0) + ', repository restrictions=' + (config.session_knowledge.repos?.length ?? 0));
  let unsupported = 0;
  const origins = new Set();
  catalog(root, config, { env: { ...env, VAULT_CODEX_SESSIONS_DIR: codexDir }, host: 'codex', purpose: 'diagnostic',
    diagnostic: (code, origin) => {
      if (code === 'unsupported_codex_schema') unsupported++;
      if (code === 'unknown_origin' && origins.size < 5) {
        origins.add(typeof origin === 'string' && /^[\w .()-]{1,64}$/.test(origin) && !hasSecret(origin) ? origin : '(redacted)');
      }
    } });
  add(unsupported ? 'warn' : 'ok', 'Codex rollout schema', unsupported + ' unsupported metadata record(s)');
  if (origins.size) add('warn', 'Codex origins', 'Skipped unrecognized sources or app clients: ' + [...origins].join(', '));

  // transcripts, private sessions
  const projects = projectsDir(env);
  if (fs.existsSync(projects)) add('ok', 'transcripts', projects);
  else add('warn', 'transcripts', `${projects} does not exist: session knowledge and recall have nothing to read`);
  for (const priv of privateFiles(env)) {
    try {
      fs.readFileSync(priv, 'utf8');
      add('ok', 'private sessions', priv);
    } catch (e) {
      if (e.code === 'ENOENT') add('ok', 'private sessions', 'optional list absent (' + priv + ')');
      else add('warn', 'private sessions', `${priv} is not readable: ${e.code || e.message}`);
    }
  }

  // folders
  for (const key of ['inbox', 'lessons']) {
    const dir = config?.dirs?.[key] || key;
    if (fs.existsSync(path.join(root, dir))) add('ok', `${key}/`, 'exists');
    else add('warn', `${key}/`, `missing; run \`the-vault init\` or mkdir ${dir}`);
  }

  // default vault pointer
  const ptr = pointerFile({ ...env, ...(env.THE_VAULT_HOME ? {} : { THE_VAULT_HOME: path.join(home, '.config', 'the-vault') }) });
  try {
    const rec = fs.readFileSync(ptr, 'utf8').trim();
    if (path.resolve(rec) === path.resolve(root)) add('ok', 'default vault', 'points here');
    else add('warn', 'default vault', `points at ${rec}, not here; sessions outside a vault will use that one`);
  } catch {
    add('ok', 'default vault', 'none recorded');
  }
  return out;
}

/** One line per finding, then a summary line. @param {{level: string, name: string, message: string}[]} findings */
export function formatDoctor(findings) {
  const lines = findings.map((f) => `${f.level === 'ok' ? 'ok ' : f.level} ${f.name}: ${f.message}`);
  const bad = findings.filter((f) => f.level !== 'ok');
  const fails = findings.filter((f) => f.level === 'fail').length;
  lines.push(bad.length ? `${bad.length} problem${bad.length === 1 ? '' : 's'}${fails ? ` (${fails} failing)` : ''}` : '0 problems');
  return lines.join('\n');
}
