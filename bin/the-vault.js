#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRoot, loadConfig } from '../src/config.js';
import { runHook } from '../src/hook.js';
import { search, formatResults } from '../src/search.js';
import { lint, formatReport } from '../src/lint.js';
import { installHooks } from '../src/install.js';
import { vaultCommand } from '../src/cmd.js';
import { initVault, parseTypes } from '../src/init.js';
import { recent, render } from '../src/recent.js';
import { pick, learnSession } from '../src/learn.js';
import readline from 'node:readline/promises';

const HELP = `the-vault <command>

  search "<terms>" [--raw] [--limit N] [--json]   find pages
  recent [-k N] [--days D] [--scope repo] [--json]
                                                  what you just talked about: newest sessions, read live
  learn <session-id> | --last | --settled [--dry-run] [--max N] [--any-repo] [--days D]
                                                  store what a session learned in raw/session-knowledge (runs claude -p)
  lint                                            check structure, links, orphans, staleness
  init [dir] [--name "X"] [--types a,b,c] [--hooks] [--no-git] [--yes]
                                                  create a vault (asks questions in a terminal)
  install [--bin "<command>"]                     add the hooks to <vault>/.claude/settings.json
  hook <session-start|pre-tool-use|user-prompt-submit>               run a hook (reads the host's JSON on stdin)

Set VAULT_ROOT to point at a vault; otherwise the nearest vault.yaml above the current directory is used.
VAULT_OFF=1 turns every hook off. VAULT_RECALL=off turns off only the recall hook.
`;

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function need() {
  const root = findRoot(process.cwd());
  if (!root) {
    process.stderr.write('no vault.yaml found here or above; set VAULT_ROOT or run from inside a vault\n');
    process.exit(2);
  }
  return { root, config: loadConfig(root) };
}

function flag(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return null;
  args.splice(i, 1);
  return true;
}

function option(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

const [cmd, ...args] = process.argv.slice(2);

switch (cmd) {
  case 'hook': {
    const { stdout, stderr } = runHook(args[0] || '', readStdin());
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exit(0); // fail open: a hook never blocks the agent
    break;
  }
  case 'search': {
    const raw = !!flag(args, '--raw');
    const json = !!flag(args, '--json');
    const limit = option(args, '--limit');
    const query = args.join(' ').trim();
    if (!query) {
      process.stderr.write('usage: the-vault search "<terms>"\n');
      process.exit(2);
    }
    const { root, config } = need();
    const results = search(root, config, query, { raw, limit: limit ? Number(limit) : undefined });
    process.stdout.write(json ? JSON.stringify(results, null, 2) + '\n' : formatResults(results, query));
    break;
  }
  case 'recent': {
    const json = !!flag(args, '--json');
    const k = option(args, '-k');
    const days = option(args, '--days');
    const scope = option(args, '--scope') === 'repo' ? 'repo' : 'all';
    const exclude = process.env.CLAUDE_CODE_SESSION_ID || undefined;
    const rows = recent({ k: k ? Number(k) : 5, days: days ? Number(days) : 3, scope, cwd: process.cwd(), exclude });
    process.stdout.write(json ? JSON.stringify(rows, null, 2) + '\n' : render(rows, { days: days ? Number(days) : 3 }) + '\n');
    break;
  }
  case 'learn': {
    const dryRun = !!flag(args, '--dry-run');
    const settled = !!flag(args, '--settled');
    const last = !!flag(args, '--last');
    const anyRepo = !!flag(args, '--any-repo');
    const days = option(args, '--days');
    const max = option(args, '--max');
    const session = args[0];
    if (!session && !settled && !last) {
      process.stderr.write('usage: the-vault learn <session-id> | --last | --settled   (add --dry-run to see what would be read, without calling the model)\n');
      process.exit(2);
    }
    const { root, config } = need();
    let code = 0;
    try {
      const exclude = process.env.CLAUDE_CODE_SESSION_ID || undefined;
      const files = pick(root, { session, settled, last, anyRepo, days: days ? Number(days) : undefined, exclude });
      if (!files.length) {
        process.stdout.write('no sessions to read (settled = idle 6 h, interactive, in this vault\'s repo, not private)\n');
        break;
      }
      let learned = 0;
      const cap = max ? Number(max) : 5;
      for (const [id, file] of files) {
        if (learned >= cap) {
          process.stdout.write(`stopped at --max ${cap}; run again for the rest\n`);
          break;
        }
        try {
          const r = learnSession(root, config, file, { dryRun, minPrompts: settled ? 4 : 0 });
          const tag = id.slice(0, 8);
          if (r.skipped) process.stdout.write(`${tag}  skipped: ${r.skipped}\n`);
          else if (r.dryRun) {
            learned++;
            process.stdout.write(`${tag}  ${r.repo || '?'}: would read turns ${r.from}-${r.upTo} of ${r.total} in ${r.chunks}${r.chunks < r.chunksTotal ? ` of ${r.chunksTotal}` : ''} model call(s), ${r.chars} characters\n`);
          } else {
            learned++;
            process.stdout.write(`${tag}  ${r.repo || '?'}: kept ${r.kept} of ${r.extracted} (dropped ${r.dropped})${r.file ? ' -> ' + r.file : ''}${r.done ? '' : '; more turns remain, run again'}\n`);
          }
        } catch (e) {
          code = 1;
          process.stderr.write(`${id.slice(0, 8)}  failed: ${e.message}\n`);
        }
      }
    } catch (e) {
      process.stderr.write(`learn: ${e.message}\n`);
      code = 2;
    }
    process.exit(code);
    break;
  }
  case 'lint': {
    const { root, config } = need();
    const findings = lint(root, config);
    process.stdout.write(formatReport(findings));
    process.exit(findings.some((f) => f.level === 'error') ? 1 : 0);
    break;
  }
  case 'init': {
    const yes = !!flag(args, '--yes') || !process.stdin.isTTY;
    const wantHooks = !!flag(args, '--hooks');
    const noGit = !!flag(args, '--no-git');
    let name = option(args, '--name');
    let types = option(args, '--types');
    const dir = args[0] || '.';
    const self = fileURLToPath(import.meta.url);
    let hooks = wantHooks;
    try {
      if (!yes) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const base = path.basename(path.resolve(dir));
        name = name || (await rl.question(`Vault name [${base}]: `)).trim() || base;
        types = types || (await rl.question('Page types, comma-separated [concept, decision, runbook, reference]: ')).trim() || null;
        if (!wantHooks) hooks = !/^n/i.test((await rl.question('Install the Claude Code hooks in this vault? Skip if you use the plugin. [Y/n]: ')).trim());
        rl.close();
      }
      let bin;
      if (hooks) {
        if (self.includes(`${path.sep}_npx${path.sep}`)) {
          process.stderr.write('Hooks skipped: this copy lives in the npx cache. Install globally (npm i -g the-vault), then run `the-vault install` in the vault.\n');
          hooks = false;
        } else {
          bin = vaultCommand(self);
        }
      }
      const r = initVault({ dir, name: name || undefined, types: types ? parseTypes(types) : undefined, hooks, bin, git: !noGit });
      process.stdout.write(`Created vault at ${r.root}\n  ${r.created.length} files${r.skipped.length ? `, ${r.skipped.length} skipped (already there)` : ''}${r.git ? ', git initialized (no commit)' : ''}${r.hooks ? `\n  hooks written to ${r.hooks}` : ''}\n\nNext: open the vault in Claude Code, read wiki/how-this-vault-works.md, add a source to raw/, then run: the-vault lint\n`);
    } catch (e) {
      process.stderr.write(`init failed: ${e.message}\n`);
      process.exit(2);
    }
    break;
  }
  case 'install': {
    const self = fileURLToPath(import.meta.url);
    let bin = option(args, '--bin');
    if (!bin && self.includes(`${path.sep}_npx${path.sep}`)) {
      process.stderr.write('this copy lives in the npx cache and will disappear. Install it first (npm i -g github:wbratz/the-vault) and run `the-vault install`, or pass --bin "<command>".\n');
      process.exit(2);
    }
    bin = bin || vaultCommand(self);
    const { root } = need();
    const file = installHooks(root, bin);
    process.stdout.write(`hooks written to ${file}\n`);
    break;
  }
  case '--version':
  case '-v':
    process.stdout.write(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version + '\n');
    break;
  case undefined:
  case 'help':
  case '--help':
  case '-h':
    process.stdout.write(HELP);
    break;
  default:
    process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
    process.exit(2);
}
