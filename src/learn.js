import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectsDir, privateFile, summarize } from './recent.js';

export const SUBDIR = 'session-knowledge';
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const CHUNK_CHARS = 120000;
const USER_TURN_CHARS = 6000;
const CLAUDE_TURN_CHARS = 2500;
const MAX_CHUNKS = 8;
const SETTLED_HOURS = 6;
const SETTLED_MIN_PROMPTS = 4;
const QUOTE_MIN = 12;
const TYPES = ['decision', 'convention', 'gotcha', 'environment', 'procedure', 'fact'];
const NOT_PROMPT = ['<task-notification', '<bash-input', '<bash-stdout', '<bash-stderr', '<local-command', '[Request interrupted'];

export const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: TYPES },
          statement: { type: 'string' },
          why: { type: 'string' },
          said_by: { type: 'string', enum: ['you', 'claude'] },
          turn: { type: 'integer' },
          quote: { type: 'string' },
          in_code: { type: 'boolean' },
          superseded_by_turn: { type: ['integer', 'null'] },
          superseded_quote: { type: ['string', 'null'] },
        },
        required: ['type', 'statement', 'why', 'said_by', 'turn', 'quote', 'in_code'],
      },
    },
  },
  required: ['items'],
};

/** @typedef {{n: number, who: 'you'|'claude', at: string|null, text: string}} Turn */

function textOf(e) {
  const c = e.message && e.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

/** Harness wrappers out; the user's own words, pasted threads included, stay. */
function plain(text) {
  return String(text)
    .replace(/<(system-reminder|command-message|command-args|local-command-stdout|local-command-caveat)[^>]*>[\s\S]*?<\/\1[^>]*>/g, ' ')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .trim();
}

/**
 * Every typed prompt and every assistant text block of a transcript, oldest first, numbered from 1.
 * Tool calls and tool results are not turns. A long prompt repeated word for word (a /loop tick) counts once.
 * @param {string} file
 */
export function readTurns(file) {
  const size = fs.statSync(file).size;
  if (size > MAX_FILE_BYTES) throw new Error(`transcript is ${Math.round(size / 1048576)} MB, over the ${MAX_FILE_BYTES / 1048576} MB limit`);
  /** @type {Turn[]} */
  const turns = [];
  const seen = new Set();
  let cwd = null;
  let branch = null;
  let title = null;
  let entry = null;
  let teammate = false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.cwd) cwd = e.cwd;
    if (e.gitBranch) branch = e.gitBranch;
    if (e.entrypoint && !entry) entry = e.entrypoint;
    if (e.agentName) teammate = true;
    if (e.type === 'ai-title') title = e.aiTitle || e.title || title;
    if (e.type === 'user' && !e.isMeta && !e.isCompactSummary) {
      const raw = textOf(e).trimStart();
      if (!raw || NOT_PROMPT.some((p) => raw.startsWith(p))) continue;
      if (/^(\/loop\b|<<autonomous-loop)/.test(raw) || /^\/[\w:.-]+\s*$/.test(raw)) continue;
      if (raw.length >= 40 && seen.has(raw)) continue;
      seen.add(raw);
      const text = plain(raw);
      if (text) turns.push({ n: turns.length + 1, who: 'you', at: e.timestamp || null, text });
    } else if (e.type === 'assistant') {
      const text = plain(textOf(e));
      if (text) turns.push({ n: turns.length + 1, who: 'claude', at: e.timestamp || null, text });
    }
  }
  return { turns, meta: { sessionId: path.basename(file, '.jsonl'), cwd, repo: cwd ? path.basename(cwd) : null, branch, title, entry, teammate } };
}

/** What the model is shown for a turn. Quotes are checked against this text, not the full one. */
function shown(t) {
  const cap = t.who === 'you' ? USER_TURN_CHARS : CLAUDE_TURN_CHARS;
  return t.text.length <= cap ? t.text : t.text.slice(0, cap) + ' [cut]';
}

/** @param {Turn[]} turns turns to read, in order @returns {Turn[][]} */
export function chunk(turns, size = CHUNK_CHARS) {
  const out = [];
  let cur = [];
  let len = 0;
  for (const t of turns) {
    const l = shown(t).length + 12;
    if (cur.length && len + l > size) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(t);
    len += l;
  }
  if (cur.length) out.push(cur);
  return out;
}

export function buildPrompt(turns) {
  const body = turns.map((t) => `[T${t.n} ${t.who}] ${shown(t)}`).join('\n\n');
  return `You read one working session between a developer ("you") and a coding agent ("claude"). Pull out the knowledge a future session would need and could not get from the code or git history. Return JSON only.

Keep an item only if all of these hold:
- It is one of: decision (a choice the developer made, with the reason), convention (how work is done here), gotcha (something that failed or surprised, and the cause), environment (how to run, reach or configure something), procedure (steps that worked), fact (a lasting fact about the system).
- It has a reason: why it is so. No reason, no item.
- It would still be true next month. Skip status ("is paused", "PR is open"), commit hashes, and anything the code, the diff or git history already tells a reader. Set in_code to true if you are unsure whether the diff already says it.
- It is stated in the session, not guessed. quote must be copied word for word from the one turn you cite, from the speaker you name (said_by). A decision needs a quote from "you".
- If a later turn in this session changed or reversed the item, set superseded_by_turn and superseded_quote (word for word from that later turn).

Fewer, better items beat many. Return {"items": []} if nothing qualifies. statement is one sentence. why is one sentence. turn is the number after T.

Session:

${body}
`;
}

function envelope(stdout) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    const m = stdout.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('the extractor printed no JSON');
    j = JSON.parse(m[0]);
  }
  if (j && Array.isArray(j.items)) return j;
  if (j && j.structured_output && Array.isArray(j.structured_output.items)) return j.structured_output;
  if (j && typeof j.result === 'string') {
    const m = j.result.match(/\{[\s\S]*\}/);
    if (m) {
      const r = JSON.parse(m[0]);
      if (Array.isArray(r.items)) return r;
    }
  }
  if (j && j.is_error) throw new Error(`extractor error: ${String(j.result || '').slice(0, 200)}`);
  throw new Error('the extractor returned JSON without an items list');
}

/**
 * Run the extractor on one prompt. `VAULT_LEARN_CMD` replaces `claude -p`: an executable that reads
 * the prompt on stdin and prints JSON `{"items": [...]}`.
 * @param {string} prompt @param {NodeJS.ProcessEnv} [env] @returns {{items: any[]}}
 */
export function runClaude(prompt, env = process.env) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'the-vault-learn-'));
  const base = { ...env, VAULT_OFF: '1', CLAUDE_NO_VAULT: '1' };
  try {
    let r;
    if (env.VAULT_LEARN_CMD) {
      r = spawnSync(env.VAULT_LEARN_CMD, [], { input: prompt, encoding: 'utf8', cwd, env: base, maxBuffer: 64 * 1024 * 1024, timeout: 600000 });
    } else {
      const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA), '--tools', '', '--no-session-persistence', '--disable-slash-commands', '--setting-sources', ''];
      if (env.VAULT_LEARN_MODEL) args.push('--model', env.VAULT_LEARN_MODEL);
      r = spawnSync('claude', args, { input: prompt, encoding: 'utf8', cwd, env: base, maxBuffer: 64 * 1024 * 1024, timeout: 600000 });
    }
    if (r.error) throw new Error(`could not run the extractor: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`extractor exited ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 300)}`);
    return envelope(r.stdout);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const norm = (s) =>
  String(s)
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const SHA = /\b[0-9a-f]{7,40}\b/;
const STATUS = /\b(is|are|was|were) (currently |now )?(paused|blocked|in progress|pending|open|merged|waiting)\b|\bright now\b|\btodo\b/i;

/**
 * Keep only items code can stand behind. Returns kept items and why the rest were dropped.
 * @param {any[]} items @param {Turn[]} turns every turn of the session
 */
export function verify(items, turns) {
  const byN = new Map(turns.map((t) => [t.n, t]));
  const kept = [];
  const dropped = [];
  const drop = (reason, item) => dropped.push({ reason, statement: String(item && item.statement || '') });
  for (const it of items) {
    if (!it || !TYPES.includes(it.type)) { drop('unknown type', it); continue; }
    const statement = String(it.statement || '').trim();
    const why = String(it.why || '').trim();
    const quote = String(it.quote || '').trim();
    if (!statement) { drop('no statement', it); continue; }
    if (!why) { drop('no reason', it); continue; }
    if (it.in_code) { drop('the code or diff already says it', it); continue; }
    if (SHA.test(statement) || STATUS.test(statement)) { drop('status, not knowledge', it); continue; }
    const who = it.said_by === 'claude' ? 'claude' : 'you';
    if (it.type === 'decision' && who !== 'you') { drop('a decision needs the developer\'s words', it); continue; }
    if (quote.length < QUOTE_MIN) { drop('quote missing or too short', it); continue; }
    const q = norm(quote);
    let turn = byN.get(it.turn);
    if (!turn || turn.who !== who || !norm(shown(turn)).includes(q)) {
      turn = turns.find((t) => t.who === who && norm(shown(t)).includes(q));
    }
    if (!turn) { drop('quote not found in that speaker\'s words', it); continue; }
    if (it.superseded_by_turn != null && it.superseded_quote) {
      const later = byN.get(it.superseded_by_turn);
      if (later && later.n > turn.n && norm(shown(later)).includes(norm(it.superseded_quote))) { drop('changed later in the session', it); continue; }
    }
    kept.push({ type: it.type, statement, why, said_by: who, turn: turn.n, at: turn.at, quote });
  }
  // The same point made twice: keep the latest.
  const latest = new Map();
  for (const k of kept) {
    const key = norm(k.statement).replace(/[^a-z0-9]+/g, ' ').trim();
    const prev = latest.get(key);
    if (prev) dropped.push({ reason: 'said twice (kept the later one)', statement: prev.statement });
    if (!prev || k.turn >= prev.turn) latest.set(key, k);
  }
  return { kept: [...latest.values()].sort((a, b) => a.turn - b.turn), dropped };
}

const day = (iso) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : new Date().toISOString().slice(0, 10));

/** The markdown for one learned file. */
export function render(meta, kept, dropped, range, readOn) {
  const lines = [];
  const heading = meta.title || meta.repo || 'session';
  lines.push(`# Session knowledge: ${heading} (${day(kept[0] && kept[0].at)})`, '');
  const where = [meta.repo, meta.branch && meta.branch !== 'HEAD' ? meta.branch : null].filter(Boolean).join(' @ ');
  lines.push(`Session ${meta.sessionId}${where ? ` · ${where}` : ''} · turns ${range[0]}–${range[1]} · read ${readOn} by \`the-vault learn\``);
  const why = {};
  for (const d of dropped) why[d.reason] = (why[d.reason] || 0) + 1;
  const dtxt = Object.entries(why).map(([r, n]) => `${n} ${r}`).join('; ');
  lines.push(`Kept ${kept.length}${dropped.length ? `; dropped ${dropped.length} (${dtxt})` : ''}. Every quote below was found word for word in the turn it names.`, '');
  for (const k of kept) {
    lines.push(`## ${k.type}: ${k.statement}`, '', `Why: ${k.why}`, '', `${k.said_by === 'you' ? 'You' : 'Claude'}, turn ${k.turn}: "${k.quote}" [said: ${k.said_by === 'you' ? 'you' : 'claude'}, ${day(k.at)}]`, '');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

function statePath(root) {
  return path.join(root, '.the-vault', 'learned.json');
}
function readState(root) {
  try {
    return JSON.parse(fs.readFileSync(statePath(root), 'utf8'));
  } catch {
    return { sessions: {} };
  }
}
function writeState(root, st) {
  fs.mkdirSync(path.dirname(statePath(root)), { recursive: true });
  fs.writeFileSync(statePath(root), JSON.stringify(st, null, 2) + '\n');
}

function readPrivate(file) {
  try {
    return new Set(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
  } catch {
    return new Set();
  }
}

/** All transcript files, as [sessionId, path, mtimeMs]. */
function allTranscripts(dir, only) {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (only && d !== only) continue;
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, d));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const p = path.join(dir, d, n);
      try {
        out.push([n.slice(0, -6), p, fs.statSync(p).mtimeMs]);
      } catch {
        /* vanished */
      }
    }
  }
  return out;
}

/** Is this session's working directory the vault, inside it, or the project that holds it? */
function inScope(cwd, root) {
  if (!cwd) return false;
  const a = path.resolve(cwd);
  const b = path.resolve(root);
  const within = (x, y) => x === y || x.startsWith(y + path.sep);
  return within(a, b) || within(b, a);
}

/**
 * Pick the sessions to read.
 * @param {{session?: string, settled?: boolean, last?: boolean, anyRepo?: boolean, days?: number, exclude?: string}} sel
 */
export function pick(root, sel, env = process.env, dir = projectsDir(env), now = Date.now()) {
  const priv = readPrivate(privateFile(env));
  const files = allTranscripts(dir);
  if (sel.session) {
    const hits = files.filter(([id]) => id === sel.session || id.startsWith(sel.session));
    if (!hits.length) throw new Error(`no session starting with "${sel.session}" in ${dir}`);
    if (hits.length > 1) throw new Error(`"${sel.session}" matches ${hits.length} sessions; give more of the id`);
    if (priv.has(hits[0][0])) throw new Error(`session ${hits[0][0]} is listed in private-sessions.txt`);
    return [hits[0]];
  }
  const days = sel.days ?? 7;
  const out = [];
  for (const f of files.sort((a, b) => b[2] - a[2])) {
    const [id, p, mtime] = f;
    if (priv.has(id) || id === sel.exclude) continue;
    if (mtime < now - days * 86400000) break;
    if (sel.settled && now - mtime < SETTLED_HOURS * 3600000) continue;
    let s;
    try {
      s = summarize(p);
    } catch {
      continue;
    }
    if (!s) continue;
    if (!sel.anyRepo && !inScope(s.cwd, root)) continue;
    if (sel.last) return [f];
    out.push(f);
  }
  return out;
}

/**
 * Read one session's new turns, extract, verify, and write a raw file.
 * @param {string} root @param {any} config @param {string} file
 * @param {{dryRun?: boolean, runner?: (prompt: string) => {items: any[]}, maxChunks?: number, env?: NodeJS.ProcessEnv, now?: Date, minPrompts?: number}} [opts]
 */
export function learnSession(root, config, file, opts = {}) {
  const env = opts.env || process.env;
  const runner = opts.runner || ((p) => runClaude(p, env));
  const maxChunks = opts.maxChunks ?? (Number(env.VAULT_LEARN_MAX_CHUNKS) || MAX_CHUNKS);
  const { turns, meta } = readTurns(file);
  const id = meta.sessionId;
  if (meta.teammate) return { id, skipped: 'a teammate session' };
  if (meta.entry && !['cli', 'claude-desktop'].includes(meta.entry)) return { id, skipped: 'a headless session' };
  const st = readState(root);
  const from = (st.sessions[id] && st.sessions[id].turns) || 0;
  const fresh = turns.filter((t) => t.n > from);
  const typed = fresh.filter((t) => t.who === 'you').length;
  if (!typed) return { id, skipped: from ? 'nothing new since it was last read' : 'no typed prompts' };
  if (opts.minPrompts && typed < opts.minPrompts) return { id, skipped: `only ${typed} typed prompts` };
  const chunks = chunk(fresh);
  const take = chunks.slice(0, maxChunks);
  const last = take[take.length - 1];
  const upTo = last[last.length - 1].n;
  const plan = { id, repo: meta.repo, from: from + 1, upTo, total: turns.length, chunks: take.length, chunksTotal: chunks.length, chars: take.flat().reduce((a, t) => a + shown(t).length, 0) };
  if (opts.dryRun) return { ...plan, dryRun: true };
  const items = [];
  for (const c of take) items.push(...(runner(buildPrompt(c)).items || []));
  const { kept, dropped } = verify(items, fresh);
  const done = upTo >= turns[turns.length - 1].n;
  const readOn = (opts.now || new Date()).toISOString().slice(0, 10);
  let rel = null;
  if (kept.length) {
    const dir = path.join(root, config.dirs.raw, SUBDIR);
    fs.mkdirSync(dir, { recursive: true });
    const stem = `${day(kept[0].at)}-${id.slice(0, 8)}`;
    let name = `${stem}.md`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${stem}-${i}.md`;
    fs.writeFileSync(path.join(dir, name), render(meta, kept, dropped, [from + 1, upTo], readOn), { flag: 'wx' });
    rel = `${config.dirs.raw}/${SUBDIR}/${name}`;
    const logFile = path.join(root, 'log.md');
    const entry = `\n## [${readOn}] learn: session ${id.slice(0, 8)}\nKept ${kept.length} of ${items.length} extracted items from turns ${from + 1}–${upTo} into ${rel}.\n`;
    fs.appendFileSync(logFile, fs.existsSync(logFile) ? entry : `# Log\n${entry}`);
  }
  st.sessions[id] = { turns: upTo, done, at: readOn, file: rel || (st.sessions[id] && st.sessions[id].file) || null };
  writeState(root, st);
  return { ...plan, kept: kept.length, dropped: dropped.length, extracted: items.length, file: rel, done };
}
