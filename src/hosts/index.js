import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateDir } from '../config.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import { hasSecret } from '../privacy.js';

export const hosts = { claude, codex };

export function realFile(file, dir) {
  try {
    const real = fs.realpathSync(file);
    const relative = path.relative(fs.realpathSync(dir), real);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const stat = fs.statSync(real);
    return stat.isFile() ? { file: real, mtime: stat.mtimeMs, size: stat.size, identity: String(stat.dev) + ':' + String(stat.ino) } : null;
  } catch {
    return null;
  }
}

export function within(cwd, prefix) {
  if (typeof cwd !== 'string' || typeof prefix !== 'string' || !prefix.trim()) return false;
  const expand = (s) => s.replace(/^~(?=[\\/]|$)/, os.homedir());
  const relative = (a, b) => path.relative(a, b);
  const contained = (r) => r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
  const a = path.resolve(expand(prefix));
  const b = path.resolve(cwd);
  if (!contained(relative(a, b))) return false;
  try {
    return contained(relative(fs.realpathSync(a), fs.realpathSync(b)));
  } catch {
    return true;
  }
}

export function privateId(ids, host, id) {
  return ids.has(id) || ids.has(host + ':' + id) || ids.has(host + '://' + id) || (host === 'codex' && ids.has(codex.keyFor(id)));
}

export function privateFiles(env = process.env) {
  if (env.VAULT_PRIVATE_SESSIONS) return [env.VAULT_PRIVATE_SESSIONS];
  const home = env.THE_VAULT_HOME || path.join(os.homedir(), '.config', 'the-vault');
  return [path.join(home, 'private-sessions.txt'), claude.privateFile(env)];
}

export function privateIds(env, config) {
  try {
    const ids = new Set();
    for (const file of privateFiles(env)) {
      for (const id of claude.readPrivate(file)) ids.add(id);
    }
    // Older documentation allowed IDs in skip. Never silently re-enable a previously excluded session.
    for (const list of [config?.session_knowledge?.private ?? [], config?.session_knowledge?.skip ?? []]) {
      if (!validList(list)) return null;
      for (const id of list) ids.add(id);
    }
    return ids;
  } catch {
    return null;
  }
}

function validList(value) {
  return Array.isArray(value) && value.every((s) => typeof s === 'string' && s.trim());
}

export function repoAllowed(host, cwd, config) {
  const sk = config?.session_knowledge || {};
  const allowed = sk.repos ?? [];
  const skipped = sk.skip ?? [];
  const codexRepos = config?.codex?.repos ?? [];
  if (![allowed, skipped].every(validList) || (host === 'codex' && !validList(codexRepos))) return false;
  if (skipped.some((r) => within(cwd, r))) return false;
  if (allowed.length && !allowed.some((r) => within(cwd, r))) return false;
  return host !== 'codex' || !codexRepos.length || codexRepos.some((r) => within(cwd, r));
}

export function captureReady(config) {
  const repos = config?.codex?.repos;
  // A relative allowlist would change scope with the working directory of each global hook.
  // On Windows a leading slash alone still depends on the caller's current drive.
  return config?.codex?.capture === true && validList(repos) && repos.length > 0 &&
    repos.every((r) => /^~[\\/]/.test(r) ||
      (path.isAbsolute(r) && (process.platform !== 'win32' || path.parse(r).root.length > 1)));
}

/** Fail closed if local activation state cannot be persisted or parsed. */
export function activation(root, config, now = Date.now()) {
  if (!root || !captureReady(config)) return null;
  const file = path.join(root, '.the-vault', 'codex-activated');
  try {
    if (!fs.existsSync(file)) {
      stateDir(root);
      fs.writeFileSync(file, new Date(now).toISOString() + '\n', { flag: 'wx' });
    }
  } catch (e) {
    if (e.code !== 'EEXIST') return null;
  }
  try {
    const when = Date.parse(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(when) ? when : null;
  } catch {
    return null;
  }
}

function allows(origin, config) {
  return !origin.teammate && !origin.forked && (origin.interactive ||
    (origin.host === 'codex' && origin.headless && config?.codex?.include_headless === true));
}

function sinceAllowed(source, config, floor) {
  const since = config?.session_knowledge?.since || floor;
  if (!since) return true;
  const from = Date.parse(String(since));
  const at = source.host === 'codex' ? Date.parse(source.ts) : source.mtime;
  return Number.isFinite(from) && at >= from;
}

export function hookAllowed(input, root, config, env) {
  // Claude guidance does not need transcript access. Recall and Stop check privacy separately.
  if (input.host === 'claude') return true;
  const ids = privateIds(env, config);
  if (!ids || hasSecret(input.nativeSessionId) || privateId(ids, input.host, input.nativeSessionId)) return false;
  if (!repoAllowed('codex', input.cwd, config) || input.source === 'fork' || input.agent_id || input.agent_type) return false;
  if (input.toolCwd !== input.cwd && !repoAllowed('codex', input.toolCwd, config)) return false;
  if (config.session_knowledge.exclude || (config.codex?.capture && !captureReady(config))) return false;
  if (!input.transcript_path) return true;
  const approved = realFile(input.transcript_path, codex.sessionsDir(env));
  if (!approved) return within(input.transcript_path, codex.sessionsDir(env)) && !fs.existsSync(input.transcript_path); // Ephemeral or newer than recorder flush.
  const meta = codex.metadata(approved.file);
  if (!meta) return approved.size === 0;
  if (meta.sessionId !== input.nativeSessionId || !allows(meta, config) || !repoAllowed('codex', meta.cwd, config)) return false;
  if (!sinceAllowed(meta, config)) return false;
  // Hook opt-in is separate from capture. Once capture was activated, historical sessions stay excluded.
  const cutoff = captureReady(config) ? activation(root, config) : null;
  return !captureReady(config) || (cutoff !== null && Date.parse(meta.ts) >= cutoff);
}

/** Discover eligible source descriptors using bounded metadata reads before any conversation reads. */
export function catalog(root, config, opts = {}) {
  const { env = process.env, now = Date.now(), minMtime = 0, floor, only, purpose, diagnostic = () => {} } = opts;
  const manual = purpose === 'learn' && !!only;
  const excluded = config?.session_knowledge?.exclude && purpose !== 'diagnostic';
  if (env.VAULT_OFF === '1' || env.VAULT_MODEL_WORKER === '1' || (purpose === 'recall' && env.VAULT_RECALL === 'off') || (excluded && !manual)) return [];
  const ids = privateIds(env, config);
  if (!ids) return [];
  const cutoff = purpose === 'diagnostic' || excluded ? null : activation(root, config, now);
  const dirs = { claude: opts.dir || claude.projectsDir(env), codex: codex.sessionsDir(env) };
  const candidates = [];
  if (opts.file) {
    for (const host of ['claude', 'codex']) {
      if (opts.host && host !== opts.host) continue;
      if (host === 'codex' && !/^rollout-.*\.jsonl$/.test(path.basename(opts.file))) continue;
      if (host === 'claude' && /^rollout-.*\.jsonl$/.test(path.basename(opts.file))) continue;
      const real = realFile(opts.file, dirs[host]);
      if (real) candidates.push({ ...real, host, native: path.basename(opts.file, '.jsonl') });
    }
  } else {
    const transcripts = opts.host === 'codex' ? [] : claude.listTranscripts(dirs.claude, opts.skipCompleted);
    for (const [id, file, mtime] of transcripts) {
      if (/^rollout-/.test(id) || mtime < minMtime || (only && !id.startsWith(only) && !('claude:' + id).startsWith(only))) continue;
      const real = realFile(file, dirs.claude);
      if (real) candidates.push({ ...real, host: 'claude', native: id });
    }
    if (opts.host !== 'claude' && (cutoff !== null || purpose === 'diagnostic')) {
      for (const file of codex.discover(dirs.codex)) {
        const real = realFile(file, dirs.codex);
        if (real && real.mtime >= minMtime) candidates.push({ ...real, host: 'codex' });
      }
    }
  }
  const out = [];
  for (const c of candidates) {
    if (purpose === 'diagnostic' && c.host !== 'codex') continue;
    if (c.host === 'codex' && cutoff === null && purpose !== 'diagnostic') continue;
    if (c.native && privateId(ids, c.host, c.native)) { diagnostic('private'); continue; }
    if (c.host === 'codex') {
      const suffix = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(c.file)?.[1];
      if (suffix && privateId(ids, c.host, suffix)) { diagnostic('private'); continue; }
    }
    try {
      let meta;
      if (c.host === 'codex') {
        meta = codex.metadata(c.file);
        if (!meta) { diagnostic('unsupported_codex_schema'); continue; }
      } else {
        const k = claude.kindOf(c.file);
        meta = { sessionId: c.native, sessionKey: c.native, cwd: k.cwd, entry: k.entry, interactive: claude.INTERACTIVE.has(k.entry), teammate: k.teammate };
      }
      const s = { ...c, ...meta };
      if (privateId(ids, s.host, s.sessionId)) { diagnostic('private'); continue; }
      if (purpose === 'diagnostic') {
        if (s.unknownOrigin) diagnostic('unknown_origin', s.unknownOrigin);
        continue;
      }
      if (hasSecret([s.sessionId, s.cwd])) continue;
      if (only && ![s.sessionId, s.sessionKey, s.host + ':' + s.sessionId].some((id) => id.startsWith(only))) continue;
      if (opts.exclude && (opts.excludeHost || 'claude') === s.host && (opts.exclude === s.sessionId || opts.exclude === s.sessionKey)) continue;
      if (!allows(s, config)) { diagnostic(s.teammate ? 'teammate' : s.forked ? 'fork' : 'headless'); continue; }
      if (!repoAllowed(s.host, s.cwd, config)) { diagnostic('excluded_repo'); continue; }
      const ignoreSince = manual && s.host === 'claude';
      if ((!ignoreSince && !sinceAllowed(s, config, floor)) || (s.host === 'codex' && Date.parse(s.ts) < cutoff)) { diagnostic('before_since'); continue; }
      if (s.size > codex.MAX_FILE_BYTES) { diagnostic('oversized'); continue; }
      // Read the verified real file, but retain the configured Claude root in durable queue keys.
      // On macOS /var resolves to /private/var, even when the transcript later disappears.
      const source = s.host === 'codex' ? codex.sourceFor(s.sessionId) :
        path.join(dirs.claude, path.relative(fs.realpathSync(dirs.claude), s.file));
      out.push({ ...s, source });
    } catch {
      diagnostic('unreadable');
    }
  }
  // Ambiguous native IDs must not resolve to an arbitrary rollout.
  const counts = new Map();
  for (const s of out) counts.set(s.sessionKey, (counts.get(s.sessionKey) || 0) + 1);
  return out.filter((s) => s.host === 'claude' || counts.get(s.sessionKey) === 1).sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
}

export function resolveSource(ref, root, config, opts = {}) {
  if (typeof ref !== 'string' || !ref) return null;
  if (ref.startsWith('codex://')) {
    const only = 'codex:' + ref.slice('codex://'.length);
    return catalog(root, config, { ...opts, only, host: 'codex' }).find((s) => s.source === ref) || null;
  }
  return catalog(root, config, { ...opts, file: ref.replace(/^~(?=[\\/])/, os.homedir()) })[0] || null;
}
