import fs from 'node:fs';
import path from 'node:path';
import { walk, rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';
import { loadVocabulary } from './vocabulary.js';
import { stateDir, stripQuoted } from './triggers.js';
import { writeAtomic } from './delivery.js';
import { INJECTED, MAX_FILE_BYTES } from './hosts/claude.js';
import { turnOf } from './hosts/codex.js';
import { hasSecret } from './privacy.js';
import { lookupWriter, lookupOff, LOOKUP_VERSION } from './lookup.js';

/**
 * Compaction protection (docs/spec/compaction.md). Claude Code replaces a long session with a model-written summary;
 * a name the session read survives only if the summary keeps it. Everything here is mechanical: it reads the
 * transcript, never calls a model, and every caller fails open.
 *
 * Evidence is what the session READ: tool results, what the user typed, files attached to a message. The agent's own
 * text and earlier summaries are never evidence, and listings (index pages, ls/grep/find output, hook context, dense
 * name lists) show a name without reading it.
 */

export const off = (config, env) => env.VAULT_COMPACTION === 'off' || !!(config.compaction && config.compaction.exclude);

const BOUNDARY = '"subtype":"compact_boundary"';
const CODEX_BOUNDARY = '"type":"compacted"';
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const SCAN_LINE = 4000; // characters of one line scanned for names: minified blobs are not prose
const RESULT_CHARS = 512 * 1024; // characters of one tool result scanned for the ledger

// ----------------------------------------------------------------------------- words

// Single words that are also ordinary English or engineering vocabulary. A one-word label from this list matches only
// with its exact case, and a phrase that starts with one of them is read without it.
const COMMON = new Set(`a an the this that these those our your my its their his her we i you they he she it is are was
were be been being do does did has have had will would can could should may might must shall of in on at to for with from
by as into onto over under about after before during since until because so if then else when where while why what how
who which whose all any each every some no not yes and or but nor also only just now new old more most less few many
please see note notes summary change changes changed problem solution background context details detail result results
status step steps part plan review reviewed merge merged close closes closed resolves resolve ref refs related draft wip
todo fix fixes fixed add adds added update updates updated remove removes removed use uses used make makes made run runs
ran set sets move moves moved bump revert refactor rename renamed create creates created delete deletes deleted deploy
deployed enable enables disable disables support supports allow allows show shows test tests tested testing check checks
verify verified build builds release releases ship pr prs issue issues bug bugs feature features docs doc readme
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september
october november december api app apps service services server servers client clients worker workers queue queues cache
search index store stores data database db gateway router proxy config core web site auth login user users account
accounts admin portal dashboard monitor monitors alert alerts log logs job jobs task tasks event events stream streams
pipeline pipelines main master prod production staging stage dev development cloud storage bucket function functions edge
mail email chat bot agent agents model models memory vault wiki page pages hub lab studio engine platform runtime compute
network metrics trace traces ledger billing payments orders inventory catalog notify notifications scheduler sync backup
archive report reports analytics insights connect link bridge relay beacon pulse atlas compass forge harbor lighthouse
nexus orbit pilot radar signal spark summit vector table tables file files folder repo repos branch commit commits key
keys token tokens value values version versions error errors warning warnings default first last next previous current`
  .split(/\s+/).filter(Boolean));

export const isCommon = (w) => COMMON.has(String(w).toLowerCase());
const tokens = (s) => String(s).match(/[A-Za-z0-9]+/g) || [];
const normWords = (s) => tokens(s).map((w) => w.toLowerCase()).join(' ');

// ----------------------------------------------------------------------------- transcript

/**
 * A transcript's lines and the 1-based line numbers of its compaction boundaries. Claude Code marks a compaction with
 * a `system` record (`compact_boundary`) followed by the summary; a Codex rollout with one `compacted` record whose
 * `payload.message` is the summary. Only a real record counts: a tool result that quotes one is escaped inside a
 * string and does not match.
 * @param {string} file @returns {{file: string, format: 'claude'|'codex', lines: string[], boundaries: number[]} | null}
 */
export function loadTranscript(file) {
  const size = fs.statSync(file).size;
  if (size > MAX_FILE_BYTES) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const format = /^\{[^\n]{0,80}"type":"session_meta"/.test(lines[0] || '') ? 'codex' : 'claude';
  const marker = format === 'codex' ? CODEX_BOUNDARY : BOUNDARY;
  const boundaries = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes(marker)) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (format === 'codex' ? o && o.type === 'compacted' : o && o.type === 'system' && o.subtype === 'compact_boundary' && !o.isSidechain) boundaries.push(i + 1);
    } catch {
      /* a cut line */
    }
  }
  return { file, format, lines, boundaries };
}

/** True when the file holds at least one compaction boundary. Reads the file once, parses only candidate lines. */
export function hasCompaction(file) {
  const t = loadTranscript(file);
  return !!t && t.boundaries.length > 0;
}

function blockText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

/** What the user typed in a record, or null: tool results, meta and injected messages are not typed. */
function typedText(o) {
  if (o.type === 'user') {
    if (o.isMeta || o.isCompactSummary) return null;
    const origin = o.origin && o.origin.kind;
    if (origin && origin !== 'human') return null;
    const c = o.message && o.message.content;
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) return null;
    const t = blockText(c).replace(REMINDER_RE, ' ').trim();
    if (!t || INJECTED.some((p) => t.startsWith(p))) return null;
    return t;
  }
  if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command') {
    const a = o.attachment;
    if (a.commandMode && a.commandMode !== 'prompt') return null;
    if (a.origin && a.origin.kind && a.origin.kind !== 'human') return null;
    const t = blockText(a.prompt).replace(REMINDER_RE, ' ').trim();
    return t && !INJECTED.some((p) => t.startsWith(p)) ? t : null;
  }
  return null;
}

/**
 * @typedef {{line: number, type: 'user'|'assistant'|'tool_use'|'tool_result'|'file'|'summary'|'boundary', text?: string, id?: string, name?: string, input?: any, encrypted?: boolean}} Event
 * The records of transcript lines (from, to] (1-based, inclusive of `to`) as events, oldest first: what the user typed,
 * the agent's text, tool calls, tool results, attached files, compaction boundaries and their summaries. This is the one
 * reader of transcript records for both hosts; the ledger (parseRange) and the readable copy (lookup.js) are built on it.
 * A tool result carries the name and input of its call. Sidechain records, harness meta and injected messages are left out.
 * @param {{format: 'claude'|'codex', lines: string[]}} t @param {(e: Event) => void} fn
 */
export function eachEvent(t, from = 0, to = t.lines.length, fn) {
  if (t.format === 'codex') return eachCodexEvent(t, from, to, fn);
  const uses = new Map();
  for (let i = Math.max(0, from); i < Math.min(to, t.lines.length); i++) {
    const l = t.lines[i];
    if (!l || l.startsWith('{"type":"api-request') || l.startsWith('{"type":"file-history')) continue;
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object' || o.isSidechain) continue;
    const n = i + 1;
    if (o.type === 'assistant') {
      for (const b of (o.message && Array.isArray(o.message.content) && o.message.content) || []) {
        if (!b) continue;
        if (b.type === 'text' && b.text) fn({ line: n, type: 'assistant', text: b.text });
        if (b.type === 'tool_use') {
          const input = b.input || {};
          uses.set(b.id, { name: b.name, input });
          fn({ line: n, type: 'tool_use', id: b.id, name: b.name, input });
        }
      }
      continue;
    }
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      fn({ line: n, type: 'boundary' });
      continue;
    }
    if (o.type === 'user' && o.isCompactSummary) {
      fn({ line: n, type: 'summary', text: blockText(o.message && o.message.content) });
      continue;
    }
    if (o.type === 'user' && Array.isArray(o.message && o.message.content)) {
      let anyResult = false;
      for (const b of o.message.content) {
        if (!b || b.type !== 'tool_result') continue;
        anyResult = true;
        const use = uses.get(b.tool_use_id) || { name: '', input: {} };
        fn({ line: n, type: 'tool_result', id: b.tool_use_id, name: use.name, input: use.input, text: blockText(b.content).replace(REMINDER_RE, ' ') });
      }
      if (anyResult) continue;
    }
    if (o.type === 'attachment' && o.attachment && o.attachment.type === 'file') {
      const f = o.attachment.content && o.attachment.content.file;
      if (f && typeof f.content === 'string') fn({ line: n, type: 'file', name: 'attachment', input: { file_path: f.filePath || o.attachment.filename }, text: f.content });
      continue;
    }
    const typed = typedText(o);
    if (typed) fn({ line: n, type: 'user', text: typed });
  }
}

/**
 * @typedef {{line: number, kind: 'tool'|'user'|'file', tool: string, input: any, text: string}} Evidence
 * @typedef {{line: number, name: string, input: any}} Use
 * Parse transcript lines (from, to] (1-based, inclusive of `to`).
 * @returns {{evidence: Evidence[], uses: Map<string, Use>, written: {line: number, text: string}[], summaries: {line: number, text: string, encrypted?: boolean}[]}}
 */
export function parseRange(t, from = 0, to = t.lines.length) {
  const c = rangeCollector();
  eachEvent(t, from, to, c.add);
  return c.result();
}

/**
 * parseRange's accumulator, for a caller that runs eachEvent once for several consumers (preCompact). Evidence is what
 * the session read: a Codex command's own output (`unseen`) is not, since the model saw only what its script returned.
 */
export function rangeCollector() {
  const evidence = [];
  const uses = new Map();
  const written = [];
  const summaries = [];
  const add = (e) => {
    if (e.unseen) return;
    if (e.type === 'assistant') written.push({ line: e.line, text: e.text });
    else if (e.type === 'tool_use') {
      uses.set(e.id, { line: e.line, name: e.name, input: e.input });
      written.push({ line: e.line, text: flatten(e.input).join('\n') });
    } else if (e.type === 'tool_result') {
      if (e.text.trim()) evidence.push({ line: e.line, kind: 'tool', tool: e.name, input: e.input, text: e.text });
    } else if (e.type === 'file') evidence.push({ line: e.line, kind: 'file', tool: 'attachment', input: e.input, text: e.text });
    else if (e.type === 'user') evidence.push({ line: e.line, kind: 'user', tool: '', input: {}, text: e.text });
    else if (e.type === 'summary') summaries.push(e.encrypted === undefined ? { line: e.line, text: e.text } : { line: e.line, text: e.text, encrypted: e.encrypted });
  };
  return { add, result: () => ({ evidence, uses, written, summaries }) };
}

// `exec` is code mode (JavaScript that calls tools), not a shell.
const SHELL_TOOLS = new Set(['shell', 'shell_command', 'exec_command', 'local_shell', 'Bash', 'unified_exec']);

/** A shell command as one string: `["bash", "-lc", "<script>"]` is its script. */
export function shellText(c) {
  if (!Array.isArray(c)) return String(c ?? '');
  const i = c.findIndex((x) => x === '-lc' || x === '-c');
  return i >= 0 && i + 1 < c.length ? String(c[i + 1]) : c.join(' ');
}

/** A Codex tool call as a name and input, shell calls normalized to Bash with a command string. */
function codexUse(p) {
  let input = p.type === 'function_call' ? p.arguments : p.input;
  if (typeof input === 'string') {
    try {
      const j = JSON.parse(input);
      if (j && typeof j === 'object') input = j;
    } catch {
      /* a raw script or patch */
    }
  }
  // An MCP call names its server in `namespace` ("mcp__<server>") and the tool in `name`.
  const name = typeof p.namespace === 'string' && p.namespace ? `${p.namespace}__${String(p.name || '').replace(/^_+/, '')}` : String(p.name || '');
  if (SHELL_TOOLS.has(name)) {
    const c = typeof input === 'string' ? input : input && (input.cmd ?? input.command ?? input.script);
    return { name: 'Bash', input: { command: shellText(c) } };
  }
  return { name, input: input && typeof input === 'object' ? input : { input } };
}

function codexOutput(o) {
  if (typeof o === 'string') {
    try {
      const j = JSON.parse(o);
      if (j && typeof j.output === 'string') return j.output;
    } catch {
      /* plain output */
    }
    return o;
  }
  if (Array.isArray(o)) return o.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  if (o && typeof o === 'object') return typeof o.output === 'string' ? o.output : typeof o.content === 'string' ? o.content : codexOutput(o.content);
  return '';
}

// Characters of a command's output looked for in another record, to tell a copy of the same output from new output.
const PROBE = 200;
const PROBE_MIN = 8;
const COPY_SLACK = 400; // a wrapper's own text around a copied output (wall time, chunk id, exit code)

/** True when `text` holds the start of `output`, as written or JSON-escaped (a code-mode wrapper's JSON result). */
function holds(text, output) {
  const probe = output.trim().slice(0, PROBE);
  if (probe.length < PROBE_MIN) return false;
  return text.includes(probe) || text.includes(JSON.stringify(probe).slice(1, -1));
}

/**
 * eachEvent for a Codex rollout: a `compacted` record is a boundary and its summary; a prompt recorded twice is one.
 * In code mode (Codex 0.166) the model runs shell commands inside its `exec` tool: the tool's output holds only what
 * the script returned (`{"exit_code":0}`), and what the command printed is in an `item_completed` event whose item is
 * a `CommandExecution` (`command`, `aggregated_output`). That event is a tool result of its own, a Bash call with the
 * command, marked `unseen`: it is the record of what ran, not what the model read. A record that only repeats another
 * one's output, before or after it, is marked `copy`: the readable copy shows it once, the ledger reads tool outputs.
 */
function eachCodexEvent(t, from, to, fn) {
  const uses = new Map();
  let lastRead = null; // the last tool result or user message: a prompt can be recorded twice in a row
  const outputs = []; // the last few tool outputs and command outputs, for the copy check
  const seen = (kind, text) => {
    outputs.push([kind, text]);
    if (outputs.length > 8) outputs.shift();
  };
  for (let i = Math.max(0, from); i < Math.min(to, t.lines.length); i++) {
    const l = t.lines[i];
    if (!l) continue;
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object') continue;
    const n = i + 1;
    const p = o.payload;
    if (o.type === 'compacted') {
      fn({ line: n, type: 'boundary' });
      // Codex writes the summary text into `message`, or (remote compaction) leaves it empty and keeps the summary
      // encrypted in `replacement_history`. Then only the plain messages it kept can be compared.
      const message = p && typeof p.message === 'string' ? p.message : '';
      const history = (p && Array.isArray(p.replacement_history) && p.replacement_history) || [];
      if (message.trim()) fn({ line: n, type: 'summary', text: message });
      else if (history.length) {
        const kept = history.map((h) => h && (h.payload || h)).filter((h) => h && h.type === 'message' && h.role !== 'developer').map((h) => flatten(h.content).join('\n'));
        fn({ line: n, type: 'summary', text: kept.join('\n'), encrypted: history.some((h) => h && (h.payload || h).type === 'compaction') });
      }
      continue;
    }
    if (o.type === 'response_item' && p) {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const u = codexUse(p);
        uses.set(p.call_id, u);
        fn({ line: n, type: 'tool_use', id: p.call_id, name: u.name, input: u.input });
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const use = uses.get(p.call_id) || { name: '', input: {} };
        const text = codexOutput(p.output);
        const copy = outputs.some(([kind, out]) => kind === 'command' && text.length <= out.length + COPY_SLACK && holds(text, out));
        seen('tool', text);
        fn({ line: n, type: 'tool_result', id: p.call_id, name: use.name, input: use.input, text, ...(copy ? { copy } : {}) });
        if (text.trim()) lastRead = null;
      } else {
        const turn = turnOf(o);
        if (turn && turn.role === 'assistant') {
          lastRead = null;
          fn({ line: n, type: 'assistant', text: turn.text });
        }
      }
      continue;
    }
    const item = o.type === 'event_msg' && p && p.type === 'item_completed' ? p.item : null;
    if (item && item.type === 'CommandExecution' && typeof item.aggregated_output === 'string') {
      const text = item.aggregated_output;
      if (!text.trim()) continue;
      const copy = outputs.some(([kind, out]) => kind === 'tool' && out.length <= text.length + COPY_SLACK && holds(out, text));
      seen('command', text);
      fn({ line: n, type: 'tool_result', id: item.id, name: 'Bash', input: { command: shellText(item.command) }, text, unseen: true, ...(copy ? { copy } : {}) });
      continue;
    }
    const turn = turnOf(o);
    if (!turn) continue;
    if (turn.role === 'user') {
      if (lastRead === turn.text) continue;
      lastRead = turn.text;
      fn({ line: n, type: 'user', text: turn.text });
    } else {
      lastRead = null; // a prompt's two records are back to back: the same short reply after an answer is a new one
      fn({ line: n, type: 'assistant', text: turn.text });
    }
  }
}

/** Every string value of a JSON-like value, keys left out. A string that is itself JSON is opened too. */
export function flatten(v, out = [], depth = 0) {
  if (depth > 12 || out.length > 2000) return out;
  if (typeof v === 'string') {
    const s = v.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        return flatten(JSON.parse(s), out, depth + 1);
      } catch {
        /* not JSON */
      }
    }
    out.push(v);
  } else if (Array.isArray(v)) for (const x of v) flatten(x, out, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) flatten(x, out, depth + 1);
  return out;
}

// ----------------------------------------------------------------------------- shell commands

/** The simple commands of a shell line, quoted text and heredoc bodies removed, leading assignments and keywords dropped. */
export function segments(cmd, depth = 0) {
  const raw = String(cmd || '');
  // `x=$(gh pr create ...)` and `echo "$(...)"`: the substituted command is a command of its own.
  const inner = [];
  const flat = raw.replace(/\$\(([^()]*)\)|`([^`]*)`/g, (_, a, b) => {
    inner.push(a ?? b);
    return '$CMD';
  });
  const own = stripQuoted(flat)
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim().replace(/^[({]\s*/, '').replace(/^((do|then|else|time|sudo|command|exec|env|nohup|nice(\s+-n\s*-?\d+)?|timeout(\s+-\S+)*\s+\S+|xargs(\s+(-[IJLnPsdE]\S+|-[IJLnPsdE]\s+\S+|-\S+))*)\s+|\w+=\S*(\s+|$))+/, '').trim())
    .filter((s) => s && s !== '$CMD');
  return depth > 3 ? own : [...own, ...inner.flatMap((c) => segments(c, depth + 1))];
}

const LISTER = /^(ls|find|fd|tree|grep|egrep|fgrep|rg|ag|ack|locate|wc)\b|^git\s+(ls-files|ls-tree|grep)\b|^(the-vault|vault)\s+(search|recent|terms|elsewhere)\b/;

/** A tool result that lists names rather than stating anything about them. */
export function isListing(ev, routerPages) {
  if (ev.kind !== 'tool') return false;
  if (['Glob', 'Grep', 'LS'].includes(ev.tool)) return true;
  if (ev.tool === 'Read') {
    const f = String((ev.input && (ev.input.file_path || ev.input.path)) || '');
    return routerPages.has(path.basename(f).toLowerCase());
  }
  if (ev.tool === 'Bash') {
    const first = segments(ev.input && ev.input.command).find((s) => !/^(cd|export|set|source|\.)\b/.test(s));
    return !!first && LISTER.test(first);
  }
  return false;
}

export function routerPagesOf(config) {
  const open = (config.router && config.router.open) || [];
  return new Set([...open, 'index.md', 'hot.md', '_index.md', '_hot.md'].map((p) => path.basename(String(p)).toLowerCase()));
}

// ----------------------------------------------------------------------------- vocabulary matcher

/** Curated pages with their `about`, for the vocabulary and for page pointers. */
export function curatedPages(root, config) {
  const out = [];
  for (const f of walk(path.join(root, config.dirs.wiki))) {
    try {
      const fm = parseFrontmatter(fs.readFileSync(f, 'utf8'));
      out.push({ rel: rel(root, f), abs: f, about: fm.has && !fm.error ? asList(fm.data.about) : [] });
    } catch {
      /* unreadable page */
    }
  }
  return out;
}

/**
 * Index the vocabulary by first word. A name is a term's id or one of its labels, split into words; a one-word name
 * that is a common word must match its exact case.
 * @returns {{byFirst: Map<string, {term: any, words: string[], exact: string[] | null}[]>, terms: Map<string, any>, narrower: Set<string>}}
 */
export function buildMatcher(terms) {
  const byFirst = new Map();
  const narrower = new Set();
  for (const t of terms.values()) for (const b of t.broader) narrower.add(normWords(b));
  for (const t of terms.values()) {
    const seen = new Set();
    const labels = [...t.alt, ...t.hidden];
    for (const name of [t.id, ...labels]) {
      const ws = tokens(name);
      if (!ws.length || (ws.length === 1 && ws[0].length < 3)) continue;
      const common = ws.length === 1 && isCommon(ws[0]);
      // A one-word id that is a common word ("gateway") is a slug, not how people write the name: its labels speak for it.
      if (common && name === t.id && labels.length) continue;
      const words = ws.map((w) => w.toLowerCase());
      const exact = common ? ws : null;
      const k = words.join(' ') + (exact ? '|' + ws[0] : '');
      if (seen.has(k)) continue;
      seen.add(k);
      if (!byFirst.has(words[0])) byFirst.set(words[0], []);
      byFirst.get(words[0]).push({ term: t, words, exact });
    }
  }
  for (const list of byFirst.values()) list.sort((a, b) => b.words.length - a.words.length);
  return { byFirst, terms, narrower };
}

/**
 * The terms one line names: Map of term id to the name as written. Longest name wins at each position.
 * @returns {Map<string, {term: any, at: number, len: number}>}
 */
export function scanTerms(line, m) {
  const hits = new Map();
  if (!m.byFirst.size) return hits;
  const s = line.length > SCAN_LINE ? line.slice(0, SCAN_LINE) : line;
  const toks = [];
  for (const x of s.matchAll(/[A-Za-z0-9]+/g)) toks.push([x[0], x.index]);
  for (let i = 0; i < toks.length; i++) {
    const cands = m.byFirst.get(toks[i][0].toLowerCase());
    if (!cands) continue;
    for (const c of cands) {
      if (i + c.words.length > toks.length) continue;
      let ok = true;
      for (let j = 0; j < c.words.length && ok; j++) ok = toks[i + j][0].toLowerCase() === c.words[j];
      if (ok && c.exact) ok = toks[i][0] === c.exact[0];
      if (!ok) continue;
      const last = toks[i + c.words.length - 1];
      if (!hits.has(c.term.id)) hits.set(c.term.id, { term: c.term, at: toks[i][1], len: last[1] + last[0].length - toks[i][1] });
      i += c.words.length - 1;
      break;
    }
  }
  return hits;
}

export function vocabularyFor(root, config) {
  const pages = curatedPages(root, config);
  const terms = loadVocabulary(root, config, pages);
  return { pages, terms, matcher: buildMatcher(terms) };
}

// ----------------------------------------------------------------------------- ledger

const ISSUE_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b(?!-\d)/g;
const NOT_ISSUE = new Set(['UTF', 'SHA', 'ISO', 'HTTP', 'TLS', 'SSL', 'AES', 'RSA', 'ECMA', 'IPV', 'GPT', 'MD', 'ES', 'X', 'BASE', 'SHA1', 'SHA2', 'UTC', 'GMT', 'PEP', 'WCAG']);
const PR_RE = /\b(?:PR|pull request)\s*#(\d{1,7})\b/gi;
const REPO_PR_RE = /(?<![\w./-])([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d{1,7})\b/g;
const SHA_RE = /(?<![\w-])([0-9a-f]{7,40})(?![\w-])/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]}|\\]+/g;

/** The line around `needle`, whitespace collapsed, at most `max` characters. */
function clip(line, needle, max = 160) {
  const s = line.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const at = Math.max(0, s.toLowerCase().indexOf(String(needle).toLowerCase()));
  const pos = Math.max(0, Math.min(at - 50, s.length - max));
  return (pos > 0 ? '…' : '') + s.slice(pos, pos + max).trim() + (pos + max < s.length ? '…' : '');
}

/** Short words for where a piece of evidence came from. */
export function sourceOf(ev, cwd) {
  const short = (p) => {
    const s = String(p || '');
    if (cwd && path.isAbsolute(s)) {
      const r = path.relative(cwd, s);
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) return r.split(path.sep).join('/');
    }
    return s;
  };
  if (ev.kind === 'user') return 'user message';
  if (ev.kind === 'file') return 'attached file ' + short(ev.input.file_path);
  const i = ev.input || {};
  if (ev.tool === 'Read') return hasSecret(String(i.file_path || i.path || '')) ? 'Read' : 'Read ' + short(i.file_path || i.path);
  if (ev.tool === 'Bash') {
    const c = String(i.command || '').replace(/\s+/g, ' ').trim();
    if (hasSecret(c)) return 'Bash command';
    return 'Bash: ' + (c.length > 70 ? c.slice(0, 69) + '…' : c);
  }
  if (ev.tool === 'WebFetch') return hasSecret(String(i.url || '')) ? 'WebFetch' : 'WebFetch ' + String(i.url || '').slice(0, 100);
  return ev.tool || 'tool result';
}

/**
 * The facts ledger of transcript lines (from, to]: vault terms, IDs, URLs and files the session read there.
 * @returns {{entries: any[]}}
 */
export function buildLedger(t, from, to, vocab, config, cwd, ctx = parseRange(t, from, to)) {
  const routerPages = routerPagesOf(config);
  const m = vocab.matcher;
  const entries = new Map();
  const note = (key, mk, line, quote, source) => {
    let e = entries.get(key);
    if (!e) {
      e = { ...mk, quote, line, source, places: new Set(), used: false };
      entries.set(key, e);
    }
    e.places.add(source);
  };
  for (const ev of ctx.evidence) {
    if (hasSecret(ev.text.slice(0, RESULT_CHARS))) continue;
    if (isListing(ev, routerPages)) continue;
    let text = ev.text.length > RESULT_CHARS ? ev.text.slice(0, RESULT_CHARS) : ev.text;
    if (ev.tool === 'Read') text = text.replace(/^ *\d+[\t→]/gm, ''); // the Read tool's line-number gutter
    const lines = text.split('\n');
    const found = [];
    const distinct = new Set();
    for (const ln of lines) {
      const h = scanTerms(ln, m);
      if (!h.size) continue;
      found.push([ln, h]);
      for (const k of h.keys()) distinct.add(k);
    }
    const total = found.reduce((n, [, h]) => n + h.size, 0);
    const dense = distinct.size >= 8 && (total * 1000) / Math.max(1, text.length) >= 2;
    const source = sourceOf(ev, cwd);
    if (!dense) {
      for (const [ln, h] of found) {
        if (h.size >= 4) continue; // a list row, not a statement
        for (const [id, hit] of h) {
          const term = hit.term;
          note('term:' + id.toLowerCase(), { kind: 'term', key: 'term:' + id.toLowerCase(), name: ln.slice(hit.at, hit.at + hit.len), term: term.id, names: [term.id, ...term.alt, ...term.hidden].map(normWords).filter(Boolean), tier: m.narrower.has(normWords(term.id)) ? 2 : term.kind === 'concept' ? 1 : 0 }, ev.line, clip(ln, ln.slice(hit.at, hit.at + hit.len)), source);
        }
      }
    }
    const gitish = ev.kind === 'user' || (ev.tool === 'Bash' && /\b(git|gh)\b/.test(String(ev.input && ev.input.command)));
    for (const ln of lines) {
      if (ln.length > SCAN_LINE * 4) continue;
      for (const x of ln.matchAll(ISSUE_RE)) {
        if (NOT_ISSUE.has(x[1].split('-')[0])) continue;
        note('id:' + x[1], { kind: 'id', key: 'id:' + x[1], name: x[1], tier: 0 }, ev.line, clip(ln, x[0]), source);
      }
      for (const x of ln.matchAll(PR_RE)) note('id:#' + x[1], { kind: 'id', key: 'id:#' + x[1], name: 'PR #' + x[1], tier: 0 }, ev.line, clip(ln, x[0]), source);
      for (const x of ln.matchAll(REPO_PR_RE)) note('id:' + x[1] + '#' + x[2], { kind: 'id', key: 'id:' + x[1] + '#' + x[2], name: x[1] + '#' + x[2], tier: 0 }, ev.line, clip(ln, x[0]), source);
      if (gitish) {
        for (const x of ln.matchAll(SHA_RE)) {
          if (!/[a-f]/.test(x[1]) || !/\d/.test(x[1])) continue;
          note('sha:' + x[1].slice(0, 7), { kind: 'id', key: 'sha:' + x[1].slice(0, 7), name: x[1].slice(0, 7), tier: 0 }, ev.line, clip(ln, x[0]), source);
        }
      }
      for (const x of ln.matchAll(URL_RE)) {
        const u = x[0].replace(/[.,;:!?]+$/, '');
        if (u.length > 300 || hasSecret(u)) continue;
        note('url:' + u, { kind: 'url', key: 'url:' + u, name: u, tier: 0 }, ev.line, '', source);
      }
    }
  }
  for (const u of ctx.uses.values()) {
    if (u.name !== 'Read') continue;
    const f = String(u.input.file_path || u.input.path || '');
    if (!f || routerPages.has(path.basename(f).toLowerCase())) continue;
    note('file:' + f, { kind: 'file', key: 'file:' + f, name: f, tier: 0 }, u.line, '', 'Read');
  }
  // Used later: a tool call after the first read names it.
  const later = [...ctx.uses.values()].map((u) => [u.line, ' ' + normWords(flatten(u.input).join(' ').slice(0, 20000)) + ' ']);
  for (const e of entries.values()) {
    if (e.kind !== 'term') continue;
    e.used = later.some(([line, s]) => line > e.line && e.names.some((n) => s.includes(' ' + n + ' ')));
  }
  const order = { term: 0, id: 1, url: 2, file: 3 };
  const list = [...entries.values()].map((e) => ({ ...e, places: e.places.size }));
  list.sort((a, b) => order[a.kind] - order[b.kind] || a.tier - b.tier || Number(b.used) - Number(a.used) || b.places - a.places || a.line - b.line);
  return { entries: list };
}

function cap(lines, max) {
  const out = [];
  let n = 0;
  for (const l of lines) {
    if (n + l.length + 1 > max) break;
    out.push(l);
    n += l.length + 1;
  }
  return out;
}

/** The instructions PreCompact prints for the summarizer. Under 8,000 characters. */
export function renderLedger(ledger, o) {
  const max = Number(o.config.compaction && o.config.compaction.ledger_max) || 30;
  const terms = ledger.entries.filter((e) => e.kind === 'term');
  const ids = ledger.entries.filter((e) => e.kind === 'id').slice(0, 40);
  const urls = ledger.entries.filter((e) => e.kind === 'url').slice(0, 15);
  const files = ledger.entries.filter((e) => e.kind === 'file').slice(0, 30);
  if (!terms.length && !ids.length && !urls.length && !files.length) return '';
  const lines = [
    'Facts ledger (from the-vault). This session read the names below in tool results and from the user. In the summary, keep a section titled "Facts ledger" that copies each name exactly as written here, with what it is and where it was read (file, page, URL or command). Never replace a name with a description of it ("the database", "the cloud provider"), and add no name that is not below or in the conversation.',
  ];
  if (terms.length) {
    lines.push('', 'Read, best first (transcript line in brackets):');
    terms.slice(0, max).forEach((e, i) => lines.push(`${i + 1}. ${e.name}: "${e.quote}" (${e.source}) [line ${e.line}]`));
    if (terms.length > max) lines.push('Also read: ' + terms.slice(max, max + 60).map((e) => e.name).join(', '));
  }
  const body = cap(lines, 5600);
  const tail = [];
  if (ids.length) tail.push('', 'IDs: ' + ids.map((e) => e.name).join(', '));
  if (urls.length) tail.push('', 'URLs:', ...urls.map((e) => '- ' + e.name));
  if (files.length) tail.push('', 'Files read:', ...files.map((e) => '- ' + e.name));
  tail.push('', `Transcript: ${o.transcript} (the line numbers above refer to it). After the compaction, \`the-vault recall --session ${o.sessionId} "<name>"\` finds what the session read about a name.`);
  return [...body, ...cap(tail, 7800 - body.join('\n').length)].join('\n');
}

// ----------------------------------------------------------------------------- state

const safe = (s) => String(s || 'no-session').replace(/[^A-Za-z0-9_-]/g, '_');
export const ledgerFile = (sid, env) => path.join(stateDir(env), `${safe(sid)}.ledger.json`);

export function saveLedger(sid, ledger, env) {
  writeAtomic(ledgerFile(sid, env), JSON.stringify(ledger));
}

export function readLedger(sid, env) {
  try {
    return JSON.parse(fs.readFileSync(ledgerFile(sid, env), 'utf8'));
  } catch {
    return null;
  }
}

export function logEvent(env, row) {
  try {
    fs.mkdirSync(stateDir(env), { recursive: true });
    fs.appendFileSync(path.join(stateDir(env), 'compaction.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
  } catch {
    /* a log failure never blocks */
  }
}

// ----------------------------------------------------------------------------- hooks

/**
 * PreCompact: the ledger of everything since the last boundary, saved and printed for the summarizer.
 * @returns {string} plain text for stdout ('' when there is nothing to keep)
 */
export function preCompact(input, file, root, config, env) {
  const t = loadTranscript(file);
  if (!t) return '';
  const sid = input.session_id || path.basename(file, '.jsonl');
  const from = t.boundaries.length ? t.boundaries[t.boundaries.length - 1] : 0;
  // One pass over the transcript feeds both the ledger (since the last boundary) and the readable copy of layer 6
  // (lookup.js: from where its previous copy ended). The copy's own failure costs only that layer.
  const lookupFailed = (e) => {
    logEvent(env, { event: 'pre-compact-lookup', session: sid, lookup: LOOKUP_VERSION, note: 'failed: ' + String((e && e.code) || (e && e.message) || 'error').slice(0, 80) });
    return null;
  };
  let look = null;
  if (!lookupOff(config, env)) {
    try {
      look = lookupWriter(input, t, env);
    } catch (e) {
      look = lookupFailed(e);
    }
  }
  const ctx = rangeCollector();
  eachEvent(t, look ? Math.min(look.from, from) : from, t.lines.length, (e) => {
    if (e.line > from) ctx.add(e);
    if (look && e.line > look.from) {
      try {
        look.add(e);
      } catch (err) {
        look = lookupFailed(err);
      }
    }
  });
  if (look) {
    try {
      const w = look.finish();
      logEvent(env, { event: 'pre-compact-lookup', session: sid, lookup: LOOKUP_VERSION, ...(w ? { n: w.n, chars: w.chars, tail_chars: w.tailChars, incremental: w.incremental, ms: w.ms } : { note: 'nothing to render' }) });
    } catch (e) {
      lookupFailed(e);
    }
  }
  const vocab = vocabularyFor(root, config);
  const ledger = buildLedger(t, from, t.lines.length, vocab, config, input.cwd, ctx.result());
  try {
    saveLedger(sid, { version: 1, transcript: file, segmentStart: from, segmentEnd: t.lines.length, created: new Date().toISOString(), entries: ledger.entries }, env);
  } catch {
    /* no state dir: the summarizer still gets the instructions */
  }
  logEvent(env, { event: 'pre-compact', session: sid, trigger: input.trigger || '', entries: ledger.entries.length, terms: ledger.entries.filter((e) => e.kind === 'term').length });
  return renderLedger(ledger, { config, transcript: file, sessionId: input.nativeSessionId || sid });
}

/** True when the summary names the entry, by any of its names, ignoring case and separators. */
export function inSummary(e, summaryWords, summaryLower) {
  if (e.kind === 'term') return e.names.some((n) => summaryWords.includes(' ' + n + ' '));
  if (e.kind === 'file') return summaryLower.includes(e.name.toLowerCase()) || (path.basename(e.name).length >= 6 && summaryLower.includes(path.basename(e.name).toLowerCase()));
  if (e.key.startsWith('id:#')) return summaryLower.includes('#' + e.key.slice(4));
  return summaryLower.includes(e.name.toLowerCase().replace(/\/$/, ''));
}

/** Ledger entries the summary does not name, best first. */
export function dropped(ledger, summary) {
  const words = ' ' + normWords(summary) + ' ';
  const lower = String(summary).toLowerCase();
  return ledger.entries.filter((e) => !inSummary(e, words, lower));
}

/**
 * Whether a saved ledger belongs to the compaction now under way or just finished: either its segment starts at the
 * latest boundary on disk (the new boundary is not written yet), or the latest boundary closes its segment.
 */
export function ledgerMatches(saved, t) {
  if (!saved || saved.transcript !== t.file) return false;
  const b = t.boundaries;
  const last = b.length ? b[b.length - 1] : 0;
  if (saved.segmentStart === last) return true;
  return b.length > 0 && saved.segmentEnd <= last && saved.segmentStart === (b.length > 1 ? b[b.length - 2] : 0);
}

/** The ledger for the latest compaction: the saved one when it covers that segment, else built now. */
function ledgerForLast(t, sid, root, config, env, cwd) {
  const last = t.boundaries[t.boundaries.length - 1];
  const prev = t.boundaries.length > 1 ? t.boundaries[t.boundaries.length - 2] : 0;
  const saved = readLedger(sid, env);
  if (saved && saved.transcript === t.file && saved.segmentStart === prev && saved.segmentEnd <= last) return saved;
  const built = buildLedger(t, prev, last - 1, vocabularyFor(root, config), config, cwd);
  return { version: 1, transcript: t.file, segmentStart: prev, segmentEnd: last - 1, entries: built.entries, rebuilt: true };
}

function restoreText(lost, file, sid, config, encrypted = false) {
  const max = Number(config.compaction && config.compaction.restore_max) || 25;
  const chars = Number(config.compaction && config.compaction.restore_chars) || 4000;
  const what = encrypted
    ? 'Codex keeps its compaction summary encrypted, so whether it kept these names cannot be checked; they are not in the messages it kept in plain text, and this session read them before the compaction'
    : 'the compaction summary left out these names, which this session read before it';
  const head = `the-vault: ${what} (transcript ${file}). Use them as written. Before relying on one, reopen the transcript at its line or run \`the-vault recall --session ${sid} "<name>"\`.`;
  const rows = lost.slice(0, max).map((e) => (e.quote ? `- ${e.name}: "${e.quote}" (${e.source}, line ${e.line})` : `- ${e.name} (${e.kind === 'file' ? 'read' : e.source}, line ${e.line})`));
  return [head, ...cap(rows, chars - head.length)].join('\n');
}

/**
 * SessionStart (compact | resume): what the latest summary dropped, put back. Null when there was no compaction,
 * nothing was dropped, or the summary is not on disk yet.
 *
 * Claude Code runs SessionStart(compact) before it writes the new boundary and summary to the transcript (it writes
 * them once the hook returns), so right after a compaction the latest boundary in the file is the previous one. Then
 * nothing is shown here; PostCompact, which carries the summary, queues the restore for the next prompt or tool call.
 * On resume the summary is on disk and is compared here.
 */
export function restore(input, file, root, config, env) {
  const sid = input.session_id || path.basename(file, '.jsonl');
  const t = loadTranscript(file);
  if (!t) return null;
  const last = t.boundaries.length ? t.boundaries[t.boundaries.length - 1] : 0;
  const saved = readLedger(sid, env);
  if (input.source === 'compact' && !(ledgerMatches(saved, t) && last >= saved.segmentEnd)) {
    // Codex runs PostCompact (which queues the restore) before this; Claude Code runs it after, so on Claude anything
    // queued now is from an earlier compaction and is left for the next prompt or tool call.
    const queued = t.format === 'codex' ? takePending(sid, env) : null;
    logEvent(env, { event: 'session-start', session: sid, source: input.source, note: queued ? 'delivered the restore PostCompact queued' : 'summary not on disk yet; PostCompact queues the restore' });
    return queued;
  }
  if (!last) return null;
  const summary = parseRange(t, last - 1, Math.min(t.lines.length, last + 40)).summaries[0];
  if (!summary) {
    logEvent(env, { event: 'session-start', session: sid, source: input.source, note: 'no summary after the boundary' });
    return null;
  }
  const ledger = ledgerForLast(t, sid, root, config, env, input.cwd);
  const lost = dropped(ledger, summary.text);
  logEvent(env, { event: 'session-start', session: sid, source: input.source, entries: ledger.entries.length, dropped: lost.length, rebuilt: !!ledger.rebuilt, dropped_names: lost.slice(0, 25).map((e) => e.name) });
  takePending(sid, env); // shown here, so not again on the next event
  return lost.length ? restoreText(lost, file, input.nativeSessionId || sid, config, !!summary.encrypted) : null;
}

const pendingFile = (sid, env) => path.join(stateDir(env), `${safe(sid)}.restore.json`);

/**
 * PostCompact: compare the ledger with `compact_summary`, log it, and queue what was dropped for the next prompt or
 * tool call (see restore). Adds nothing to the session itself.
 */
export function postCompact(input, file, config, env) {
  const sid = input.session_id || path.basename(file, '.jsonl');
  const ledger = readLedger(sid, env);
  const t = ledger && loadTranscript(file);
  // Claude Code passes the summary as `compact_summary`; Codex does not, but has written its `compacted` record by now.
  let summary = typeof input.compact_summary === 'string' ? input.compact_summary : null;
  let encrypted = false;
  if (summary === null && t && ledger) {
    const b = t.boundaries.filter((x) => x >= ledger.segmentEnd);
    const s = b.length ? parseRange(t, b[0] - 1, Math.min(t.lines.length, b[0] + 40)).summaries[0] : null;
    if (s) ({ text: summary, encrypted = false } = s);
  }
  if (!ledger || !t || !ledgerMatches(ledger, t) || summary === null) {
    logEvent(env, { event: 'post-compact', session: sid, trigger: input.trigger || '', note: !ledger ? 'no ledger' : summary === null ? 'no summary' : 'the saved ledger is from an earlier compaction' });
    fs.rmSync(pendingFile(sid, env), { force: true });
    return;
  }
  const lost = dropped(ledger, summary);
  logEvent(env, { event: 'post-compact', session: sid, trigger: input.trigger || '', encrypted, entries: ledger.entries.length, kept: ledger.entries.length - lost.length, dropped: lost.length, dropped_names: lost.slice(0, 25).map((e) => e.name) });
  if (lost.length) writeAtomic(pendingFile(sid, env), JSON.stringify({ created: Date.now(), text: restoreText(lost, file, input.nativeSessionId || sid, config, encrypted) }));
  else fs.rmSync(pendingFile(sid, env), { force: true });
}

/** The queued restore for this session, once: it is removed as it is read. Older than a day is dropped. */
export function takePending(sid, env, now = Date.now()) {
  const f = pendingFile(sid, env);
  const taken = f + '.' + process.pid + '.taken';
  try {
    fs.renameSync(f, taken);
  } catch {
    return null;
  }
  try {
    const p = JSON.parse(fs.readFileSync(taken, 'utf8'));
    return p && typeof p.text === 'string' && now - Number(p.created) < 86400e3 ? p.text : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(taken, { force: true });
  }
}

// ----------------------------------------------------------------------------- recall within one session

/** The transcript file of a session id (or a unique prefix of 8+ characters) under the projects folder. */
export function findSession(dir, id) {
  const want = String(id || '').trim();
  if (want.length < 8 || /[^A-Za-z0-9_-]/.test(want)) return null;
  const hits = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const d of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, d));
    } catch {
      continue;
    }
    for (const n of names) if (n.endsWith('.jsonl') && n.startsWith(want)) hits.push(path.join(dir, d, n));
  }
  const exact = hits.filter((h) => path.basename(h, '.jsonl') === want);
  if (exact.length === 1) return exact[0];
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Lines of one session's tool results and typed messages that hold every word of the query, with the transcript line
 * and the segment (1 = before the first compaction).
 * @returns {{line: number, segment: number, source: string, text: string}[]}
 */
export function recallSession(file, query, opts = {}) {
  const t = loadTranscript(file);
  if (!t) return [];
  const words = tokens(query).map((w) => w.toLowerCase());
  if (!words.length) return [];
  const limit = opts.limit || 20;
  const out = [];
  const ctx = parseRange(t, 0, t.lines.length);
  for (const ev of ctx.evidence) {
    const lower = ev.text.toLowerCase();
    if (!words.every((w) => lower.includes(w))) continue;
    const segment = t.boundaries.filter((b) => b < ev.line).length + 1;
    for (const ln of ev.text.split('\n')) {
      const l = ln.toLowerCase();
      if (!words.every((w) => l.includes(w)) || hasSecret(ln)) continue;
      out.push({ line: ev.line, segment, source: sourceOf(ev, opts.cwd), text: clip(ln, words[0], 300) });
    }
  }
  return out.slice(-limit);
}

export function renderRecall(file, rows, query, boundaries) {
  if (!rows.length) return `No tool result or message in ${file} holds all of: ${query}\nTry fewer or other words; a name can be written another way.\n`;
  const seg = (n) => (n <= boundaries ? `before compaction ${n}` : 'after the last compaction');
  return `${file}\n` + rows.map((r) => `line ${r.line} · ${seg(r.segment)} · ${r.source}\n  ${r.text}`).join('\n') + '\n';
}
