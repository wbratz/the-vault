import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hasSecret } from '../privacy.js';

export const INTERACTIVE = new Set(['cli', 'claude-desktop']);
export const MAX_FILE_BYTES = 192 * 1024 * 1024;
const KIND_BYTES = 64 * 1024;

// A user-role message that starts with one of these was written by Claude Code, a hook, a command, another
// agent or a tool: not typed by the person.
export const INJECTED = [
  '<system-reminder>', '<command-name>', '<command-message>', '<command-args>', '<local-command-', '<task-notification',
  '<teammate-message', '<cross-session-message', '<agent-message', '<user-prompt-submit-hook>', '<bash-input>',
  '<bash-stdout>', '<bash-stderr>', '[SYSTEM NOTIFICATION', '[Request interrupted', 'Another Claude session sent a message',
  'This session is being continued from a previous conversation', 'Caveat: The messages below',
];
const RELAYED = ['<teammate-message', '<task-notification', '<cross-session-message'];

/** @typedef {{line: number, role: 'user'|'assistant', text: string, ts: string}} Turn */

function textOf(e) {
  const c = e.message && e.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

/** Harness wrappers out. Pasted blocks stay (they are marked, so a quote can be told from the person's own words). */
export function clean(text) {
  return String(text)
    .replace(/<(system-reminder|command-message|command-args|local-command-stdout|local-command-caveat)[^>]*>[\s\S]*?<\/\1[^>]*>/g, ' ')
    .trim();
}

/** The person's own words: pasted blocks removed. */
export function stripPasted(text) {
  return String(text).replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, ' ').trim();
}

/** (entrypoint, isTeammate) from the first bytes, so a headless transcript costs one small read. */
export function kindOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(KIND_BYTES);
    const n = fs.readSync(fd, buf, 0, KIND_BYTES, 0);
    const head = buf.subarray(0, n).toString('utf8');
    const c = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const cwd = c ? JSON.parse(`"${c[1]}"`) : null;
    for (const line of head.split('\n')) {
      const m = line.match(/"entrypoint"\s*:\s*"([\w-]+)"/);
      if (m) return { entry: m[1], teammate: line.includes('"agentName"'), cwd };
    }
    return { entry: null, teammate: false, cwd };
  } finally {
    fs.closeSync(fd);
  }
  return { entry: null, teammate: false, cwd: null };
}

/**
 * Every typed prompt and assistant text block, oldest first. `line` is the 1-based line of the transcript, which is
 * stable as the file grows (transcripts are append-only). Tool calls and results are not turns. A long prompt
 * repeated word for word (a /loop tick) counts once.
 * @param {string} file @returns {{turns: Turn[], meta: any}}
 */
export function readSession(file) {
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
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l) continue;
    let e;
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (!e || typeof e !== 'object') continue;
    if (e.cwd) cwd = e.cwd;
    if (e.gitBranch) branch = e.gitBranch;
    if (e.entrypoint && !entry) entry = e.entrypoint;
    if (e.agentName) teammate = true;
    if (e.type === 'ai-title') title = e.aiTitle || e.title || title;
    if (e.isSidechain) continue;
    if (e.type === 'user' && !e.isMeta && !e.isCompactSummary) {
      const raw = textOf(e).trimStart();
      if (!raw || INJECTED.some((p) => raw.startsWith(p)) || RELAYED.some((p) => raw.includes(p))) continue;
      if (/^(\/loop\b|<<autonomous-loop)/.test(raw) || /^\/[\w:.-]+\s*$/.test(raw)) continue;
      if (raw.length >= 40 && seen.has(raw)) continue;
      seen.add(raw);
      const text = clean(raw);
      if (text && !hasSecret(text)) turns.push({ line: i + 1, role: 'user', text, ts: e.timestamp || '' });
    } else if (e.type === 'assistant') {
      const text = clean(textOf(e));
      if (text && !hasSecret(text)) turns.push({ line: i + 1, role: 'assistant', text, ts: e.timestamp || '' });
    }
  }
  return { turns, meta: { host: 'claude', sessionKey: path.basename(file, '.jsonl'), interactive: INTERACTIVE.has(entry), sessionId: path.basename(file, '.jsonl'), cwd, repo: cwd ? path.basename(cwd) : null, branch, title, entry, teammate } };
}

/** `[line, name, input]` for each main-thread tool call, with the transcript's 1-based line number. */
export function toolUses(file) {
  const out = [];
  if (fs.statSync(file).size > MAX_FILE_BYTES) return out;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.includes('"tool_use"')) continue;
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (!o || !Array.isArray(o.message?.content) || o.type !== 'assistant' || o.isSidechain) continue;
    for (const b of (o.message && o.message.content) || []) {
      if (b && b.type === 'tool_use' && b.input && !hasSecret(b.input) && typeof b.input === 'object') out.push([i + 1, b.name, b.input]);
    }
  }
  return out;
}

/** All transcript files as `[sessionId, path, mtimeMs]`. */
export function listTranscripts(dir, skipCompleted) {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const d of dirs) {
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
        const stat = fs.statSync(p);
        const id = n.slice(0, -6);
        if (skipCompleted?.(id, { size: stat.size, mtime: stat.mtimeMs, identity: stat.dev + ':' + stat.ino })) continue;
        out.push([id, p, stat.mtimeMs]);
      } catch {
        /* vanished */
      }
    }
  }
  return out;
}

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1536 * 1024;
const BACK_BYTES = 16 * 1024 * 1024;
const PROMPT_CHARS = 220;
const REPLY_CHARS = 400;
const TICK_MIN_CHARS = 40;
const NOT_PROMPT = ['<task-notification', '<bash-input', '<bash-stdout', '<bash-stderr', '<local-command', '[Request interrupted'];

/** Where Claude Code keeps transcripts. `VAULT_PROJECTS_DIR` overrides it. @param {NodeJS.ProcessEnv} env */
export function projectsDir(env = process.env) {
  if (env.VAULT_PROJECTS_DIR) return env.VAULT_PROJECTS_DIR;
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

/** Session ids listed in this file are never shown. One id per line, `#` starts a comment. */
export function privateFile(env = process.env) {
  return env.VAULT_PRIVATE_SESSIONS || path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'private-sessions.txt');
}

/** The directory name Claude Code gives a working directory. @param {string} cwd */
export function encodeCwd(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** @param {string} text @param {number} limit one short line: harness tags dropped, pasted blocks named */
export function cleanRecent(text, limit) {
  let t = String(text)
    .replace(/<(system-reminder|command-message|command-args|local-command-stdout|local-command-caveat)[^>]*>[\s\S]*?<\/\1[^>]*>/g, ' ')
    .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, ' [pasted text] ')
    .replace(/<\/?[a-z][\w-]*[^>]*>/g, ' ');
  t = t.split(/\s+/).filter(Boolean).join(' ');
  return t.length <= limit ? t : t.slice(0, limit - 1).trimEnd() + '…';
}

function recentTextOf(event) {
  const c = event.message && event.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
}

/** A message the user typed: not a tool result, harness meta message, or task notification. */
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary) return false;
  const t = recentTextOf(e).trimStart();
  return !!t && !hasSecret(t) && !NOT_PROMPT.some((p) => t.startsWith(p));
}

function parse(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const e = JSON.parse(l);
      if (e && typeof e === 'object') out.push(e);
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
    const raw = recentTextOf(e).trim();
    const text = cleanRecent(raw, PROMPT_CHARS);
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
      if (events[i].type === 'assistant') { const t = recentTextOf(events[i]); if (!hasSecret(t)) lastReply = cleanRecent(t, REPLY_CHARS) || null; }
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
      title: hasSecret(title) ? null : title,
      lastPromptAt: prompts[prompts.length - 1][0],
      prompts: prompts.slice(-3).map((p) => p[1]),
      firstPrompt,
      lastReply,
    };
  } finally {
    fs.closeSync(fd);
  }
}


const INJECTED_PREFIXES = [
  '<system-reminder>', '<command-name>', '<command-message>', '<command-args>', '<local-command-', '<task-notification>',
  '<teammate-message', '<cross-session-message', '<agent-message', '<user-prompt-submit-hook>', '<bash-input>',
  '<bash-stdout>', '<bash-stderr>', '[SYSTEM NOTIFICATION', '[Request interrupted',
  'This session is being continued from a previous conversation', 'Caveat: The messages below',
];
// ...and these anywhere mean a relayed message, never the user's own words.
const INJECTED_ANYWHERE = ['<teammate-message', '<task-notification>', '<cross-session-message'];
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function lessonTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((b) => b && b.type === 'tool_result')) return null;
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

/** The text of a turn the user typed, or null for anything else (tool result, meta, sidechain, queued by a tool). */
function rawUserText(o) {
  if (o.type === 'user') {
    if (o.isMeta || o.isSidechain || o.isCompactSummary) return null;
    const origin = o.origin && o.origin.kind;
    if (origin && origin !== 'human') return null;
    return lessonTextOf(o.message && o.message.content);
  }
  if (o.type === 'attachment') {
    // A message typed while the assistant was working is folded into the running turn as a queued command.
    const a = o.attachment || {};
    if (a.type !== 'queued_command') return null;
    if (!(a.origin && a.origin.kind === 'human') && !a.humanTurn) return null;
    if (a.commandMode && a.commandMode !== 'prompt') return null;
    return lessonTextOf(a.prompt);
  }
  return null;
}

function cleanUser(text) {
  const t = text.replace(SYSTEM_REMINDER_RE, '').trim();
  if (!t || INJECTED_PREFIXES.some((p) => t.startsWith(p))) return null;
  if (INJECTED_ANYWHERE.some((m) => t.includes(m))) return null;
  return t;
}

/**
 * Read a transcript whole. Events are real user turns and assistant prose, keyed by the 1-based JSONL line number
 * (stable while the file grows). `entry` and `teammate` come from the first lines that carry them.
 * @param {string} file
 * @returns {{events: {line: number, role: 'user'|'assistant', text: string}[], entry: string|null, teammate: boolean, cwd: string|null}}
 */
export function readLessonSession(file) {
  const events = [];
  if (fs.statSync(file).size > MAX_FILE_BYTES) return { events, entry: null, teammate: false, cwd: null };
  const seen = new Set();
  let entry = null;
  let teammate = false;
  let cwd = null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    let o;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object') continue;
    if (!entry && typeof o.entrypoint === 'string') entry = o.entrypoint;
    if (o.agentName) teammate = true;
    if (typeof o.cwd === 'string') cwd = o.cwd;
    const n = i + 1;
    if (o.type === 'assistant' && !o.isSidechain) {
      const c = o.message && o.message.content;
      if (Array.isArray(c)) {
        const t = c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
        if (t && !hasSecret(t)) events.push({ line: n, role: 'assistant', text: t });
      }
      continue;
    }
    const raw = rawUserText(o);
    if (raw === null || raw === undefined) continue;
    const text = cleanUser(raw);
    if (text === null || hasSecret(text) || seen.has(text)) continue; // a queued message can be written twice
    seen.add(text);
    events.push({ line: n, role: 'user', text });
  }
  return { events, entry, teammate, cwd };
}


export const normalizeHook = (input) => ({ ...input, host: 'claude', nativeSessionId: input.session_id, sessionKey: input.session_id });

export function readPrivate(file) {
  try {
    return new Set(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return new Set();
  }
}
