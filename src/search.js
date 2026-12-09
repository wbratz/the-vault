import fs from 'node:fs';
import path from 'node:path';
import { walk, rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';
import { sourceFiles } from './inbox.js';

/**
 * Split text into lowercase search tokens. Splits on separators and case changes, and also keeps
 * a joined form of separated identifiers (retry_policy -> retry, policy, retrypolicy).
 * @param {string} s @returns {string[]}
 */
export function tokenize(s) {
  const out = [];
  for (const word of s.match(/[A-Za-z0-9]+(?:[_\-.][A-Za-z0-9]+)*/g) || []) {
    const spaced = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    const parts = spaced.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    out.push(...parts);
    if (parts.length > 1) out.push(parts.join(''));
  }
  return out;
}

function count(tokens) {
  const m = new Map();
  for (const t of tokens) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

/**
 * @param {string} root @param {any} config
 * @param {{raw?: boolean}} opts
 */
function loadDocs(root, config, opts) {
  const wikiFiles = walk(path.join(root, config.dirs.wiki));
  const learned = path.join(root, config.dirs.raw, 'session-knowledge');
  const rawFiles = opts.raw ? walk(path.join(root, config.dirs.raw), ['.md', '.txt']) : [];
  // The source lane: staged and routed sources no wiki page mentions yet stay in default search, so a note
  // told to a session a minute ago is findable. A page mentions a source by its vault-relative path or its
  // file name. Learned session knowledge is in the lane until integrate marks it, whatever cites it.
  const sources = sourceFiles(root, config);
  const wikiText = sources.length ? wikiFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n') : '';
  const lane = new Set();
  for (const f of sources) {
    if (f.startsWith(learned + path.sep) || (!wikiText.includes(rel(root, f)) && !wikiText.includes(path.basename(f)))) lane.add(f);
  }
  const files = [...new Set([...wikiFiles, ...rawFiles, ...(opts.raw ? sources : []), ...lane])];
  const wikiSet = new Set(wikiFiles);
  return files.map((file) => {
    const text = fs.readFileSync(file, 'utf8');
    const fm = parseFrontmatter(text);
    const headings = [...fm.body.matchAll(/^#{1,6}\s+(.*)$/gm)].map((m) => m[1]);
    const title = headings[0] || path.basename(file, path.extname(file));
    const about = asList(fm.data.about).join(' ');
    const stat = fs.statSync(file);
    return {
      lane: lane.has(file) ? 'source' : wikiSet.has(file) ? 'wiki' : 'raw',
      path: rel(root, file),
      type: fm.data.type ? String(fm.data.type) : null,
      title,
      verified: fm.data.verified ? String(fm.data.verified) : null,
      mtime: stat.mtimeMs,
      body: fm.body,
      tf: {
        title: count(tokenize(title)),
        headings: count(tokenize(headings.join(' '))),
        about: count(tokenize(about + ' ' + asList(fm.data['applies-when']).join(' '))),
        body: count(tokenize(fm.body)),
      },
      len: tokenize(fm.body).length || 1,
    };
  });
}

/**
 * Rank pages for a query. Pages matching every term come first; remaining slots are filled with
 * pages matching any term, flagged `partial`.
 * @param {string} root @param {any} config @param {string} query
 * @param {{limit?: number, raw?: boolean, now?: number}} [opts]
 */
export function search(root, config, query, opts = {}) {
  const limit = opts.limit ?? 8;
  const now = opts.now ?? Date.now();
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return [];
  const docs = loadDocs(root, config, opts);
  const N = docs.length || 1;
  const avgLen = docs.reduce((a, d) => a + d.len, 0) / N;
  const df = new Map(terms.map((t) => [t, docs.filter((d) => hasTerm(d, t)).length]));
  const k = 1.2;
  const b = 0.75;

  const scored = [];
  for (const d of docs) {
    let score = 0;
    let matched = 0;
    for (const t of terms) {
      const w = 3 * (d.tf.title.get(t) || 0) + 2 * (d.tf.headings.get(t) || 0) + 3 * (d.tf.about.get(t) || 0) + (d.tf.body.get(t) || 0);
      if (!w) continue;
      matched++;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += (idf * (w * (k + 1))) / (w + k * (1 - b + (b * d.len) / avgLen));
    }
    if (d.lane === 'source') score *= 0.6;
    if (matched) scored.push({ d, score, matched });
  }
  const all = scored.filter((s) => s.matched === terms.length).sort((a, b2) => b2.score - a.score);
  const some = scored.filter((s) => s.matched < terms.length).sort((a, b2) => b2.matched - a.matched || b2.score - a.score);
  const picked = [...all, ...some].slice(0, limit);
  return picked.map(({ d, score, matched }) => {
    const ageDays = Math.floor((now - (d.verified ? Date.parse(d.verified) || d.mtime : d.mtime)) / 86400000);
    return {
      path: d.path,
      lane: d.lane,
      type: d.type,
      title: d.title,
      verified: d.verified,
      score: Number(score.toFixed(3)),
      partial: matched < terms.length,
      stale: ageDays > config.stale_days ? ageDays : null,
      snippets: snippets(d.body, terms),
    };
  });
}

function hasTerm(d, t) {
  return d.tf.title.has(t) || d.tf.headings.has(t) || d.tf.about.has(t) || d.tf.body.has(t);
}

function snippets(body, terms) {
  const out = [];
  for (const line of body.split('\n')) {
    const toks = new Set(tokenize(line));
    if (terms.some((t) => toks.has(t)) && line.trim() && !line.startsWith('#')) {
      out.push(line.trim().slice(0, 160));
      if (out.length === 2) break;
    }
  }
  return out;
}

/** @param {ReturnType<typeof search>} results @param {string} query */
export function formatResults(results, query) {
  if (!results.length) {
    return `no matches for "${query}": retry with the concept, the artifact name and the system name\n`;
  }
  const lines = [];
  for (const r of results) {
    const meta = [r.type ? `[${r.type}]` : '', r.title].filter(Boolean).join(' ');
    lines.push(`${r.path} ${meta}${r.partial ? '  (partial match)' : ''}`);
    const notes = [];
    if (r.lane === 'source') notes.push('source: not on a wiki page yet');
    if (r.verified) notes.push(`verified ${r.verified}`);
    if (r.stale) notes.push(`stale: ${r.stale}d old, re-check`);
    if (notes.length) lines.push(`  (${notes.join(' · ')})`);
    for (const s of r.snippets) lines.push(`  ... ${s}`);
  }
  return lines.join('\n') + '\n';
}
