// Run node's test runner on explicit files. Node 20 does not expand globs, and Node 26 rejects a bare directory.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'test');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(dir, f));
// Tests must never touch the real machine: a throwaway home for the default-vault pointer and any scheduler files.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'the-vault-test-home-'));
const r = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...files], { stdio: 'inherit', env: { ...process.env, VAULT_AUTO: 'off', THE_VAULT_HOME: path.join(home, 'cfg'), HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') } });
process.exit(r.status ?? 1);
