import fs from 'node:fs';
import path from 'node:path';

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
      if (text) turns.push({ line: i + 1, role: 'user', text, ts: e.timestamp || '' });
    } else if (e.type === 'assistant') {
      const text = clean(textOf(e));
      if (text) turns.push({ line: i + 1, role: 'assistant', text, ts: e.timestamp || '' });
    }
  }
  return { turns, meta: { sessionId: path.basename(file, '.jsonl'), cwd, repo: cwd ? path.basename(cwd) : null, branch, title, entry, teammate } };
}

/** `[line, name, input]` for each main-thread tool call, with the transcript's 1-based line number. */
export function toolUses(file) {
  const out = [];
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
    if (!o || o.type !== 'assistant' || o.isSidechain) continue;
    for (const b of (o.message && o.message.content) || []) {
      if (b && b.type === 'tool_use' && b.input && typeof b.input === 'object') out.push([i + 1, b.name, b.input]);
    }
  }
  return out;
}

const DOC = /\.(?:md|markdown|ya?ml|txt)\b/i;
const TMP = /(?:^|\s|['"])(?:\/private)?\/tmp\/|\/scratchpad\//;
const RECORDED_CMD = /\bgit\s+commit\b|\bgh\s+pr\s+(?:create|edit)\b/;
const CODE = /[\w./-]+\.(?:py|pyi|ts|tsx|js|cjs|mjs|cs|go|rs|java|kt|sh|toml|json|sql|ps1|psm1|tf|bicep|rb|php|swift|c|h|cpp|hpp)\b/;
const SHELL_WRITE = /write_text\(|writeFileSync\(|\bsed\s+-i|\bperl\s+-[a-z]*i|>\s*[\w./-]+\.\w+|open\([^)]*['"][wa]/;
const SHELL_TARGET = /Path\(\s*['"]([^'"]+)['"]\s*\)|open\(\s*['"]([^'"]+)['"]\s*,\s*['"][wa]|>>?\s*['"]?([\w./-]+)|\b(?:sed|perl)\s+-[a-z]*i\b[^|;&\n]*?\s['"]?([\w./-]+\.\w+)['"]?\s*(?=$|[|;&\n])/gm;

function writtenText(inp) {
  return inp.content || inp.new_string || (Array.isArray(inp.edits) ? inp.edits.map((e) => (e && e.new_string) || '').join('\n') : '');
}

/** Code the session changed: `[path, text, line]`. Docs and temp files excluded. */
export function sessionEdits(file) {
  const out = [];
  for (const [n, name, inp] of toolUses(file)) {
    if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
      const fp = String(inp.file_path || '');
      if (DOC.test(fp) || TMP.test(fp) || !CODE.test(fp)) continue;
      out.push([fp, String(writtenText(inp)), n]);
    } else if (name === 'Bash') {
      const cmd = String(inp.command || '');
      if (!SHELL_WRITE.test(cmd)) continue;
      const seenT = new Set();
      for (const m of cmd.matchAll(SHELL_TARGET)) {
        const t = m.slice(1).find(Boolean);
        if (!t || seenT.has(t) || !new RegExp(`^${CODE.source}$`).test(t)) continue;
        seenT.add(t);
        if (!TMP.test(' ' + t) && !t.includes('/.venv/') && !t.startsWith('.venv/')) out.push([t, cmd, n]);
      }
    }
  }
  return out;
}

/** What the session wrote down itself: docs written, commit messages, PR bodies. `[target, text, line]`. */
export function sessionWrites(file) {
  const out = [];
  for (const [n, name, inp] of toolUses(file)) {
    if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
      const fp = String(inp.file_path || '');
      if (!DOC.test(fp) || TMP.test(fp)) continue;
      const txt = String(writtenText(inp));
      if (txt.trim()) out.push([fp, txt, n]);
    } else if (name === 'Bash') {
      const cmd = String(inp.command || '');
      const head = cmd.split('<<', 1)[0];
      if (cmd.includes('<<') && (RECORDED_CMD.test(cmd) || (DOC.test(cmd) && !TMP.test(head)))) out.push(['(shell)', cmd, n]);
    }
  }
  return out;
}

/** The quote rule: case, punctuation and line breaks ignored. */
export function norm(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Session ids listed in the private file. One per line, `#` comments. */
export function readPrivate(file) {
  try {
    return new Set(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
  } catch {
    return new Set();
  }
}

/** All transcript files as `[sessionId, path, mtimeMs]`. */
export function listTranscripts(dir) {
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
        out.push([n.slice(0, -6), p, fs.statSync(p).mtimeMs]);
      } catch {
        /* vanished */
      }
    }
  }
  return out;
}
