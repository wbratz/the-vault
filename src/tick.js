import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './config.js';
import { acquireLock, CadenceBusy } from './lock.js';
import { gitSync } from './gitsync.js';
import { runLearn, sinceFloor, summaryLine as learnLine, parseFile, HOME as SESSION_HOME } from './learn.js';
import { runIntegrate, summaryLine as integrateLine } from './integrate.js';
import { routeInbox, listStaged } from './inbox.js';
import { mineLessons, drainLessons, appendPending, sessionLessonLine, readQueue } from './lessons.js';
import { promoteRules } from './promote.js';
import { autotag } from './tags.js';
import { runCohesion, summaryLine as cohesionLine } from './cohesion.js';
import { projectsDir, privateFile } from './recent.js';
import { listTranscripts, kindOf, readPrivate, INTERACTIVE } from './transcripts.js';

/**
 * One cadence run: the automatic loop. Under one lock, in order:
 *   learn         finished sessions -> raw/session-knowledge (verified items)
 *   lessons-mine  user corrections in recent sessions -> lessons/pending.md (no model)
 *   route         inbox/ -> raw/<category>/
 *   integrate     new raw sources -> facts placed on wiki pages
 *   lessons-drain pending corrections -> proposals in proposed.md
 *   hot           refresh the "recently learned" block in hot.md
 *   git           commit (and push if configured) the knowledge files
 * A step that throws is recorded and the run goes on: one bad step must not cost the vault the rest. The result is
 * stamped in .the-vault/state.json and appended to log.md. A second run while one is going exits quietly.
 */

const BEGIN = '<!-- vault:recent:begin -->';
const END = '<!-- vault:recent:end -->';

const stateFile = (root) => path.join(stateDir(root), 'state.json');

function readJson(f) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return {};
  }
}

/** Interactive, in-scope transcripts touched in the last `days` days (what the lessons miner reads). */
export function recentTranscripts(root, config, { days = 7, env = process.env, now = Date.now() } = {}) {
  const sk = config.session_knowledge;
  const priv = readPrivate(privateFile(env));
  const floor = sinceFloor(root, config, { now });
  const out = [];
  for (const [sid, file, mtime] of listTranscripts(projectsDir(env))) {
    if (priv.has(sid) || mtime < now - days * 86400000 || new Date(mtime).toISOString().slice(0, 10) < floor) continue;
    try {
      const { entry, teammate, cwd } = kindOf(file);
      if (!INTERACTIVE.has(entry) || teammate) continue;
      if (sk.repos.length && !(cwd && sk.repos.some((r) => cwd === r || cwd.startsWith(path.resolve(r) + path.sep)))) continue;
      out.push(file);
    } catch {
      /* one odd file must not stop the step */
    }
  }
  return out;
}

/** The block of hot.md that other sessions read first: what was just learned, staged and queued. Replaced whole each run. */
export function refreshHot(root, config, { now = new Date(), limit = 8 } = {}) {
  const lines = [];
  const home = path.join(root, config.dirs.raw, SESSION_HOME);
  let files = [];
  try {
    files = fs.readdirSync(home).filter((f) => f.endsWith('.md')).map((f) => [f, fs.statSync(path.join(home, f)).mtimeMs]).sort((a, b) => b[1] - a[1]);
  } catch {
    /* none yet */
  }
  const learned = [];
  for (const [f] of files.slice(0, 3)) {
    for (const it of parseFile(fs.readFileSync(path.join(home, f), 'utf8'))) if (it.statement) learned.push(`- ${it.statement}${it.date ? ` (${it.date})` : ''}`);
  }
  if (learned.length) lines.push('Recently learned from sessions (not yet reviewed):', ...learned.slice(0, limit));
  const staged = listStaged(root, config).slice(0, 5);
  if (staged.length) lines.push('', 'Staged, waiting to be routed:', ...staged.map((s) => `- ${s.title} (${s.path})`));
  let pending = 0;
  try {
    pending = readQueue(root, config).pendingCount;
  } catch {
    /* no queue */
  }
  if (pending) lines.push('', `${pending} lesson(s) queued from corrections; proposals go to proposed.md.`);
  const block = lines.length ? `${BEGIN}\n## Recent (maintained by the-vault, ${now.toISOString().slice(0, 10)})\n\n${lines.join('\n')}\n${END}` : `${BEGIN}\n${END}`;
  const file = path.join(root, 'hot.md');
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Hot\n';
  const rx = new RegExp(`${BEGIN}[\\s\\S]*?${END}`);
  let next = rx.test(prev) ? prev.replace(rx, () => block) : prev.replace(/\n*$/, '\n\n') + block + '\n';
  if (!lines.length) next = next.replace(rx, '').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
  if (next !== prev) fs.writeFileSync(file, next);
  return { lines: lines.length, changed: next !== prev };
}

/**
 * @param {string} root @param {any} config
 * @param {{runner?: Function, now?: Date, env?: NodeJS.ProcessEnv, dryRun?: boolean, label?: string, noGit?: boolean, steps?: string[]}} [opts]
 */
export function tick(root, config, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || new Date();
  const stamp = now.toISOString().slice(0, 10);
  const want = (s) => !opts.steps || opts.steps.includes(s);
  let release;
  try {
    release = acquireLock(root, opts.label || 'tick');
  } catch (e) {
    if (e instanceof CadenceBusy) return { busy: true, holder: e.message, steps: [], ok: true };
    throw e;
  }
  const steps = [];
  let summary = '';
  const run = (name, fn) => {
    if (!want(name)) return;
    try {
      const r = fn();
      steps.push({ name, ok: !(r && (r.all_failed || (r.errors && r.errors.length && r.all_failed))), line: r && r.line ? r.line : '', errors: (r && r.errors) || [] });
    } catch (e) {
      steps.push({ name, ok: false, line: `failed: ${e.message}`, errors: [e.message] });
    }
  };
  try {
    const common = { runner: opts.runner, env };
    run('learn', () => {
      const r = runLearn(root, config, { ...common, dryRun: opts.dryRun, now: now.getTime() });
      return { ...r, line: learnLine(r) };
    });
    run('lessons-mine', () => {
      if (config.lessons.exclude) return { line: 'off (lessons.exclude)' };
      const r = mineLessons(root, config, { files: recentTranscripts(root, config, { env, now: now.getTime() }), now, dryRun: opts.dryRun, env });
      return { line: `sessions=${r.sessions} signals=${r.signals} added=${r.added}` };
    });
    run('route', () => {
      const r = routeInbox(root, config, { runner: opts.runner, dryRun: opts.dryRun, now });
      return { line: `scanned=${r.scanned} routed=${r.routed} needs_review=${r.needsReview} skipped=${r.skipped}` };
    });
    run('integrate', () => {
      const lessons = [];
      const r = runIntegrate(root, config, { ...common, dryRun: opts.dryRun, now, onLesson: (l) => lessons.push(sessionLessonLine(l.scope, l.sid, l.rule, l.why, l.source, l.line)) });
      if (lessons.length && !opts.dryRun) appendPending(root, config, lessons, now);
      return { ...r, line: integrateLine(r) };
    });
    run('lessons-drain', () => {
      if (config.lessons.exclude || opts.dryRun) return { line: opts.dryRun ? 'dry run' : 'off (lessons.exclude)' };
      const r = drainLessons(root, config, { runner: opts.runner, now });
      return { errors: r.errors, all_failed: r.batches > 0 && r.errors.length >= r.batches, line: `batches=${r.batches} proposals=${r.proposals} duplicates=${r.duplicates} noise=${r.noise} errors=${r.errors.length}` };
    });
    run('tags', () => {
      if (opts.dryRun) return { line: 'dry run' };
      const r = autotag(root, config, { runner: opts.runner, now });
      return { errors: r.errors, all_failed: r.calls > 0 && r.errors.length >= r.calls, line: `untagged=${r.considered} tagged=${r.tagged.length} new_terms=${r.terms.length}` };
    });
    run('cohesion', () => {
      if (opts.dryRun) return { line: 'dry run' };
      const r = runCohesion(root, config, { runner: opts.runner, now });
      return { errors: r.errors, all_failed: r.checked > 0 && r.errors.length >= r.checked, line: cohesionLine(r) };
    });
    run('rules', () => {
      if (opts.dryRun) return { line: 'dry run' };
      const r = promoteRules(root, config, { runner: opts.runner, now });
      return { errors: r.errors, all_failed: r.calls > 0 && r.errors.length >= r.calls, line: `considered=${r.considered} promoted=${r.promoted.length} held=${r.held.length} refused=${r.refused.length}` };
    });
    run('hot', () => {
      if (opts.dryRun) return { line: 'dry run' };
      const r = refreshHot(root, config, { now });
      return { line: `lines=${r.lines}${r.changed ? ' (updated)' : ''}` };
    });
  const ok = steps.every((s) => s.ok);
  summary = steps.map((s) => `${s.name}: ${s.line}`).join('\n');
  if (!opts.dryRun) {
    const f = stateFile(root);
    const st = readJson(f);
    st.tick = { at: now.toISOString(), ok, summary: steps.map((s) => `${s.name}${s.ok ? '' : ' FAILED'}`).join(', '), steps: steps.map(({ name, ok: o, line, errors }) => ({ name, ok: o, line, errors: errors.slice(0, 5) })) };
    fs.writeFileSync(f, JSON.stringify(st, null, 1));
    const log = path.join(root, 'log.md');
    const entry = `\n## [${stamp}] tick${ok ? '' : ' (with failures)'}\n${steps.map((s) => `- ${s.name}: ${s.line}`).join('\n')}\n${steps.flatMap((s) => s.errors.map((e) => `- error in ${s.name}: ${e}`)).slice(0, 10).join('\n')}`.replace(/\n+$/, '\n');
    fs.appendFileSync(log, fs.existsSync(log) ? entry : `# Log\n${entry}`);
  }

    run('git', () => {
      if (opts.dryRun || opts.noGit || config.git.commit === false) return { line: 'off' };
      const r = gitSync(root, config, { message: `the-vault: tick ${stamp}`, env });
      return { line: `${r.note || (r.committed ? `committed ${r.files} file(s)` : 'nothing to commit')}${r.pushed ? ', pushed' : ''}${r.skipped.length ? `, ${r.skipped.length} too big to commit` : ''}` };
    });
    if (!opts.dryRun) {
      const f = stateFile(root);
      const st = readJson(f);
      const g = steps.find((x) => x.name === 'git');
      if (g) {
        st.tick.steps.push({ name: 'git', ok: g.ok, line: g.line, errors: g.errors.slice(0, 5) });
        if (!g.ok) {
          st.tick.ok = false;
          st.tick.summary += ', git FAILED';
        }
        fs.writeFileSync(f, JSON.stringify(st, null, 1));
      }
    }
  } finally {
    release();
  }
  return { busy: false, ok: steps.every((x) => x.ok), steps, summary };
}
