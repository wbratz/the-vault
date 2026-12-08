import fs from 'node:fs';
import path from 'node:path';

function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * The command an agent should type to run this CLI: `the-vault` if that name on PATH is this very
 * install, otherwise `node "<absolute path>"`. Keeps the router's `the-vault search` hint honest.
 * @param {string} [binPath] @param {NodeJS.ProcessEnv} [env]
 */
export function vaultCommand(binPath = process.argv[1], env = process.env) {
  const self = real(binPath);
  if (!self) return 'the-vault';
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (dir && real(path.join(dir, 'the-vault')) === self) return 'the-vault';
  }
  return `node "${self}"`;
}
