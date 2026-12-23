import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from './yaml.js';

export const DEFAULTS = Object.freeze({
  types: ['concept', 'decision', 'runbook', 'reference', 'plan'],
  dirs: { raw: 'raw', wiki: 'wiki', inbox: 'inbox', lessons: 'lessons', rules: 'rules', vocabulary: 'vocabulary' },
  // A person's own notes around this vault (an Obsidian vault): searched and compared, never written.
  notes: { path: null, exclude: [] },
  router: { rules: 'default', open: ['hot.md', 'index.md'], max_bytes: 2048 },
  triggers: { max_per_event: 3 },
  stale_days: 90,
  // Automatic loop. Every block can be tuned in vault.yaml; `exclude: true` turns a step off.
  session_knowledge: { exclude: false, settle_hours: 6, max_calls: 20, chunk_chars: 120000, max_items: 40, since: null, repos: [], skip: [], private: [] },
  codex: { capture: false, repos: [], include_headless: false },
  integrate: { exclude: false, max_calls: 30, max_facts: 40, page_facts: 12, chunk_chars: 24000, skip: [] },
  lessons: { exclude: false, max_calls: 6 },
  // Standing rules: shown at the moment they apply. `promote` turns well-evidenced lessons into rules by itself.
  // Ontology: `projects` maps a folder you work in to the vocabulary terms it is about; `tags` is the autotag step.
  projects: {},
  tags: { exclude: false, max_calls: 25 },
  cohesion: { exclude: false, max_calls: 12, min_score: 0.18, link_min_score: 0.3, max_links: 5, min_confidence: 6 },
  rules: { exclude: false, max_per_event: 6, promote: true, min_sessions: 2, max_calls: 6 },
  // Compaction protection: a facts ledger for the summarizer, dropped names put back, outward-write checks.
  compaction: { exclude: false, ledger_max: 30, restore_max: 25, restore_chars: 4000 },
  inbox: { routes: {}, categories: ['sources', 'notes'] },
  schedule: { at: '03:00', catch_up_hours: 6, stale_hours: 25 },
  git: { commit: true, push: false },
  // Which page types the agent may append to on its own. `silent`: facts are not added (a decision record
  // is a point in time). `never`: only a person edits (plans). Anything else is proposed, not applied.
  authority: { auto: ['concept', 'reference', 'runbook'], silent: ['decision'], never: ['plan'] },
});

/** @param {any} base @param {any} over */
function merge(base, over) {
  if (over === null || over === undefined) return base;
  if (Array.isArray(base) || typeof base !== 'object') return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = k in base && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

/**
 * Find the vault root: $VAULT_ROOT if it holds a vault.yaml, else walk up from `start`. A folder whose `the-vault/`
 * names it as its notes counts too, so a session started anywhere in an Obsidian vault finds the vault inside it.
 * @param {string} start
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function findRoot(start, env = process.env) {
  if (env.VAULT_ROOT && fs.existsSync(path.join(env.VAULT_ROOT, 'vault.yaml'))) {
    return path.resolve(env.VAULT_ROOT);
  }
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'vault.yaml'))) return dir;
    if (servesNotes(path.join(dir, NOTES_FOLDER), dir)) return path.join(dir, NOTES_FOLDER);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Not inside a vault: use the one recorded by `init`/`install`/`schedule --install`, so a session in any
  // project can still reach it.
  const ptr = pointerFile(env);
  try {
    const r = fs.readFileSync(ptr, 'utf8').trim();
    if (r && fs.existsSync(path.join(r, 'vault.yaml'))) return path.resolve(r);
  } catch {
    /* none recorded */
  }
  return null;
}

/** The folder `init --obsidian` makes inside an Obsidian vault. */
export const NOTES_FOLDER = 'the-vault';

function servesNotes(root, dir) {
  if (!fs.existsSync(path.join(root, 'vault.yaml'))) return false;
  try {
    const p = (parseYaml(fs.readFileSync(path.join(root, 'vault.yaml'), 'utf8')).notes || {}).path;
    return !!p && path.resolve(root, String(p)) === dir;
  } catch {
    return false; // a vault.yaml that doesn't parse is `doctor`'s to report
  }
}

/** Where the default vault's path is recorded. `THE_VAULT_HOME` overrides the home folder (tests). @param {NodeJS.ProcessEnv} [env] */
export function pointerFile(env = process.env) {
  const home = env.THE_VAULT_HOME || path.join(os.homedir(), '.config', 'the-vault');
  return path.join(home, 'root');
}

/** Record `root` as the default vault. @param {string} root @param {NodeJS.ProcessEnv} [env] */
export function recordRoot(root, env = process.env) {
  const f = pointerFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, path.resolve(root) + '\n');
  return f;
}

/** Folder for machine state (locks, progress, logs). Not content: kept out of git. @param {string} root */
export function stateDir(root) {
  const d = path.join(root, '.the-vault');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** @param {string} root */
export function loadConfig(root) {
  const file = path.join(root, 'vault.yaml');
  const user = fs.existsSync(file) ? parseYaml(fs.readFileSync(file, 'utf8')) : {};
  const config = structuredClone(merge(DEFAULTS, user)); // never hand out the shared defaults: a caller may edit its copy
  if (config.notes && config.notes.path) {
    // Inside a person's notes, every folder the-vault writes to must be its own.
    for (const [k, d] of Object.entries(config.dirs)) {
      if (!within(root, path.resolve(root, String(d)))) throw new ConfigError(`vault.yaml: dirs.${k} (${d}) is not a folder inside ${root}. With \`notes:\` set, the-vault writes only in folders of its own. To read a folder of notes, leave dirs alone: notes.path already covers it.`);
    }
    const out = linkOut(root, root);
    if (out) throw new ConfigError(`${out} is a link to something outside ${root}. With \`notes:\` set, the-vault reads and writes only its own files there, so it won't run until the link is removed.`);
  }
  return config;
}

/** A setting that would be unsafe to run with. The message is for the person. */
export class ConfigError extends Error {}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(real(up), path.basename(p));
  }
};

/** Is `file` really under `root`, links followed? @param {string} root @param {string} file */
export function within(root, file) {
  const r = path.relative(real(root), real(file));
  return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}

/** The first link under `dir` that leads out of `root`, or null. One would carry a write, or a kept-out note, across. */
function linkOut(root, dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      let to = null;
      try {
        to = path.resolve(real(dir), fs.readlinkSync(full)); // a dangling link has no real path, but a write follows it
      } catch {
        /* removed meanwhile */
      }
      if (to && (!within(root, to) || !within(root, full))) return full;
    } else if (e.isDirectory()) {
      const found = linkOut(root, full);
      if (found) return found;
    }
  }
  return null;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', '.obsidian']);

/**
 * All files under `dir` with one of `exts`, skipping dot-folders and node_modules.
 * @param {string} dir @param {string[]} [exts]
 * @returns {string[]} absolute paths, sorted
 */
export function walk(dir, exts = ['.md']) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.includes(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out.sort();
}

/** Path relative to `root`, with forward slashes. */
export function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}
