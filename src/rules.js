import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDir, stripQuoted } from './triggers.js';

/**
 * Standing rules: things the person had to tell the agent more than once, kept as a small register and shown at
 * the moment they apply. A rule is `{id, text, when, evidence, source, added}`. `when` is one of:
 *   {session: true}      shown with the first prompt of a session (and again after a compaction)
 *   {prompt: "<regex>"}  shown when the person's message matches (pasted blocks ignored)
 *   {command: "<regex>"} shown with the result of a Bash command that matches, after it ran (quoted text and heredocs ignored)
 * Each rule is shown at most once per session, at most `max_per_event` per event. A prompt the session already
 * had, word for word, matches nothing (a /loop tick re-sends its prompt). Every showing is logged.
 */

export const rulesFile = (root, config) => path.join(root, config.dirs.rules || 'rules', 'rules.json');

/** @typedef {{id: string, text: string, when: {session?: boolean, prompt?: string, command?: string}, evidence?: string[], source?: string, added?: string, off?: boolean}} Rule */

/** @returns {Rule[]} */
export function loadRules(root, config) {
  try {
    const j = JSON.parse(fs.readFileSync(rulesFile(root, config), 'utf8'));
    return (Array.isArray(j) ? j : j.rules || []).filter((r) => r && r.id && r.text && r.when && !r.off);
  } catch {
    return [];
  }
}

function saveRules(root, config, rules) {
  const f = rulesFile(root, config);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ rules }, null, 2) + '\n');
}

const allRules = (root, config) => {
  try {
    const j = JSON.parse(fs.readFileSync(rulesFile(root, config), 'utf8'));
    return Array.isArray(j) ? j : j.rules || [];
  } catch {
    return [];
  }
};

/** @param {string} when */
export function checkWhen(when) {
  if (!when || typeof when !== 'object') return 'a rule needs `when`';
  const keys = ['session', 'prompt', 'command'].filter((k) => when[k]);
  if (keys.length !== 1) return '`when` takes exactly one of session, prompt, command';
  for (const k of ['prompt', 'command']) {
    if (when[k]) {
      try {
        new RegExp(when[k], 'i');
      } catch (e) {
        return `invalid regex in when.${k}: ${e.message}`;
      }
    }
  }
  return null;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'rule';

/**
 * Add a rule. A duplicate (same text) is not added twice.
 * @param {string} root @param {any} config
 * @param {{text: string, when: Rule['when'], evidence?: string[], source?: string, now?: Date}} o
 * @returns {Rule}
 */
export function addRule(root, config, o) {
  const bad = checkWhen(o.when);
  if (bad) throw new Error(bad);
  const text = String(o.text).replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('a rule needs text');
  const rules = allRules(root, config);
  const dup = rules.find((r) => r.text.toLowerCase() === text.toLowerCase());
  if (dup) return dup;
  let id = slug(text);
  while (rules.some((r) => r.id === id)) id += '-2';
  const rule = { id, text, when: o.when, evidence: o.evidence || [], source: o.source || 'manual', added: (o.now || new Date()).toISOString().slice(0, 10) };
  rules.push(rule);
  saveRules(root, config, rules);
  return rule;
}

export function removeRule(root, config, id) {
  const rules = allRules(root, config);
  const next = rules.filter((r) => r.id !== id);
  if (next.length === rules.length) return false;
  saveRules(root, config, next);
  return true;
}

// ----------------------------------------------------------------------------- delivery

const off = (env) => env.VAULT_RULES === 'off' || fs.existsSync(path.join(stateDir(env), 'rules-off'));

function sessionFile(sessionId, env) {
  return path.join(stateDir(env), `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.rules.json`);
}

function readSession(sessionId, env) {
  try {
    return JSON.parse(fs.readFileSync(sessionFile(sessionId, env), 'utf8'));
  } catch {
    return { shown: [], prompts: [], started: false };
  }
}

function writeSession(sessionId, st, env) {
  fs.mkdirSync(stateDir(env), { recursive: true });
  fs.writeFileSync(sessionFile(sessionId, env), JSON.stringify(st));
}

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

function logFires(env, sessionId, event, rules) {
  try {
    const lines = rules.map((r) => JSON.stringify({ ts: new Date().toISOString(), session: sessionId, event, rule: r.id })).join('\n');
    fs.mkdirSync(stateDir(env), { recursive: true });
    fs.appendFileSync(path.join(stateDir(env), 'rule-fires.jsonl'), lines + '\n');
  } catch {
    /* a log failure never blocks */
  }
}

function render(chosen, held) {
  const lines = ['Standing rules (the-vault): you were told each of these in past sessions. Apply them now, unasked.', ...chosen.map((r) => `- ${r.text}`)];
  if (held) lines.push(`(${held} more match; they show at the next matching event.)`);
  return lines.join('\n');
}

function pick(root, config, env, sessionId, event, matches) {
  const st = readSession(sessionId, env);
  const fresh = matches.filter((r) => !st.shown.includes(r.id));
  if (!fresh.length) return { text: null, st };
  const max = Number((config.rules && config.rules.max_per_event) || 6);
  const chosen = fresh.slice(0, max);
  st.shown.push(...chosen.map((r) => r.id));
  writeSession(sessionId, st, env);
  logFires(env, sessionId, event, chosen);
  return { text: render(chosen, fresh.length - chosen.length), st };
}

/** A message the person typed, without pasted blocks and harness wrappers. */
function typed(prompt) {
  return String(prompt || '')
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, ' ')
    .replace(/<(system-reminder|task-notification|teammate-message)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .trim();
}

/**
 * Rules for a typed prompt (UserPromptSubmit). The first prompt of a session also gets the `session` rules.
 * @returns {string | null}
 */
export function rulesForPrompt(input, root, config, env = process.env) {
  if (off(env) || (config.rules && config.rules.exclude)) return null;
  const text = typed(input.prompt);
  if (!text || /^<|^\[SYSTEM|^\/[\w:.-]+\s*$/.test(text)) return null;
  const sid = input.session_id || 'no-session';
  const st = readSession(sid, env);
  const h = hash(text);
  if (text.length >= 40 && st.prompts.includes(h)) return null; // the same message again: a /loop tick
  st.prompts = [...st.prompts.slice(-50), h];
  const first = !st.started;
  st.started = true;
  writeSession(sid, st, env);
  const matches = loadRules(root, config).filter((r) => (r.when.session && first) || (r.when.prompt && new RegExp(r.when.prompt, 'i').test(text.slice(0, 2000))));
  return pick(root, config, env, sid, 'prompt', matches).text;
}

/** Rules for a Bash command about to run (PreToolUse). @returns {string | null} */
export function rulesForCommand(input, root, config, env = process.env) {
  if (off(env) || (config.rules && config.rules.exclude)) return null;
  if (input.tool_name !== 'Bash') return null;
  const cmd = stripQuoted(input.tool_input && input.tool_input.command);
  if (!cmd.trim()) return null;
  const matches = loadRules(root, config).filter((r) => r.when.command && new RegExp(r.when.command, 'i').test(cmd));
  return matches.length ? pick(root, config, env, input.session_id || 'no-session', 'command', matches).text : null;
}

/** After a compaction the session lost the rules it was shown: let them show again. */
export function resetShown(input, env = process.env) {
  const sid = input.session_id || 'no-session';
  const st = readSession(sid, env);
  st.shown = [];
  st.started = false;
  writeSession(sid, st, env);
}

// ----------------------------------------------------------------------------- report

/** Per rule: how often it was shown, and whether the same correction came back after it was added. */
export function rulesReport(root, config, env = process.env) {
  const fires = new Map();
  const sessions = new Map();
  try {
    for (const l of fs.readFileSync(path.join(stateDir(env), 'rule-fires.jsonl'), 'utf8').split('\n')) {
      if (!l) continue;
      const j = JSON.parse(l);
      fires.set(j.rule, (fires.get(j.rule) || 0) + 1);
      if (!sessions.has(j.rule)) sessions.set(j.rule, new Set());
      sessions.get(j.rule).add(j.session);
    }
  } catch {
    /* no log yet */
  }
  return loadRules(root, config).map((r) => ({ id: r.id, source: r.source, added: r.added, shown: fires.get(r.id) || 0, sessions: (sessions.get(r.id) || new Set()).size, text: r.text }));
}
