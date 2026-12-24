import fs from 'node:fs';
import { stateDir as stateDirOf } from './config.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// The cadence-owned surface. Everything else (engine, config, README) is the person's, and an unattended
// commit of half-finished edits to it is the surprise this must not create.
export const KNOWLEDGE_PATHS = ['raw', 'wiki', 'inbox', 'lessons', 'rules', 'vocabulary', 'hot.md', 'index.md', 'log.md', 'proposed.md', 'applied.md', '.gitignore'];

// GitHub rejects any pushed blob over 100 MB, even one a later commit deletes. Stay under with headroom: a live
// session transcript grows between runs.
export const MAX_FILE_BYTES = 95 * 1024 * 1024;

function git(root, args, env) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.status === 0 ? r.stdout : r.stderr || r.stdout || (r.error ? String(r.error.message) : '') };
}

function isRepo(root, env) {
  const r = git(root, ['rev-parse', '--is-inside-work-tree'], env);
  return r.code === 0 && r.out.trim() === 'true';
}

function existing(root, paths) {
  return paths.filter((p) => fs.existsSync(path.join(root, p)));
}

/** Make sure the machine-state folder is ignored by git. Appends to .gitignore only when missing. @param {string} root @returns {boolean} true if it wrote */
export function ensureIgnored(root) {
  const file = path.join(root, '.gitignore');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* none yet */
  }
  if (text.split(/\r?\n/).some((l) => ['.the-vault', '.the-vault/', '/.the-vault', '/.the-vault/'].includes(l.trim()))) return false;
  fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + '.the-vault/\n');
  return true;
}

/**
 * Uncommitted knowledge files and unpushed commits, for lint and doctor. Zeros for a non-repo. Never throws.
 * @param {string} root
 * @returns {{uncommitted: number, unpushed: number}}
 */
export function gitSyncSignal(root) {
  const out = { uncommitted: 0, unpushed: 0 };
  try {
    if (!isRepo(root)) return out;
    const paths = existing(root, KNOWLEDGE_PATHS);
    if (paths.length) {
      const s = git(root, ['status', '--porcelain', '--', ...paths], { GIT_OPTIONAL_LOCKS: '0' });
      if (s.code === 0) out.uncommitted = s.out.split('\n').filter((l) => l.trim()).length;
    }
    const a = git(root, ['rev-list', '--count', '@{u}..HEAD']);
    if (a.code === 0 && /^\d+$/.test(a.out.trim())) out.unpushed = Number(a.out.trim());
  } catch {
    /* signal only */
  }
  return out;
}

function rebaseInProgress(root, env) {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const r = git(root, ['rev-parse', '--git-path', name], env);
    if (r.code === 0) {
      const p = r.out.trim();
      if (fs.existsSync(path.isAbsolute(p) ? p : path.join(root, p))) return true;
    }
  }
  return false;
}

/**
 * Stage the knowledge layer, commit if anything changed, then rebase-pull and push when configured. Any commit or
 * push failure throws: a 3 a.m. network blip must be loud, never a silent no-op. The commit is already local by
 * then, so nothing is lost and the next run pushes both. Never creates a branch.
 * @param {string} root
 * @param {any} config
 * @param {{message?: string, paths?: string[], env?: NodeJS.ProcessEnv}} [opts]
 * @returns {{committed: boolean, pushed: boolean, files: number, skipped: string[], note: string}}
 */
export function gitSync(root, config, { message = 'the-vault: tick', paths = KNOWLEDGE_PATHS, env } = {}) {
  const r = { committed: false, pushed: false, files: 0, skipped: [], note: '' };
  if (!isRepo(root, env)) return { ...r, note: 'not a git repo' };
  if (config?.git?.commit === false) return { ...r, note: 'git.commit is off' };
  ensureIgnored(root);

  const scope = existing(root, paths);
  if (scope.length) {
    const add = git(root, ['add', '--', ...scope], env);
    if (add.code !== 0) throw new Error(`git add failed: ${add.out.trim()}`);
    const staged = git(root, ['diff', '--cached', '--relative', '--name-only', '-z', '--diff-filter=AM'], env);
    if (staged.code === 0) {
      for (const rel of staged.out.split('\0').filter(Boolean)) {
        let size = 0;
        try {
          size = fs.statSync(path.join(root, rel)).size;
        } catch {
          continue;
        }
        if (size <= MAX_FILE_BYTES) continue;
        git(root, ['reset', '-q', '--', rel], env);
        r.skipped.push(`${rel} (${Math.round(size / 1048576)} MB, over GitHub's limit; left uncommitted)`);
      }
    }
  }

  const names = scope.length ? git(root, ['diff', '--cached', '--relative', '--no-renames', '--name-only', '-z', '--', ...scope], env) : { code: 0, out: '' };
  r.files = names.out.split('\0').filter(Boolean).length;
  if (r.files > 0) {
    const ident = (k) => git(root, ['config', '--get', k], env).out.trim();
    const pre = ident('user.name') && ident('user.email') ? [] : ['-c', 'user.name=the-vault', '-c', 'user.email=the-vault@localhost'];
    // Commit exactly the staged knowledge files. A bare `git commit` would also take anything else the person had
    // already staged (engine, config, a half-written README); a pathspec limits it to the list below.
    const list = path.join(stateDirOf(root), 'commit-paths');
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.writeFileSync(list, names.out);
    let c;
    try {
      c = git(root, [...pre, 'commit', '-q', '-m', message, '--pathspec-from-file=' + list, '--pathspec-file-nul'], env);
    } finally {
      fs.rmSync(list, { force: true });
    }
    if (c.code !== 0) throw new Error(`git commit failed: ${c.out.trim()}`);
    r.committed = true;
  } else {
    r.note = 'nothing to commit';
  }

  // A pull rewrites the whole working tree. When the vault is only a folder in the repo, the rest is the person's.
  if (config?.git?.push && git(root, ['rev-parse', '--show-prefix'], env).out.trim()) {
    r.note = `${r.committed ? `committed ${r.files} file(s)` : r.note}; not pushed: the vault is a folder inside a larger repository`;
  } else if (config?.git?.push) {
    const ahead = git(root, ['rev-list', '--count', '@{u}..HEAD'], env);
    const unpushed = ahead.code === 0 ? Number(ahead.out.trim()) || 0 : 0;
    if (r.committed || unpushed > 0) {
      // --autostash: the run fires whether or not the person left edits in the tree.
      const p = git(root, ['pull', '--rebase', '--autostash'], env);
      if (p.code !== 0) {
        let msg = `git pull --rebase failed: ${p.out.trim()}`;
        if (rebaseInProgress(root, env)) {
          // Left in progress, the rebase detaches HEAD and every later run refuses to work.
          const ab = git(root, ['rebase', '--abort'], env);
          msg += ab.code === 0 ? ' (rebase aborted; the commit stays local on its branch, resolve by hand)' : ` (rebase --abort ALSO failed: ${ab.out.trim()})`;
        }
        throw new Error(msg);
      }
      const ps = git(root, ['push'], env);
      if (ps.code !== 0) throw new Error(`git push failed: ${ps.out.trim()}`);
      r.pushed = true;
    }
  }
  return r;
}
