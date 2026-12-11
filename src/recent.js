import { catalog, within } from './hosts/index.js';
import { hasSecret } from './privacy.js';
import { summarize as claudeSummary, cleanRecent } from './hosts/claude.js';
import { summarize as codexSummary } from './hosts/codex.js';
export { projectsDir, privateFile, encodeCwd, cleanRecent as clean, summarize } from './hosts/claude.js';

export function recent(opts = {}) {
  const k = opts.k ?? 5;
  if (!Number.isInteger(k) || k < 1) return [];
  const days = opts.days ?? 3;
  const now = opts.now ?? Date.now();
  const sources = catalog(opts.root, opts.config, { ...opts, now, purpose: 'recall', minMtime: now - days * 86400000 });
  const scope = opts.env?.VAULT_RECALL_SCOPE === 'repo' || (!opts.env && process.env.VAULT_RECALL_SCOPE === 'repo') ? 'repo' : opts.scope;
  if (scope === 'repo' && !opts.cwd) return [];
  const found = [];
  for (const source of sources) {
    if (scope === 'repo' && opts.cwd && (!source.cwd || !within(source.cwd, opts.cwd) || !within(opts.cwd, source.cwd))) continue;
    if (found.length >= k && new Date(source.mtime).toISOString() < found.map((r) => r.lastPromptAt).sort().reverse()[k - 1]) break;
    try {
      const row = source.host === 'claude' ? claudeSummary(source.file) : codexSummary(source.file, source);
      if (!row || Date.parse(row.lastPromptAt) < now - days * 86400000) continue;
      found.push({ ...row, branch: hasSecret(row.branch) ? null : row.branch, host: source.host, sessionKey: source.sessionKey, prompts: row.prompts.map((p) => cleanRecent(p, 220)), firstPrompt: row.firstPrompt && cleanRecent(row.firstPrompt, 220), lastReply: row.lastReply && cleanRecent(row.lastReply, 400) });
    } catch {
      // A file can disappear between discovery and the bounded read.
    }
  }
  return found.sort((a, b) => b.lastPromptAt.localeCompare(a.lastPromptAt) || a.sessionKey.localeCompare(b.sessionKey)).slice(0, k);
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
    return `No other interactive session with a typed prompt was found on this machine in the last ${days} days. This list can be incomplete (other machines, or transcripts that were cleaned up), so it is not proof nothing was discussed: check the vault (the-vault search, log.md) before saying so.`;
  }
  const out = ['Recent sessions on this machine, newest first (this session excluded; read live from the transcripts):'];
  rows.forEach((r, i) => {
    let where = r.repo || '?';
    if (r.branch && r.branch !== 'HEAD') where += ` @ ${r.branch}`;
    let head = `${i + 1}. ${when(r.lastPromptAt, now)} · ${where} · session ${r.sessionId.slice(0, 8)} [${r.host || 'claude'}]`;
    if (r.title) head += ` · ${r.title}`;
    out.push(head);
    if (r.firstPrompt) out.push(`   started with: "${r.firstPrompt}"`);
    for (const p of r.prompts) out.push(`   you said: "${p}"`);
    if (r.lastReply) out.push(`   last reply: "${r.lastReply}"`);
  });
  return out.join('\n');
}
