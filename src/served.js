import fs from 'node:fs';
import path from 'node:path';
import { INJECTED } from './transcripts.js';
import { stateFileFor } from './triggers.js';

const TAIL_BYTES = 4 * 1024 * 1024;
const NOT_PAGES = new Set(['vault.yaml', 'log.md']);

/** Last bytes of a file, cut at a line start. */
function tailLines(file) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    const n = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    const lines = buf.toString('utf8').split('\n');
    return size > n ? lines.slice(1) : lines;
  } finally {
    fs.closeSync(fd);
  }
}

function textOf(e) {
  const c = e.message && e.message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
}

/**
 * What the-vault gave the turn that just ended, read back from the transcript and the trigger log.
 * A turn starts at the last prompt the person typed. Returns null when nothing was served.
 * @param {string} transcript @param {string} root vault root @param {string} sessionId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{rules: string[], searches: number, pages: string[], stored: number} | null}
 */
export function servedThisTurn(transcript, root, sessionId, env = process.env) {
  const entries = [];
  for (const l of tailLines(transcript)) {
    if (!l) continue;
    try {
      entries.push(JSON.parse(l));
    } catch {
      /* a partial line */
    }
  }
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary) continue;
    const raw = textOf(e).trimStart();
    if (raw && !INJECTED.some((p) => raw.startsWith(p))) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const since = entries[start].timestamp || '';
  const rootAbs = path.resolve(root);
  const inVault = (p) => {
    const rel = path.relative(rootAbs, path.resolve(rootAbs, String(p || '')));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
  };
  const pages = new Set();
  let searches = 0;
  let stored = 0;
  for (const e of entries.slice(start + 1)) {
    if (e.type !== 'assistant' || e.isSidechain) continue;
    for (const b of (e.message && e.message.content) || []) {
      if (!b || b.type !== 'tool_use' || !b.input) continue;
      const inp = b.input;
      if (b.name === 'Bash') {
        // Only a command that runs the CLI counts: the text before any heredoc, with the CLI in command position.
        const head = String(inp.command || '').split('<<', 1)[0];
        const cli = '(?:^|[;&|(]\\s*)(?:node\\s+\\S*)?(?:\\S*/)?the-vault(?:\\.js)?["\']?\\s+';
        if (new RegExp(cli + 'search\\b').test(head)) searches++;
        if (new RegExp(cli + 'stage\\b').test(head)) stored++;
      } else if (b.name === 'Read') {
        const rel = inVault(inp.file_path);
        if (rel && !NOT_PAGES.has(rel) && rel.endsWith('.md')) pages.add(rel);
      } else if (b.name === 'Write' || b.name === 'Edit' || b.name === 'MultiEdit') {
        const rel = inVault(inp.file_path);
        if (rel && /^(inbox|raw|wiki)\//.test(rel)) stored++;
      }
    }
  }
  const rules = [];
  try {
    const st = JSON.parse(fs.readFileSync(stateFileFor(sessionId, env), 'utf8'));
    for (const f of st.log || []) if (f.ts >= since) rules.push(f.page);
  } catch {
    /* no triggers fired */
  }
  if (!rules.length && !searches && !pages.size && !stored) return null;
  return { rules: [...new Set(rules)], searches, pages: [...pages], stored };
}

/** One line for the person. The model never sees it. */
export function formatServed(s) {
  const parts = [];
  if (s.rules.length) parts.push(`rule from ${s.rules.join(', ')}`);
  if (s.searches) parts.push(`searched ${s.searches}×`);
  if (s.pages.length) parts.push(`read ${s.pages.length} page${s.pages.length > 1 ? 's' : ''}`);
  if (s.stored) parts.push(`stored ${s.stored}`);
  return `the-vault · ${parts.join(' · ')}`;
}
