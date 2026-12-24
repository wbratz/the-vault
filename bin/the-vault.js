#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRoot, loadConfig, ConfigError } from '../src/config.js';
import { runHook } from '../src/hook.js';
import { configureCodexHooks, inspectCodexHooks } from '../src/install-codex.js';
import { activation } from '../src/hosts/index.js';
import { search, formatResults } from '../src/search.js';
import { lint, formatReport } from '../src/lint.js';
import { installHooks, installGlobalHooks, removeGlobalHooks } from '../src/install.js';
import { vaultCommand } from '../src/cmd.js';
import { initVault, parseTypes } from '../src/init.js';
import { recent, render } from '../src/recent.js';
import { runLearn, summaryLine as learnLine } from '../src/learn.js';
import { runIntegrate, markDone, summaryLine as integrateLine } from '../src/integrate.js';
import { stage, routeInbox } from '../src/inbox.js';
import { addManualLesson, mineLessons, drainLessons, readQueue } from '../src/lessons.js';
import { tick, recentTranscripts } from '../src/tick.js';
import { scheduleInstall, scheduleUninstall, scheduleStatus } from '../src/schedule.js';
import { doctor, formatDoctor } from '../src/doctor.js';
import { recordRoot, pointerFile } from '../src/config.js';
import { loadRules, addRule, removeRule, rulesReport } from '../src/rules.js';
import { promoteRules } from '../src/promote.js';
import { routesCommand } from '../src/routes.js';
import { stateDir } from '../src/triggers.js';
import { runCohesion, summaryLine as cohesionLine } from '../src/cohesion.js';
import { loadVocabulary } from '../src/vocabulary.js';
import { checkPage, autotag } from '../src/tags.js';
import { elsewhereCommand } from '../src/elsewhere.js';
import { pageIndex } from '../src/integrate.js';
import readline from 'node:readline/promises';
import { findSession, recallSession, renderRecall, loadTranscript } from '../src/compaction.js';
import { sessionsDir as codexSessions } from '../src/hosts/codex.js';
import { projectsDir } from '../src/hosts/claude.js';
import { privateIds, privateId, captureReady, catalog } from '../src/hosts/index.js';

const HELP = `the-vault <command>

  search "<terms>" [--raw] [--no-expand] [--limit N] [--json]   find pages
  recent [-k N] [--days D] [--scope repo] [--json]
                                                  what you just talked about: newest sessions, read live
  recall --session <id> "<terms>" [--limit N] [--json]
                                                  search one session's own tool results and messages, across its compactions
  tick [--dry-run] [--no-git] [--catch-up]       the whole automatic loop once: learn, route, integrate, lessons, tags, cohesion, rules, hot.md, commit
  schedule --install | --uninstall | --status [--at HH:MM]
                                                  run the tick every day by itself (launchd, systemd or cron)
  doctor                                          check the wiring: hooks, schedule, claude, git, last tick
  learn [<session-id>] [--dry-run] [--max-calls N]
                                                  read finished sessions into raw/session-knowledge (runs claude -p)
  integrate [--dry-run] [--only <file>] [--mark-done <glob>]
                                                  place facts from new raw sources on wiki pages
  stage --name <slug> [--source S] (--stdin | <text>)
                                                  put a note or document in inbox/ (the agent does this when you say "remember")
  route [--dry-run]                               move inbox/ files into raw/
  lesson "<rule>" [--happened "<what>"]           queue a lesson from a correction
  lessons [--mine] [--drain]                      mine corrections from recent sessions / judge the queue into proposed.md
  rules [list|add "<text>" (--session|--prompt <re>|--command <re>)|remove <id>|promote|report|off|on]
                                                  standing rules shown at the moment they apply
  cohesion [--dry-run] [--links-only]            pages against each other: See-also links, contradictions
  terms                                           the vocabulary: terms, alternate names, what is below what
  tag [--check <file>] [--dry-run]                check a page's frontmatter / tag untagged pages (runs claude -p)
  elsewhere [<project>]                           every page that applies to a project (vault.yaml projects:)
  routes [status|reset <name>|down <name> <why>]  tools marked down and what to use instead
  lint                                            check structure, links, orphans, staleness
  init [dir] [--name "X"] [--types a,b,c] [--hooks|--local-hooks] [--schedule] [--no-git] [--yes]
                                                  create a vault (asks questions in a terminal)
  init --obsidian [dir] [--exclude "Journal,Private"] [the flags above]
                                                  add a vault to an Obsidian vault, in its own the-vault/ folder; your notes
                                                  become searchable and are never written to
  install [--host claude|codex] [--global] [--bin "<command>"]
                                                  install project or global hooks
  install [--host claude|codex] --remove [--global]  remove installed hooks
  hook <session-start|user-prompt-submit|pre-tool-use|post-tool-use|post-tool-use-failure|stop|pre-compact|post-compact> [--host claude|codex]
                                                  run a hook (reads the host's JSON on stdin)

Set VAULT_ROOT to point at a vault; otherwise the nearest vault.yaml above the current directory is used,
else the default vault that init, install --global or schedule --install recorded.
VAULT_OFF=1 turns every hook off. VAULT_RECALL=off turns off only recall. VAULT_RULES=off turns off standing rules.
VAULT_SERVED=off turns off the per-turn "served" line. VAULT_COMPACTION=off turns off the compaction protection.
`;

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

// Some hosts leave the hook pipe open after writing the JSON. A complete object is sufficient.
async function readHookStdin() {
  const max = 8 * 1024 * 1024;
  let text = '';
  try {
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) {
      text += part;
      if (text.length > max) return '';
      if (!text.trimEnd().endsWith('}')) continue;
      try {
        JSON.parse(text);
        return text;
      } catch {
        // A chunk can end at an inner closing brace. Keep reading the outer object.
      }
    }
    return text;
  } catch {
    return '';
  }
}

function configOf(root) {
  try {
    return loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}

function need() {
  const root = findRoot(process.cwd());
  if (!root) {
    process.stderr.write('no vault.yaml found here or above; set VAULT_ROOT or run from inside a vault\n');
    process.exit(2);
  }
  return { root, config: configOf(root) };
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
{
  const r = option(args, '--root');
  if (r) process.env.VAULT_ROOT = path.resolve(r);
}

switch (cmd) {
  case 'hook': {
    const host = option(args, '--host') || 'claude';
    const { stdout, stderr } = runHook(args[0] || '', await readHookStdin(), process.env, host);
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exit(0); // fail open: a hook never blocks the agent
    break;
  }
  case 'search': {
    const raw = !!flag(args, '--raw');
    const noExpand = !!flag(args, '--no-expand');
    const json = !!flag(args, '--json');
    const limit = option(args, '--limit');
    const query = args.join(' ').trim();
    if (!query) {
      process.stderr.write('usage: the-vault search "<terms>"\n');
      process.exit(2);
    }
    const { root, config } = need();
    const results = search(root, config, query, { raw, expand: !noExpand, limit: limit ? Number(limit) : undefined });
    process.stdout.write(json ? JSON.stringify(results, null, 2) + '\n' : formatResults(results, query));
    break;
  }
  case 'recent': {
    const json = !!flag(args, '--json');
    const k = option(args, '-k');
    const days = option(args, '--days');
    const scope = option(args, '--scope') === 'repo' || process.env.VAULT_RECALL_SCOPE === 'repo' ? 'repo' : 'all';
    const root = findRoot(process.cwd());
    const config = root ? configOf(root) : undefined;
    const excludeHost = process.env.CODEX_THREAD_ID ? 'codex' : 'claude';
    const exclude = process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID;
    const rows = recent({ root, config, k: k ? Number(k) : 5, days: days ? Number(days) : 3, scope, cwd: process.cwd(), exclude, excludeHost });
    process.stdout.write(json ? JSON.stringify(rows, null, 2) + '\n' : render(rows, { days: days ? Number(days) : 3 }) + '\n');
    break;
  }
  case 'recall': {
    const id = option(args, '--session');
    const json = !!flag(args, '--json');
    const limit = option(args, '--limit');
    const query = args.join(' ').trim();
    if (!id || !query) {
      process.stderr.write('usage: the-vault recall --session <id> "<terms>" [--limit N] [--json]\n(for your other recent sessions, use `the-vault recent`)\n');
      process.exit(2);
    }
    const root = findRoot(process.cwd());
    const rconfig = root ? configOf(root) : undefined;
    // Codex rollouts are read only with Codex capture opted in, as for learning and recall.
    const codexOk = captureReady(rconfig);
    const claudeFile = findSession(projectsDir(), id);
    // A Codex rollout is found through the same catalog as learning and recall: allowlist, activation cutoff,
    // headless, subagent and fork exclusions, private ids.
    const want = String(id).replace(/^codex[-:]/, '');
    const codexHits = codexOk && root && want.length >= 8 ? catalog(root, rconfig, { host: 'codex', only: 'codex:' + want, purpose: 'recall' }) : [];
    const codexExact = codexHits.filter((h) => h.sessionId === want);
    const codexFile = (codexExact.length === 1 ? codexExact[0] : codexHits.length === 1 ? codexHits[0] : null)?.file || null;
    if (claudeFile && codexFile) {
      process.stderr.write(`"${id}" matches a Claude Code session and a Codex session; give more characters\n`);
      process.exit(1);
    }
    const file = claudeFile || codexFile;
    if (!file) {
      process.stderr.write(`no single transcript for session "${id}" under ${projectsDir()}${codexOk ? ' or ' + codexSessions() : ''} (give the full id, or 8+ characters that match one)\n`);
      process.exit(1);
    }
    const host = claudeFile ? 'claude' : 'codex';
    const sid = host === 'claude' ? path.basename(file, '.jsonl') : file.match(/([0-9a-f-]{36})\.jsonl$/i)[1];
    const ids = privateIds(process.env, rconfig);
    const self = host === 'claude' ? process.env.CLAUDE_CODE_SESSION_ID : process.env.CODEX_THREAD_ID;
    if (!ids || (privateId(ids, host, sid) && sid !== self)) {
      process.stderr.write('that session is private (private-sessions.txt); only the session itself can recall it\n');
      process.exit(1);
    }
    const rows = recallSession(file, query, { limit: limit ? Number(limit) : 20, cwd: process.cwd() });
    const t = loadTranscript(file);
    process.stdout.write(json ? JSON.stringify(rows, null, 2) + '\n' : renderRecall(file, rows, query, t ? t.boundaries.length : 0));
    break;
  }
  case 'tick': {
    const { root, config } = need();
    const res = tick(root, config, { dryRun: !!flag(args, '--dry-run'), noGit: !!flag(args, '--no-git'), label: flag(args, '--catch-up') ? 'catch-up' : 'tick' });
    if (res.busy) {
      process.stdout.write(`another run is in progress (${res.holder}); skipped\n`);
      break;
    }
    process.stdout.write(res.steps.map((x) => `${x.ok ? 'ok  ' : 'FAIL'} ${x.name}: ${x.line}`).join('\n') + '\n');
    process.exit(res.ok ? 0 : 1);
    break;
  }
  case 'schedule': {
    const { root } = need();
    const self = fileURLToPath(import.meta.url);
    const at = option(args, '--at') || undefined;
    const bin = option(args, '--bin') || vaultCommand(self);
    if (flag(args, '--status')) {
      const st = scheduleStatus(root);
      process.stdout.write(st.installed ? `installed (${st.kind}${st.at ? ', at ' + st.at : ''}): ${st.file || ''}\n` : 'not installed (the session-start catch-up still runs the tick when it is overdue)\n');
      break;
    }
    if (flag(args, '--uninstall')) {
      const r = scheduleUninstall(root);
      process.stdout.write(`removed: ${r.files.join(', ') || 'nothing'}\n`);
      break;
    }
    if (!flag(args, '--install')) {
      process.stderr.write('usage: the-vault schedule --install | --uninstall | --status [--at HH:MM]\n');
      process.exit(2);
    }
    if (!option(args, '--bin') && self.includes(`${path.sep}_npx${path.sep}`)) {
      process.stderr.write('this copy lives in the npx cache and will disappear: install it first (npm i -g the-vault) or pass --bin "<command>".\n');
      process.exit(2);
    }
    const r = scheduleInstall(root, { bin, at });
    process.stdout.write(`scheduled (${r.platform}): ${r.files.join(', ')}\n${r.notes.map((n) => '  ' + n).join('\n')}${r.notes.length ? '\n' : ''}`);
    break;
  }
  case 'doctor': {
    const { root, config } = need();
    const f = doctor(root, config, { project: process.cwd() });
    process.stdout.write(formatDoctor(f));
    process.exit(f.some((x) => x.level === 'fail') ? 1 : 0);
    break;
  }
  case 'learn': {
    const dryRun = !!flag(args, '--dry-run');
    const max = option(args, '--max-calls');
    const { root, config } = need();
    const r = runLearn(root, config, { dryRun, only: args[0] || null, maxCalls: max ? Number(max) : undefined });
    process.stdout.write(dryRun ? `would read ${r.due} session(s) in ${r.remaining_chunks} model call(s)${r.due_list ? ': ' + r.due_list.map((d) => d.sid.slice(0, 8) + ' ' + d.scope).join(', ') : ''}\n` : learnLine(r) + '\n');
    for (const e of r.errors) process.stderr.write(e + '\n');
    process.exit(r.errors.length && r.all_failed ? 1 : 0);
    break;
  }
  case 'integrate': {
    const dryRun = !!flag(args, '--dry-run');
    const only = option(args, '--only');
    const done = option(args, '--mark-done');
    const max = option(args, '--max-calls');
    const { root, config } = need();
    if (done) {
      process.stdout.write(`marked ${markDone(root, config, [done, ...args])} source(s) as done\n`);
      break;
    }
    const r = runIntegrate(root, config, { dryRun, only, maxCalls: max ? Number(max) : undefined });
    process.stdout.write(dryRun ? `would read ${r.due} source(s) in ${r.remaining_chunks} model call(s)${r.due_list ? ':\n  ' + r.due_list.join('\n  ') : ''}\n` : integrateLine(r) + '\n');
    for (const e of r.errors) process.stderr.write(e + '\n');
    process.exit(r.errors.length && r.all_failed ? 1 : 0);
    break;
  }
  case 'stage': {
    const name = option(args, '--name');
    const source = option(args, '--source');
    const useStdin = !!flag(args, '--stdin');
    const text = useStdin ? readStdin() : args.join(' ');
    if (!text.trim()) {
      process.stderr.write('usage: the-vault stage --name <slug> [--source S] (--stdin | <text>)\n');
      process.exit(2);
    }
    const { root, config } = need();
    process.stdout.write(stage(root, config, { name: name || undefined, text, source: source || undefined }) + '\n');
    break;
  }
  case 'route': {
    const { root, config } = need();
    const r = routeInbox(root, config, { dryRun: !!flag(args, '--dry-run') });
    process.stdout.write(`scanned=${r.scanned} routed=${r.routed} needs_review=${r.needsReview} skipped=${r.skipped}\n${r.details.map((d) => '  ' + d).join('\n')}${r.details.length ? '\n' : ''}`);
    break;
  }
  case 'rules': {
    const sub = args.shift() || 'list';
    const { root, config } = need();
    if (sub === 'list') {
      const rs = loadRules(root, config);
      process.stdout.write(rs.length ? rs.map((r) => `${r.id}  [${r.when.session ? 'session' : r.when.prompt ? `prompt /${r.when.prompt}/` : `command /${r.when.command}/`}]  ${r.text}`).join('\n') + '\n' : 'no rules yet (they are promoted from lessons by `tick`, or add one with `rules add`)\n');
    } else if (sub === 'add') {
      const p = option(args, '--prompt');
      const c = option(args, '--command');
      const ses = !!flag(args, '--session');
      const text = args.join(' ').trim();
      if (!text || [p, c, ses].filter(Boolean).length !== 1) {
        process.stderr.write('usage: the-vault rules add "<rule>" (--session | --prompt "<regex>" | --command "<regex>")\n');
        process.exit(2);
      }
      try {
        const r = addRule(root, config, { text, when: ses ? { session: true } : p ? { prompt: p } : { command: c }, source: 'manual' });
        process.stdout.write(`added ${r.id}\n`);
      } catch (e) {
        process.stderr.write(`${e.message}\n`);
        process.exit(2);
      }
    } else if (sub === 'remove') {
      process.stdout.write(removeRule(root, config, args[0] || '') ? 'removed\n' : 'no such rule\n');
    } else if (sub === 'promote') {
      const r = promoteRules(root, config, { dryRun: !!flag(args, '--dry-run') });
      process.stdout.write(`considered=${r.considered} promoted=${r.promoted.length} held=${r.held.length} refused=${r.refused.length}\n${[...r.promoted.map((x) => `+ ${x}`), ...r.held.map((x) => `held: ${x}`), ...r.refused.map((x) => `refused: ${x}`), ...r.errors.map((x) => `error: ${x}`)].join('\n')}${r.promoted.length + r.held.length + r.refused.length + r.errors.length ? '\n' : ''}`);
    } else if (sub === 'report') {
      const rows = rulesReport(root, config);
      process.stdout.write(rows.length ? rows.map((r) => `${r.id}  shown ${r.shown}× in ${r.sessions} session(s)  (${r.source}, ${r.added})`).join('\n') + '\n' : 'no rules\n');
    } else if (sub === 'off' || sub === 'on') {
      const f = path.join(stateDir(), 'rules-off');
      if (sub === 'off') {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, '');
      } else fs.rmSync(f, { force: true });
      process.stdout.write(`rules ${sub}\n`);
    } else {
      process.stderr.write('usage: the-vault rules [list|add|remove|promote|report|off|on]\n');
      process.exit(2);
    }
    break;
  }
  case 'cohesion': {
    const { root, config } = need();
    const r = runCohesion(root, config, { dryRun: !!flag(args, '--dry-run'), linksOnly: !!flag(args, '--links-only') });
    process.stdout.write(`${cohesionLine(r)}\n${r.errors.map((e) => `error: ${e}`).join('\n')}${r.errors.length ? '\n' : ''}`);
    break;
  }
  case 'terms': {
    const { root, config } = need();
    const pages = pageIndex(root, config);
    const v = loadVocabulary(root, config, pages.map((p) => ({ rel: p.rel, about: p.about })));
    process.stdout.write(
      v.size
        ? [...v.values()].map((t) => `${t.id}${t.kind ? ` [${t.kind}]` : ''}  ${t.def || ''}${t.alt.length ? `  also: ${t.alt.join(', ')}` : ''}${t.broader.length ? `  under: ${t.broader.join(', ')}` : ''}  (${t.pages.length} page${t.pages.length === 1 ? '' : 's'})`).join('\n') + '\n'
        : 'no terms yet: tag pages with `about:` or list terms in vocabulary/terms.yaml\n'
    );
    break;
  }
  case 'tag': {
    const check = option(args, '--check');
    const { root, config } = need();
    if (check) {
      const text = fs.readFileSync(path.resolve(check), 'utf8');
      const pages = pageIndex(root, config);
      const issues = checkPage(text, config, loadVocabulary(root, config, pages.map((p) => ({ rel: p.rel, about: p.about }))));
      process.stdout.write(issues.length ? issues.map((i) => `- ${i}`).join('\n') + '\n' : 'ok\n');
      process.exit(issues.length ? 1 : 0);
    }
    const r = autotag(root, config, { dryRun: !!flag(args, '--dry-run') });
    process.stdout.write(`untagged=${r.considered} tagged=${r.tagged.length} new_terms=${r.terms.length}\n${r.errors.map((e) => `error: ${e}`).join('\n')}${r.errors.length ? '\n' : ''}`);
    break;
  }
  case 'elsewhere': {
    const { root, config } = need();
    process.stdout.write(elsewhereCommand(root, config, pageIndex(root, config), args[0]));
    break;
  }
  case 'routes': {
    const { root, config } = need();
    process.stdout.write(routesCommand(root, config, args));
    break;
  }
  case 'lesson': {
    const happened = option(args, '--happened');
    const rule = args.join(' ').trim();
    if (!rule) {
      process.stderr.write('usage: the-vault lesson "<the rule a future session should follow>" [--happened "<what went wrong>"]\n');
      process.exit(2);
    }
    const { root, config } = need();
    process.stdout.write(addManualLesson(root, config, { rule, happened: happened || '', scope: path.basename(process.cwd()), sid: process.env.CLAUDE_CODE_SESSION_ID || 'unknown' }) + '\n');
    break;
  }
  case 'lessons': {
    const mine = !!flag(args, '--mine');
    const drain = !!flag(args, '--drain');
    const { root, config } = need();
    if (!mine && !drain) {
      const q = readQueue(root, config);
      process.stdout.write(`${q.pendingCount} pending, ${q.compiledCount} compiled\n`);
      break;
    }
    if (mine) {
      const r = mineLessons(root, config, { files: recentTranscripts(root, config) });
      process.stdout.write(`sessions=${r.sessions} signals=${r.signals} added=${r.added}\n`);
    }
    if (drain) {
      const r = drainLessons(root, config, {});
      process.stdout.write(`batches=${r.batches} proposals=${r.proposals} duplicates=${r.duplicates} noise=${r.noise} errors=${r.errors.length}\n`);
      for (const e of r.errors) process.stderr.write(e + '\n');
    }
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
    const localOnly = !!flag(args, '--local-hooks');
    const wantHooks = !!flag(args, '--hooks') || localOnly;
    let wantSchedule = !!flag(args, '--schedule');
    const noGit = !!flag(args, '--no-git');
    let name = option(args, '--name');
    let types = option(args, '--types');
    const obsidian = !!flag(args, '--obsidian');
    let exclude = option(args, '--exclude');
    const dir = args[0] || '.';
    const self = fileURLToPath(import.meta.url);
    let hooks = wantHooks;
    try {
      if (!yes) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const base = path.basename(path.resolve(dir));
        name = name || (await rl.question(`Vault name [${base}]: `)).trim() || base;
        if (obsidian && !exclude) {
          const folders = fs.readdirSync(path.resolve(dir), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
          exclude = (await rl.question(`Folders to keep private, comma-separated (${folders.join(', ') || 'no folders'}) [none]: `)).trim() || null;
        }
        types = types || (await rl.question('Page types, comma-separated [concept, decision, runbook, reference]: ')).trim() || null;
        if (!wantHooks) hooks = !/^n/i.test((await rl.question('Install the Claude Code hooks so every project uses this vault (writes ~/.claude/settings.json)? Skip if you use the plugin. [Y/n]: ')).trim());
        if (!wantSchedule) wantSchedule = !/^n/i.test((await rl.question('Run the automatic loop (learn from sessions, place facts on pages) every night? [Y/n]: ')).trim());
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
      const r = initVault({ dir, obsidian, exclude: exclude ? exclude.split(',') : [], name: name || undefined, types: types ? parseTypes(types) : undefined, hooks: hooks && localOnly, bin, git: !noGit });
      let globalHooks = null;
      let sched = '';
      try {
        if (!fs.existsSync(pointerFile())) recordRoot(r.root);
        if (hooks && bin && !localOnly) {
          recordRoot(r.root);
          globalHooks = installGlobalHooks(r.root, bin, os.homedir());
        }
        if (wantSchedule) {
          if (self.includes(`${path.sep}_npx${path.sep}`)) sched = '\n  schedule skipped: this copy lives in the npx cache. Install globally, then run `the-vault schedule --install` in the vault.';
          else {
            const sr = scheduleInstall(r.root, { bin: vaultCommand(self) });
            sched = `\n  scheduled (${sr.platform}): ${sr.files.join(', ')}`;
          }
        }
      } catch (e) {
        sched = `\n  schedule failed: ${e.message}. The session-start catch-up still runs the loop.`;
      }
      process.stdout.write(`Created vault at ${r.root}\n  ${r.created.length} files${r.skipped.length ? `, ${r.skipped.length} skipped (already there)` : ''}${r.git ? ', git initialized (no commit)' : ''}${r.hooks ? `\n  hooks written to ${r.hooks} (only sessions started inside the vault get them)` : ''}${r.notes ? `\n  your notes in ${r.notes.dir} are searchable and never written to${r.notes.exclude.length ? `; kept out: ${r.notes.exclude.join(', ')}` : ''}${r.notes.notCopied.length ? `\n  Obsidian also hides these patterns, which the-vault can't copy, so notes they cover ARE searchable: ${r.notes.notCopied.join(', ')}. Add folders to notes.exclude in vault.yaml` : ''}` : ''}${globalHooks ? `\n  hooks written to ${globalHooks.file}: every project's sessions now use this vault` : ''}${sched}\n\nNext: open Claude Code (in any project if you installed the hooks for every project, else inside the vault), read wiki/how-this-vault-works.md, ${r.notes ? 'or search your notes now: the-vault search "<terms>"' : 'add a source to raw/, then run: the-vault lint'}\n\nAutomatic learning: from today on, finished sessions in any project are read by your claude login and their lasting facts stored here. Older sessions are not touched. Limit it with session_knowledge: {repos: [...]} in vault.yaml; list a session id in private-sessions.txt to keep it out.\n`);
    } catch (e) {
      process.stderr.write(`init failed: ${e.message}\n`);
      process.exit(2);
    }
    break;
  }
  case 'install': {
    const host = option(args, '--host') || 'claude';
    const remove = !!flag(args, '--remove');
    if (host !== 'claude' && host !== 'codex') {
      process.stderr.write('Unknown host\n');
      process.exitCode = 2;
      break;
    }
    if (host === 'codex') {
      const global = !!flag(args, '--global');
      const self = fileURLToPath(import.meta.url);
      const bin = option(args, '--bin');
      try {
        if (!remove && !bin && self.includes(path.sep + '_npx' + path.sep)) throw new Error('Install a persistent copy of the-vault before wiring hooks.');
        const project = process.cwd();
        const vault = remove ? null : need();
        const r = configureCodexHooks(project, bin || vaultCommand(self), { global, remove });
        if (vault) {
          recordRoot(vault.root);
          if (!vault.config.session_knowledge.exclude) activation(vault.root, vault.config);
        }
        process.stdout.write((remove ? (r.changed ? 'Codex hooks removed from ' : 'No Codex hooks at ') : 'Codex hooks configured in ') + r.file + '\n');
        if (!remove) {
          const d = inspectCodexHooks(project);
          if (d.duplicate.length || d.inline || d.plugins) process.stderr.write('Possible duplicate Codex wiring. Check global, project, inline and active plugin hooks in /hooks.\n');
          process.stdout.write('Open /hooks in the target Codex project and review and trust the configured hooks.\n');
        }
      } catch (e) {
        process.stderr.write(e.message + '\n');
        process.exitCode = 2;
      }
      break;
    }
    if (remove) {
      const r = removeGlobalHooks(os.homedir());
      process.stdout.write(r.removed ? `hooks removed from ${r.file}\n` : `no the-vault hooks in ${r.file}\n`);
      break;
    }
    const global = !!flag(args, '--global');
    const self = fileURLToPath(import.meta.url);
    let bin = option(args, '--bin');
    if (!bin && self.includes(`${path.sep}_npx${path.sep}`)) {
      process.stderr.write('this copy lives in the npx cache and will disappear. Install it first (npm i -g the-vault) and run `the-vault install`, or pass --bin "<command>".\n');
      process.exit(2);
    }
    bin = bin || vaultCommand(self);
    const { root } = need();
    if (global) {
      const before = (() => { try { return fs.readFileSync(pointerFile(), 'utf8').trim(); } catch { return ''; } })();
      recordRoot(root);
      const r = installGlobalHooks(root, bin, os.homedir());
      process.stdout.write(`hooks written to ${r.file}: every project's sessions now use ${root}\n`);
      if (r.removedLocal) process.stdout.write('removed the same hooks from the vault\'s own .claude/settings.json so none run twice\n');
      if (before && path.resolve(before) !== path.resolve(root)) process.stdout.write(`the default vault was ${before}; it is now this one\n`);
      process.stdout.write('undo: the-vault install --remove\n');
      break;
    }
    const file = installHooks(root, bin);
    process.stdout.write(`hooks written to ${file} (only sessions started inside the vault get them; for every project: the-vault install --global)\n`);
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
