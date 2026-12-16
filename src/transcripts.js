import * as claude from './hosts/claude.js';
import * as codex from './hosts/codex.js';
export { INTERACTIVE, INJECTED, MAX_FILE_BYTES, kindOf, clean, stripPasted, listTranscripts } from './hosts/claude.js';
export { catalog, resolveSource } from './hosts/index.js';

export function readSession(file, source, size) {
  if (source?.host === 'codex') return codex.readSession(file, source, size);
  const { turns, meta } = claude.readSession(file);
  return { ...meta, turns, meta };
}

export function readLessonSession(source) {
  if (source.host === 'claude') return claude.readLessonSession(source.file);
  return { events: codex.readSession(source.file, source).turns, cwd: source.cwd, teammate: source.teammate };
}

export function toolUses(file, source, size) {
  return source?.host === 'codex' ? codex.toolUses(file, source, size) : claude.toolUses(file);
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
export function sessionEdits(file, source, size) {
  const out = [];
  for (const [n, name, inp] of toolUses(file, source, size)) {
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
export function sessionWrites(file, source, size) {
  const out = [];
  for (const [n, name, inp] of toolUses(file, source, size)) {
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
export { readPrivate } from './hosts/claude.js';
