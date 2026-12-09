import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INTERACTIVE = new Set(['cli', 'claude-desktop']);
const KIND_BYTES = 64 * 1024;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1536 * 1024;
const BACK_BYTES = 16 * 1024 * 1024;
const PROMPT_CHARS = 220;
const REPLY_CHARS = 400;
const TICK_MIN_CHARS = 40;
const NOT_PROMPT = ['<task-notification', '<bash-input', '<bash-stdout', '<bash-stderr', '<local-command', '[Request interrupted'];

/** @typedef {{sessionId: string, cwd: string|null, repo: string|null, branch: string|null, title: string|null, lastPromptAt: string, prompts: string[], firstPrompt: string|null, lastReply: string|null}} Recent */

/** Where Claude Code keeps transcripts. `VAULT_PROJECTS_DIR` overrides it. @param {NodeJS.ProcessEnv} env */
export function projectsDir(env = process.env) {
  if (env.VAULT_PROJECTS_DIR) return env.VAULT_PROJECTS_DIR;
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

/** Session ids listed in this file are never shown. One id per line, `#` starts a comment. */
export function privateFile(env = process.env) {
  return env.VAULT_PRIVATE_SESSIONS || path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'private-sessions.txt');
}

function readPrivate(file) {
  try {
    return new Set(
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    );
  } catch {
    return new Set();
  }
}

/** The directory name Claude Code gives a working directory. @param {string} cwd */
export function encodeCwd(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** @param {string} text @param {number} limit one short line: harness tags dropped, pasted blocks named */
export function clean(text, limit) {
  let t = String(text)
    .replace(/<(system-reminder|command-message|command-args|local-command-stdout|local-command-caveat)[^>]*>[\s\S]*?<\/\1[^>]*>/g, ' ')
    .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, ' [pasted text] ')
    .replace(/<\/?[a-z][\w-]*[^>]*>/g, ' ');
  t = t.split(/\s+/).filter(Boolean).join(' ');
  return t.length <= limit ? t : t.slice(0, limit - 1).trimEnd() + '…';
}

function textOf(event) {
  const c = event.message && event.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
}

/** A message the user typed: not a tool result, harness meta message, or task notification. */
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary) return false;
  const t = textOf(e).trimStart();
  return !!t && !NOT_PROMPT.some((p) => t.startsWith(p));
}

function parse(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* a cut line at a window edge */
    }
  }
  return out;
}

function slice(buf, cutFirst, cutLast) {
  const lines = buf.toString('utf8').split('\n');
  return lines.slice(cutFirst ? 1 : 0, cutLast && lines.length ? -1 : undefined);
}

function readAt(fd, start, length) {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, start);
  return buf.subarray(0, n);
}

/** (entrypoint, isTeammate) from the first bytes, so headless transcripts cost one small read. */
function kind(fd) {
  const head = readAt(fd, 0, KIND_BYTES).toString('utf8');
  for (const line of head.split('\n')) {
    const m = line.match(/"entrypoint"\s*:\s*"([\w-]+)"/);
    if (m) return { entry: m[1], teammate: line.includes('"agentName"') };
  }
  return { entry: null, teammate: false };
}

/** Typed prompts oldest first. A long prompt already seen word for word (a /loop tick) does not count again. */
function promptsOf(events) {
  const seen = new Set();
  const out = [];
  for (const e of events) {
    if (!isPrompt(e) || !e.timestamp) continue;
    const raw = textOf(e).trim();
    const text = clean(raw, PROMPT_CHARS);
    if (!text || /^\/[\w:.-]+$/.test(text) || /^(\/loop\b|<<autonomous-loop)/.test(raw)) continue;
    if (raw.length >= TICK_MIN_CHARS && seen.has(raw)) continue;
    seen.add(raw);
    out.push([e.timestamp, text]);
  }
  return out;
}

/**
 * One session, or null when it is not an interactive, non-teammate session with a typed prompt.
 * Reads a head and a tail, never the whole file (transcripts reach tens of MB).
 * @param {string} file @returns {Recent|null}
 */
export function summarize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const { entry, teammate } = kind(fd);
    if (!INTERACTIVE.has(entry) || teammate) return null;
    const size = fs.fstatSync(fd).size;
    let head;
    let tail;
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      head = tail = slice(readAt(fd, 0, size), false, false);
    } else {
      head = slice(readAt(fd, 0, HEAD_BYTES), false, true);
      tail = slice(readAt(fd, size - TAIL_BYTES, TAIL_BYTES), true, false);
    }
    const events = parse(tail);
    let prompts = promptsOf(events);
    if (!prompts.length && head !== tail) {
      // One long agentic turn can bury the only prompt megabytes back: step back a window at a time.
      let end = size - TAIL_BYTES;
      while (!prompts.length && end > HEAD_BYTES && size - end < BACK_BYTES) {
        const start = Math.max(HEAD_BYTES, end - TAIL_BYTES);
        prompts = promptsOf(parse(slice(readAt(fd, start, end - start + 64 * 1024), true, true)));
        end = start;
      }
      if (!prompts.length) prompts = promptsOf(parse(head));
    }
    if (!prompts.length) return null;
    let cwd = null;
    let branch = null;
    let title = null;
    for (const e of events) {
      if (e.cwd) cwd = e.cwd;
      if (e.gitBranch) branch = e.gitBranch;
      if (e.type === 'ai-title') title = e.aiTitle || e.title || title;
    }
    let lastReply = null;
    for (let i = events.length - 1; i >= 0 && !lastReply; i--) {
      if (events[i].type === 'assistant') lastReply = clean(textOf(events[i]), REPLY_CHARS) || null;
    }
    let firstPrompt = null;
    if (head !== tail) {
      const hp = promptsOf(parse(head));
      if (hp.length && hp[0][1] !== prompts[0][1]) firstPrompt = hp[0][1];
    }
    return {
      sessionId: path.basename(file, '.jsonl'),
      cwd,
      repo: cwd ? path.basename(cwd) : null,
      branch,
      title,
      lastPromptAt: prompts[prompts.length - 1][0],
      prompts: prompts.slice(-3).map((p) => p[1]),
      firstPrompt,
      lastReply,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The `k` newest interactive sessions by the time the user last spoke, newest first.
 * Files are walked newest-modified first. A file's mtime is never earlier than its last prompt, so
 * once a file is older than the k-th newest prompt found, no later file can enter the list.
 * @param {{k?: number, days?: number, exclude?: string, scope?: 'all'|'repo', cwd?: string, env?: NodeJS.ProcessEnv, dir?: string}} [opts]
 * @returns {Recent[]}
 */
export function recent(opts = {}) {
  const env = opts.env || process.env;
  const k = opts.k ?? 5;
  const days = opts.days ?? 3;
  const root = opts.dir || projectsDir(env);
  const priv = readPrivate(privateFile(env));
  const cutoff = Date.now() - days * 86400000;
  const only = opts.scope === 'repo' && opts.cwd ? encodeCwd(opts.cwd) : null;
  const files = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return [];
  }
  for (const d of dirs) {
    if (only && d !== only) continue;
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, d));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const id = n.slice(0, -6);
      if (id === opts.exclude || priv.has(id)) continue;
      const p = path.join(root, d, n);
      try {
        const m = fs.statSync(p).mtimeMs;
        if (m >= cutoff) files.push([m, p]);
      } catch {
        /* vanished */
      }
    }
  }
  files.sort((a, b) => b[0] - a[0]);
  const found = [];
  for (const [mtime, p] of files) {
    if (found.length >= k) {
      const kth = found.map((r) => r.lastPromptAt).sort().reverse()[k - 1];
      if (new Date(mtime).toISOString() < kth) break;
    }
    try {
      const r = summarize(p);
      if (r) found.push(r);
    } catch {
      /* one odd transcript must not blank the answer */
    }
  }
  found.sort((a, b) => (a.lastPromptAt < b.lastPromptAt ? 1 : -1));
  return found.slice(0, k);
}

function when(iso, now) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const mins = Math.floor((now - t.getTime()) / 60000);
  const ago = mins < 90 ? `${mins} min ago` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h ago` : `${Math.floor(mins / 1440)} d ago`;
  const p = (n) => String(n).padStart(2, '0');
  const same = t.toDateString() === new Date(now).toDateString();
  const day = same ? 'today' : `${p(t.getMonth() + 1)}-${p(t.getDate())}`;
  return `${day} ${p(t.getHours())}:${p(t.getMinutes())} (${ago})`;
}

/** @param {Recent[]} rows @param {{days?: number, now?: number}} [opts] */
export function render(rows, opts = {}) {
  const days = opts.days ?? 3;
  const now = opts.now ?? Date.now();
  if (!rows.length) {
    return `No other interactive session with a typed prompt was found on this machine in the last ${days} days. This list can be incomplete (other machines, or transcripts Claude Code has cleaned up), so it is not proof nothing was discussed: check the vault (the-vault search, log.md) before saying so.`;
  }
  const out = ['Recent sessions on this machine, newest first (this session excluded; read live from the transcripts):'];
  rows.forEach((r, i) => {
    let where = r.repo || '?';
    if (r.branch && r.branch !== 'HEAD') where += ` @ ${r.branch}`;
    let head = `${i + 1}. ${when(r.lastPromptAt, now)} · ${where} · session ${r.sessionId.slice(0, 8)}`;
    if (r.title) head += ` · ${r.title}`;
    out.push(head);
    if (r.firstPrompt) out.push(`   started with: "${r.firstPrompt}"`);
    for (const p of r.prompts) out.push(`   you said: "${p}"`);
    if (r.lastReply) out.push(`   last reply: "${r.lastReply}"`);
  });
  return out.join('\n');
}
