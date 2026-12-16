import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateDir } from './triggers.js';
import { writeAtomic } from './delivery.js';
import { hasSecret } from './privacy.js';
import { loadTranscript, parseRange, flatten, shellText, segments, isListing, routerPagesOf, scanTerms, vocabularyFor, isCommon, sourceOf, logEvent } from './compaction.js';

/**
 * Layer 4 of docs/spec/compaction.md: on an outward write in a session that has been compacted, (a) name the
 * product-like phrases the session never read, and (b) show what the session read before the compaction about the
 * vault terms the write names. Warns only.
 */

const FILE_BYTES = 64 * 1024;

const WRITE_SEGMENT = [
  /^gh\s+(pr|issue)\s+(create|edit|comment|review|close|reopen)\b/,
  /^gh\s+(release|gist)\s+(create|edit)\b/,
  /^glab\s+(mr|issue)\s+(create|update|note)\b/,
];

/** Whether one simple command writes to something other people see. */
function writes(seg, raw) {
  if (WRITE_SEGMENT.some((r) => r.test(seg))) return true;
  if (/^gh\s+api\s+graphql\b/.test(seg)) return /\bmutation\b/.test(raw);
  if (/^gh\s+api\b/.test(seg)) {
    const m = seg.match(/(?:-X|--method)[\s=]*(\w+)/);
    if (m) return /^(POST|PATCH|PUT)$/i.test(m[1]);
    return /\s(-f|-F|--field|--raw-field|--input)[\s=]/.test(seg + ' ');
  }
  if (/^curl\b/.test(seg)) {
    if (/\s(-G|--get)\b/.test(seg)) return false;
    const m = seg.match(/(?:-X|--request)[\s=]*(\w+)/);
    if (m) return /^(POST|PATCH|PUT)$/i.test(m[1]);
    return /\s(-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-T|--upload-file)(?=[\s=@])/.test(seg + ' ');
  }
  if (/^(http|https|xh)\s/.test(seg)) return /\s(POST|PATCH|PUT)\s/i.test(seg + ' ');
  return false;
}

const MCP_WRITE = /(^|[_-])(send|post|create|update|edit|reply|comment|publish|upsert|add)([_-]|$)/i;

/** For `for v in a b c; do ...` lines: each loop variable and its words. */
function loopVars(cmd) {
  const vars = new Map();
  for (const m of String(cmd).matchAll(/\bfor\s+(\w+)\s+in\s+([^;\n]+?)\s*;?\s*(?:do\b|\n)/g)) vars.set(m[1], m[2].trim().split(/\s+/));
  return vars;
}

/** Files a command sends as a body: --body-file, --input, --file, -F, -T, and @file data. Loop variables expanded. */
export function sentFiles(cmd) {
  const s = String(cmd);
  const raw = [];
  const value = `(?:"([^"\n]+)"|'([^'\n]+)'|([^\\s'";|&)]+))`;
  for (const m of s.matchAll(new RegExp(`(?:^|\\s)(?:--body-file|--input|--file|--upload-file|-F|-T)(?:\\s+|=)${value}`, 'g'))) raw.push(m[1] ?? m[2] ?? m[3]);
  for (const m of s.matchAll(new RegExp(`(?:^|\\s)(?:-d|--data|--data-raw|--data-binary|--json|-f|--field|--raw-field|--form)(?:\\s+|=)?${value}`, 'g'))) {
    const v = m[1] ?? m[2] ?? m[3];
    if (v.includes('@')) raw.push(v);
  }
  const vars = loopVars(s);
  const out = new Set();
  for (let r of raw) {
    r = r.includes('=@') ? r.slice(r.indexOf('=@') + 2) : r.replace(/^@/, '');
    if (!r || r === '-' || r.includes('=') || /^https?:/.test(r)) continue;
    if (/^~[\\/]/.test(r)) r = path.join(os.homedir(), r.slice(2));
    const v = r.match(/\$\{?(\w+)\}?/);
    if (v && vars.has(v[1])) for (const w of vars.get(v[1])) out.add(r.replace(/\$\{?\w+\}?/, w));
    else if (!v) out.add(r);
  }
  return [...out];
}

function readCapped(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, FILE_BYTES));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

const dropTargets = (s) => String(s).replace(/https?:\/\/\S+/g, ' ').replace(/(?:^|\s)(?:--repo|-R)(?:\s+|=)\S+/g, ' ');
const openJson = (s) => flatten(s).join('\n');

/**
 * The text an outward write sends, or null when the call is not an outward write.
 * @returns {{kind: 'bash'|'mcp'|'page', body: string} | null}
 */
export function outwardBody(input, root, config) {
  const ti = input.tool_input || {};
  const name = String(input.tool_name || '');
  if (name === 'Bash') {
    const cmd = shellText(ti.command || '');
    if (!segments(cmd).some((seg) => writes(seg, cmd))) return null;
    const cwd = input.toolCwd || input.cwd || root;
    const parts = [openJson(dropTargets(cmd))];
    for (const m of cmd.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g)) {
      const q = (m[1] ?? m[2] ?? '').trim();
      if (q.startsWith('{') || q.startsWith('[')) parts.push(openJson(q));
    }
    for (const f of sentFiles(cmd)) parts.push(openJson(dropTargets(readCapped(path.resolve(cwd, f)))));
    return { kind: 'bash', body: parts.join('\n') };
  }
  if (name.startsWith('mcp__')) {
    const tool = name.split('__').pop();
    if (!MCP_WRITE.test(tool.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))) return null;
    return { kind: 'mcp', body: flatten(ti).map(dropTargets).join('\n') };
  }
  if (name === 'apply_patch' && Array.isArray(input.fileTargets)) {
    // Codex edits files with a patch: the lines it adds to curated pages are the body.
    const wiki = path.join(root, config.dirs.wiki) + path.sep;
    const text = input.fileTargets.filter((f) => String(f.path).startsWith(wiki) && String(f.path).endsWith('.md')).map((f) => f.content || '').join('\n');
    return text.trim() ? { kind: 'page', body: text } : null;
  }
  if (['Write', 'Edit', 'MultiEdit'].includes(name)) {
    const fp = ti.file_path || ti.path;
    if (!fp) return null;
    const abs = path.resolve(input.cwd || root, String(fp));
    const wiki = path.join(root, config.dirs.wiki) + path.sep;
    if (!abs.startsWith(wiki) || !abs.endsWith('.md')) return null;
    const text = name === 'Write' ? ti.content : name === 'Edit' ? ti.new_string : (ti.edits || []).map((e) => e && e.new_string).join('\n');
    return typeof text === 'string' && text.trim() ? { kind: 'page', body: text } : null;
  }
  return null;
}

// ----------------------------------------------------------------------------- (a) named but never read

const WORD = "[A-Z][A-Za-z0-9]*(?:['’]s)?";
const RUN_RE = new RegExp(`(?<![\\w./\\-@#$'’])${WORD}(?: ${WORD})+(?![\\w\\-])`, 'g');

/**
 * Phrases of two to four capitalized words that look like a product name. A possessive ends a phrase and is read
 * without the 's; a leading common word is dropped; a run of five or more words is a title, not a name.
 */
export function productPhrases(body) {
  const out = new Set();
  for (const full of String(body).split('\n')) {
    if (full.length > 2000 || /^\s*#/.test(full) || /\b(Co-Authored-By|Signed-off-by|Generated with|Reviewed-by)\b/i.test(full)) continue;
    const line = full
      .replace(/^\s*(?:[-*>]\s+)?(?:\*\*[^*\n]{1,60}\*\*:?|__[^_\n]{1,60}__:?|[A-Z][\w ]{0,40}:)\s*/, ' ') // a "Label:" lead-in
      .replace(/\[[^\]\n]{1,80}\]\([^)\s]+\)/g, ' '); // link text sits next to its own source
    for (const m of line.matchAll(RUN_RE)) {
      const groups = [[]];
      for (const w of m[0].split(' ')) {
        const poss = /['’]s$/.test(w);
        groups[groups.length - 1].push(poss ? w.slice(0, -2) : w);
        if (poss) groups.push([]);
      }
      for (let g of groups) {
        if (g.length && isCommon(g[0])) g = g.slice(1);
        if (g.length < 2 || g.length > 4 || g.every(isCommon)) continue;
        out.add(g.join(' '));
      }
    }
  }
  return [...out].slice(0, 64);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Which phrases no tool result, typed message or attached file contained before the agent first wrote them.
 * Raw lines are searched first, so only lines that hold a phrase are parsed.
 */
export function neverRead(t, phrases) {
  if (!phrases.length) return [];
  const rx = phrases.map((p) => ({ p, re: new RegExp(`(?<![A-Za-z0-9])${esc(p).replace(/ /g, '\\s+')}(?![A-Za-z0-9])`, 'i') }));
  // Raw JSON lines escape new lines and tabs as \n and \t: the pre-filter has no word boundary and accepts them.
  const any = new RegExp(phrases.map((p) => esc(p).replace(/ /g, '(?:\\s|\\\\[ntr])+')).join('|'), 'i');
  const state = new Map(phrases.map((p) => [p, { read: false, written: false }]));
  for (let i = 0; i < t.lines.length; i++) {
    const l = t.lines[i];
    if (!l || !any.test(l)) continue;
    const ctx = parseRange(t, i, i + 1);
    for (const { p, re } of rx) {
      const s = state.get(p);
      if (s.read) continue;
      // After the agent first wrote it, a tool result may only echo the write back (gh pr view), so only the user
      // naming it counts as a read from then on.
      if (ctx.evidence.some((e) => (!s.written || e.kind === 'user') && re.test(e.text))) s.read = true;
      else if (ctx.written.some((w) => re.test(w.text))) s.written = true;
    }
  }
  return phrases.filter((p) => !state.get(p).read);
}

// ----------------------------------------------------------------------------- (b) what was read before

function factsFile(sid, env) {
  return path.join(stateDir(env), `${String(sid || 'no-session').replace(/[^A-Za-z0-9_-]/g, '_')}.compaction-facts.json`);
}

/** Lines read before `boundary` that name the term, newest first, at most `max`, listings skipped. */
function readBefore(t, boundary, term, matcher, routerPages, cwd, max = 3) {
  const names = [term.id, ...term.alt, ...term.hidden].map((n) => (String(n).match(/[A-Za-z0-9]+/g) || []).join('[^A-Za-z0-9]+')).filter(Boolean);
  if (!names.length) return [];
  const any = new RegExp(names.join('|'), 'i');
  const out = [];
  for (let i = boundary - 2; i >= 0 && out.length < max; i--) {
    const l = t.lines[i];
    if (!l || !any.test(l)) continue;
    const ctx = parseRange(t, i, i + 1);
    for (const ev of ctx.evidence) {
      if (ev.kind === 'tool' && !ev.tool) {
        const id = (l.match(/"(?:tool_use_id|call_id)":"([^"]+)"/) || [])[1];
        if (id) {
          const use = findUse(t, i, id);
          if (use) Object.assign(ev, { tool: use.name, input: use.input });
        }
      }
      if (isListing(ev, routerPages) || hasSecret(ev.text.slice(0, 65536))) continue;
      for (const ln of ev.text.split('\n')) {
        const h = scanTerms(ln, matcher);
        if (!h.has(term.id) || h.size >= 4) continue;
        out.push({ line: ev.line, source: sourceOf(ev, cwd), text: ln.replace(/\s+/g, ' ').trim().slice(0, 200) });
        break;
      }
      if (out.length >= max) break;
    }
  }
  return out;
}

function findUse(t, from, id) {
  const needle = `"${id}"`;
  for (let i = from - 1; i >= 0 && i > from - 5000; i--) {
    if (!t.lines[i].includes(needle)) continue;
    const u = parseRange(t, i, i + 1).uses.get(id);
    if (u) return u;
  }
  return null;
}

function readPagesBefore(t, boundary, root) {
  const seen = new Set();
  for (let i = 0; i < boundary - 1; i++) {
    if (!t.lines[i].includes('"name":"Read"')) continue;
    for (const u of parseRange(t, i, i + 1).uses.values()) {
      if (u.name !== 'Read') continue;
      const f = String(u.input.file_path || u.input.path || '');
      if (f) seen.add(path.resolve(root, f));
    }
  }
  return seen;
}

/**
 * PreToolUse context for an outward write in a compacted session, or null.
 * @param {any} input @param {string} file the session transcript (already checked to be under the projects folder)
 */
export function outwardWarning(input, file, root, config, env) {
  const w = outwardBody(input, root, config);
  if (!w || hasSecret(w.body)) return null;
  const t = loadTranscript(file);
  if (!t || !t.boundaries.length) return null;
  const boundary = t.boundaries[t.boundaries.length - 1];
  const vocab = vocabularyFor(root, config);
  const named = new Map();
  for (const ln of w.body.split('\n')) for (const [id, h] of scanTerms(ln, vocab.matcher)) if (!named.has(id)) named.set(id, h.term);
  const termWords = (p) => {
    const h = scanTerms(p, vocab.matcher);
    if (!h.size) return false;
    let covered = 0;
    for (const x of h.values()) covered += x.len;
    return covered >= p.replace(/ /g, '').length;
  };
  const phrases = productPhrases(w.body).filter((p) => !termWords(p));
  const unread = neverRead(t, phrases);

  const sid = input.session_id || path.basename(file, '.jsonl');
  const sf = factsFile(sid, env);
  let st = { boundary, shown: [] };
  try {
    const s = JSON.parse(fs.readFileSync(sf, 'utf8'));
    if (s.boundary === boundary) st = s;
  } catch {
    /* first time after this compaction */
  }
  const subjects = [...named.values()].filter((term) => unread.length || !st.shown.includes(term.id)).slice(0, 6);
  const facts = [];
  if (subjects.length) {
    const routerPages = routerPagesOf(config);
    const seenPages = readPagesBefore(t, boundary, root);
    for (const term of subjects) {
      const lines = readBefore(t, boundary, term, vocab.matcher, routerPages, input.cwd);
      const pages = [...new Set(term.pages)].sort((a, b) => Number(seenPages.has(path.join(root, b))) - Number(seenPages.has(path.join(root, a)))).slice(0, 4);
      if (!lines.length && !pages.length) continue;
      facts.push([
        `${term.id}${term.def ? ` (${term.def.slice(0, 120)})` : ''}`,
        ...lines.map((l) => `- line ${l.line} (${l.source}): "${l.text}"`),
        ...(pages.length ? [`- pages: ${pages.map((p) => p + (seenPages.has(path.join(root, p)) ? ' (opened before the compaction)' : '')).join(', ')}`] : []),
      ].join('\n'));
    }
    st.shown = [...new Set([...st.shown, ...subjects.map((s) => s.id)])];
    try {
      writeAtomic(sf, JSON.stringify(st));
    } catch {
      /* state is best effort */
    }
  }
  if (!unread.length && !facts.length) return null;
  logEvent(env, { event: 'outward-write', session: sid, kind: w.kind, unread: unread.length, subjects: facts.length });
  const parts = [];
  if (unread.length) {
    parts.push(
      'the-vault (this session was compacted): this write names something no tool result, user message or attached file in this session contained before you wrote it:\n' +
        unread.map((p) => `- Named here but never read in this session: ${p}`).join('\n') +
        '\nA compaction summary can replace a name with a guess. Check each against a source before relying on it, and correct the write if it is wrong.'
    );
  }
  if (facts.length) parts.push(`What this session read before the compaction about the subjects this write names (transcript ${file}):\n\n` + facts.join('\n\n'));
  const text = parts.join('\n\n');
  return text.length > 4000 ? text.slice(0, 3999) + '…' : text;
}
