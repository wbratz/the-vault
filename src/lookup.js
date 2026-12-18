import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stateDir } from './triggers.js';
import { hasSecret } from './privacy.js';
import { eachEvent, loadTranscript, logEvent } from './compaction.js';

/**
 * Hand back the session's own record (docs/spec/compaction.md, layer 6). Host-agnostic: works on a Claude Code
 * transcript and a Codex rollout alike, through compaction.js's one record reader (`eachEvent`). Mechanical, no model
 * call; every caller fails open.
 *
 * API
 *
 *   renderTranscript(t, from = 0, to = t.lines.length) -> {text: string, starts: number[]}
 *     Pure. `t` is loadTranscript(file) from compaction.js ({file, format, lines, boundaries}). Renders transcript
 *     lines (from, to] as readable text: one entry per turn, prefixed `[L<line> <role>]` (line = the transcript's
 *     1-based line number; role = user | assistant | tool call | tool result | file | summary | kept messages |
 *     compaction). Tool calls are clipped to 500 characters, tool results and attached files to 1,500, system-reminder
 *     blocks dropped, an entry that looks like it holds a credential withheld. `starts` are the offsets of entries.
 *   renderer(format) -> {add(event), text(), starts}     the same, fed one eachEvent event at a time
 *
 *   tailOf(text, starts = null, max = 4500) -> string
 *     Pure. The last <= max characters of a render, starting at an entry boundary.
 *
 *   lookupWriter(input, t, env, now = Date.now()) -> {from, add(event), finish()} 
 *     For PreCompact (compaction.preCompact, both hosts), which runs one eachEvent pass for the ledger and this:
 *     feed events with line > from to add, then finish() -> {n, txt, tail, chars, tailChars, incremental, ms} | null.
 *     Reuses this transcript's previous copy and renders only what came after it. Writes
 *       <stateDir>/compact/<session>-<n>.txt        the whole session up to now
 *       <stateDir>/compact/<session>-<n>.tail.txt   its tail
 *       <stateDir>/compact/<session>.json           pointer to the latest pair, for the hooks after the compaction
 *     n = the session's boundary count once this compaction lands (boundaries on disk + 1). Directory 0700, files 0600.
 *     <session> is input.session_id (Codex: the normalized `codex-<id>` key), made path-safe. Removes the pointer
 *     before rendering, so a failure never leaves an old one; prunes files past 14 days.
 *   writeLookup(input, t, env, now = Date.now())    lookupWriter, its pass and finish() in one call
 *
 *   lookupContext(input, file, env) -> {lookup: string, tail: string|null, txt: string} | null
 *     Called by SessionStart with source `compact` or `resume` (hook.js; both hosts). `lookup` is the block that
 *     points at the readable file with the search rule (< 600 characters); `tail` is the recent tail with a one-line
 *     header, or null on resume when the user typed something after the compaction. Null when no copy matches the
 *     latest compaction of this transcript (logged as a `session-start-lookup` row with a note).
 *
 *   pruneLookups(env, now = Date.now(), days = 14) -> number of files removed
 *   lookupOff(config, env) -> boolean   VAULT_LOOKUP=off or `compaction: {lookup: false}` in vault.yaml
 *   lookupDir(env) -> string            <stateDir>/compact
 *   LOOKUP_VERSION = 'v1'               the value of `lookup` in compaction.jsonl rows
 */

export const LOOKUP_VERSION = 'v1';
export const TOOL_CALL_CHARS = 500;
export const TOOL_RESULT_CHARS = 1500;
export const TAIL_CHARS = 4500;
export const KEEP_DAYS = 14;
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const WITHHELD = '[withheld: looks like it holds a credential]';

export const lookupOff = (config, env) => env.VAULT_LOOKUP === 'off' || !!(config && config.compaction && config.compaction.lookup === false);
export const lookupDir = (env = process.env) => path.join(stateDir(env), 'compact');
const safe = (s) => String(s || 'no-session').replace(/[^A-Za-z0-9_-]/g, '_');
const pointerFile = (sid, env) => path.join(lookupDir(env), `${safe(sid)}.json`);

function clip(s, max) {
  return s.length <= max ? s : `${s.slice(0, max)} … [${s.length - max} more characters]`;
}

function callText(e) {
  const i = e.input;
  const detail = i && typeof i.command === 'string' ? i.command : typeof i === 'string' ? i : JSON.stringify(i ?? {});
  return `${e.name || 'tool'}: ${detail}`;
}

const ROLES = 'user|assistant|tool call|tool result|file|summary|kept messages|compaction';
const ENTRY_RE = new RegExp(`(?:^|\\n\\n)\\[L\\d+ (?:${ROLES})\\] `, 'g');

/**
 * An incremental renderer: feed it eachEvent's events in order. `format` is the transcript's: Codex records one reply
 * in two places (a response item and an event), so there a reply repeated within one step is shown once.
 */
export function renderer(format) {
  const parts = [];
  const starts = [];
  let at = 0;
  let replies = new Set();
  const add = (line, role, body, max = Infinity) => {
    let s = clip(String(body).replace(REMINDER_RE, ' ').trim(), max);
    if (!s) return;
    if (hasSecret(s)) s = WITHHELD;
    const entry = `[L${line} ${role}] ${s}`;
    if (parts.length) at += 2;
    starts.push(at);
    parts.push(entry);
    at += entry.length;
  };
  const event = (e) => {
    if (e.copy) return;
    if (e.type !== 'assistant') replies = new Set();
    if (e.type === 'user') add(e.line, 'user', e.text);
    else if (e.type === 'assistant') {
      if (format === 'codex') {
        if (replies.has(e.text)) return;
        replies.add(e.text);
      }
      add(e.line, 'assistant', e.text);
    } else if (e.type === 'tool_use') add(e.line, 'tool call', callText(e), TOOL_CALL_CHARS);
    else if (e.type === 'tool_result') add(e.line, 'tool result', `${e.name || 'tool'}: ${e.text}`, TOOL_RESULT_CHARS);
    else if (e.type === 'file') add(e.line, 'file', `${e.input.file_path}\n${e.text}`, TOOL_RESULT_CHARS);
    else if (e.type === 'summary') add(e.line, e.encrypted ? 'kept messages' : 'summary', e.text);
    else if (e.type === 'boundary') add(e.line, 'compaction', 'The session was compacted here. What follows the summary came after.');
  };
  return { add: event, text: () => parts.join('\n\n'), starts };
}

/** @param {{format: 'claude'|'codex', lines: string[]}} t @returns {{text: string, starts: number[]}} */
export function renderTranscript(t, from = 0, to = t.lines.length) {
  const r = renderer(t.format);
  eachEvent(t, from, to, r.add);
  return { text: r.text(), starts: r.starts };
}

/** Where entries begin in the last `max` characters of a render (an entry follows a blank line). */
function startsNearEnd(text, max) {
  const from = Math.max(0, text.length - max - 2);
  const out = [];
  ENTRY_RE.lastIndex = 0;
  const win = text.slice(from);
  for (const m of win.matchAll(ENTRY_RE)) out.push(from + m.index + (m[0].startsWith('\n') ? 2 : 0));
  if (from === 0 && out[0] !== 0) out.unshift(0);
  return out;
}

/**
 * The last <= max characters of a render, from the start of an entry. One entry longer than max keeps its header.
 * `starts` (from renderTranscript) is optional: without it, entries are found by their `[L<n> role]` header.
 */
export function tailOf(text, starts = null, max = TAIL_CHARS) {
  if (text.length <= max) return text;
  const at = starts || startsNearEnd(text, max);
  const from = at.find((s) => text.length - s <= max);
  if (from !== undefined) return text.slice(from);
  const last = at.length ? at[at.length - 1] : Math.max(0, text.lastIndexOf('\n\n[L') + 2);
  const head = text.slice(last, text.indexOf(']', last) + 1);
  const keep = Math.max(0, max - head.length - 3);
  return `${head} …${text.slice(text.length - keep)}`;
}

/** The 1-based number of the transcript's last record (a final newline leaves an empty element after it). */
const lastLine = (t) => {
  let n = t.lines.length;
  while (n && !t.lines[n - 1]) n--;
  return n;
};

function writePrivate(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Delete readable copies and pointers older than `days`. Never throws. */
export function pruneLookups(env = process.env, now = Date.now(), days = KEEP_DAYS) {
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(lookupDir(env));
  } catch {
    return 0;
  }
  for (const n of names) {
    const f = path.join(lookupDir(env), n);
    try {
      if (now - fs.statSync(f).mtimeMs > days * 86400e3) {
        fs.rmSync(f, { force: true });
        removed++;
      }
    } catch {
      /* vanished */
    }
  }
  return removed;
}

/**
 * PreCompact: write the readable copy of the whole session and its tail, and point at them. The previous copy of
 * this transcript is reused and only what came after it is rendered (transcripts only grow). The pointer is removed
 * first, so a failure leaves no pointer rather than an old one posing as the latest.
 * @returns {{from: number, add: (e: any) => void, finish: () => ({n: number, txt: string, tail: string, chars: number, tailChars: number, incremental: boolean, ms: number} | null)}}
 *   `from`: render events with line > from, in order, through `add`; then call `finish`.
 */
export function lookupWriter(input, t, env, now = Date.now()) {
  const t0 = Date.now();
  const sid = input.session_id || path.basename(t.file, '.jsonl');
  const dir = lookupDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const prev = readPointer(sid, env);
  fs.rmSync(pointerFile(sid, env), { force: true });
  pruneLookups(env, now);
  let prefix = '';
  if (prev && prev.version === LOOKUP_VERSION && prev.transcript === t.file && prev.lines <= lastLine(t)) {
    try {
      prefix = fs.readFileSync(prev.txt, 'utf8').replace(/\n$/, '');
    } catch {
      prefix = '';
    }
  }
  const from = prefix ? prev.lines : 0;
  const r = renderer(t.format);
  const finish = () => {
    const added = r.text();
    const text = prefix && added ? `${prefix}\n\n${added}` : prefix || added;
    if (!text) return null;
    const n = t.boundaries.length + 1;
    const txt = path.join(dir, `${safe(sid)}-${n}.txt`);
    const tailFile = path.join(dir, `${safe(sid)}-${n}.tail.txt`);
    const tail = prefix ? tailOf(text) : tailOf(text, r.starts);
    try {
      writePrivate(txt, text + '\n');
      writePrivate(tailFile, tail + '\n');
      writePrivate(pointerFile(sid, env), JSON.stringify({ version: LOOKUP_VERSION, transcript: t.file, lines: lastLine(t), n, txt, tail: tailFile, created: new Date(now).toISOString() }));
    } catch (e) {
      if (!prev || prev.txt !== txt) fs.rmSync(txt, { force: true });
      fs.rmSync(tailFile, { force: true });
      throw e;
    }
    return { n, txt, tail: tailFile, chars: text.length, tailChars: tail.length, incremental: !!prefix, ms: Date.now() - t0 };
  };
  return { from, add: r.add, finish };
}

/** lookupWriter run on its own: render and write in one call. */
export function writeLookup(input, t, env, now = Date.now()) {
  const w = lookupWriter(input, t, env, now);
  eachEvent(t, w.from, t.lines.length, w.add);
  return w.finish();
}

function readPointer(sid, env) {
  try {
    const p = JSON.parse(fs.readFileSync(pointerFile(sid, env), 'utf8'));
    return p && typeof p.txt === 'string' && typeof p.tail === 'string' && Number.isInteger(p.lines) ? p : null;
  } catch {
    return null;
  }
}

/** The lookup block: where the session's own record is, and when to search it. Under 600 characters. */
export function lookupBlock(txt) {
  return `the-vault: this session was compacted. Its full record up to the compaction is in ${txt} (readable text; [L<n> role] marks transcript line n). Before you say you don't know something, ask the user for it, redo work, or rely on a detail you are unsure of, you must first Grep that file for it (Read around the hits).`;
}

/**
 * SessionStart (compact | resume): the lookup block and the recent tail for the compaction just made. The render
 * belongs to the latest compaction when no boundary on disk follows the lines it rendered (Claude Code writes the
 * boundary after SessionStart), or exactly one does (Codex writes it before; on resume it is on disk on both hosts).
 */
export function lookupContext(input, file, env) {
  const sid = input.session_id || path.basename(file, '.jsonl');
  const p = readPointer(sid, env);
  if (!p || p.transcript !== file) return null;
  const t = loadTranscript(file);
  if (!t || lastLine(t) < p.lines) return null;
  const after = t.boundaries.filter((b) => b > p.lines);
  const current = input.source === 'resume' ? after.length === 1 : after.length === 0 || (t.format === 'codex' && after.length === 1);
  if (!current || !fs.existsSync(p.txt)) {
    // Logged, so a host that changes when it writes the boundary shows up as misses rather than silence.
    logEvent(env, { event: 'session-start-lookup', session: sid, source: input.source, lookup: LOOKUP_VERSION, note: current ? 'copy missing' : 'no copy for this compaction', boundaries_after: after.length });
    return null;
  }
  let tail = null;
  let typed = false;
  if (input.source === 'resume') eachEvent(t, after[0], t.lines.length, (e) => { if (e.type === 'user') typed = true; });
  if (!typed) {
    try {
      const body = fs.readFileSync(p.tail, 'utf8').trimEnd();
      if (body) tail = `the-vault: the end of this session before the compaction (the last ${body.length} characters of that file):\n${body}`;
    } catch {
      /* no tail: the lookup block alone */
    }
  }
  return { lookup: lookupBlock(p.txt), tail, txt: p.txt };
}
