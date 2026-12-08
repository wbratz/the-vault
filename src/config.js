import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yaml.js';

export const DEFAULTS = Object.freeze({
  types: ['concept', 'decision', 'runbook', 'reference', 'plan'],
  dirs: { raw: 'raw', wiki: 'wiki' },
  router: { rules: 'default', open: ['hot.md', 'index.md'], max_bytes: 2048 },
  triggers: { max_per_event: 3 },
  stale_days: 90,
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
 * Find the vault root: $VAULT_ROOT if it holds a vault.yaml, else walk up from `start`.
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
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** @param {string} root */
export function loadConfig(root) {
  const file = path.join(root, 'vault.yaml');
  const user = fs.existsSync(file) ? parseYaml(fs.readFileSync(file, 'utf8')) : {};
  return merge(DEFAULTS, user);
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
