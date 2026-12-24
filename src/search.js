import fs from 'node:fs';
import path from 'node:path';
import { walk, rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';
import { sourceFiles } from './inbox.js';
import { loadVocabulary, expandQuery } from './vocabulary.js';
import { noteFiles, notesDir, readNote } from './notes.js';
import { norm } from './transcripts.js';

/**
 * Split text into lowercase search tokens. Splits on separators and case changes, and also keeps
 * a joined form of separated identifiers (retry_policy -> retry, policy, retrypolicy).
 * @param {string} s @returns {string[]}
 */
export function tokenize(s) {
  const out = [];
  for (const word of s.normalize('NFC').match(/[\p{L}\p{M}\p{N}]+(?:[_\-.][\p{L}\p{M}\p{N}]+)*/gu) || []) {
    const spaced = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    const parts = spaced.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
    for (const p of parts) out.push(p);
    if (parts.length > 1) out.push(parts.join(''));
    // A plain word written against another script or an emoji is still a word: Kafka in 使用Kafka集群.
    if (/[^\x00-\x7f]/.test(word)) for (const m of word.toLowerCase().matchAll(/[a-z0-9]+/g)) if (!parts.includes(m[0])) out.push(m[0]);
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
 * @param {{raw?: boolean, notes?: boolean}} opts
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
  const notes = (opts.notes === false ? [] : noteFiles(root, config)).map((file) => noteDoc(root, file)).filter(Boolean);
  return notes.concat(files.map((file) => {
    const text = fs.readFileSync(file, 'utf8');
    const fm = parseFrontmatter(text);
    const headings = [...fm.body.matchAll(/^#{1,6}\s+(.*)$/gm)].map((m) => m[1]);
    const title = headings[0] || path.basename(file, path.extname(file));
    const aboutList = asList(fm.data.about);
    const about = aboutList.join(' ');
    const stat = fs.statSync(file);
    return {
      lane: lane.has(file) ? 'source' : wikiSet.has(file) ? 'wiki' : 'raw',
      path: rel(root, file),
      type: fm.data.type ? String(fm.data.type) : null,
      title,
      verified: fm.data.verified ? String(fm.data.verified) : null,
      mtime: stat.mtimeMs,
      aboutList,
      body: fm.body,
      tf: {
        title: count(tokenize(title)),
        headings: count(tokenize(headings.join(' '))),
        about: count(tokenize(about + ' ' + asList(fm.data['applies-when']).join(' '))),
        body: count(tokenize(fm.body)),
      },
      len: tokenize(fm.body).length || 1,
    };
  }));
}

/** A person's own note. Its file name is its title, and its aliases and tags count like a page's subjects. */
function noteDoc(root, file) {
  let text;
  let stat;
  try {
    text = fs.readFileSync(file, 'utf8');
    stat = fs.statSync(file);
  } catch {
    return null; // removed or renamed while we looked: Obsidian is open
  }
  const n = readNote(text, file);
  const headings = [...n.body.matchAll(/^#{1,6}\s+(.*)$/gm)].map((m) => m[1]);
  const body = tokenize(n.body);
  return {
    lane: 'note',
    path: rel(root, file),
    type: 'your note',
    title: n.title,
    verified: null,
    mtime: stat.mtimeMs,
    aboutList: [],
    names: [n.title, ...n.aliases].map(norm),
    body: n.body,
    tf: { title: count(tokenize(n.title)), headings: count(tokenize(headings.join(' '))), about: count(tokenize([...n.aliases, ...n.tags].join(' '))), body: count(body) },
    len: body.length || 1,
  };
}

/** Score every doc for one set of query terms. Returns `[{d, score, matched}]` for docs that match at least one term. */
function scoreDocs(docs, terms) {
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
  return scored;
}

/**
 * Rank pages for a query. Pages matching every term come first; remaining slots are filled with
 * pages matching any term, flagged `partial`. With `expand` (the default) each alternate name of a vocabulary
 * term the query names is searched on its own and a page keeps its best score, so a page filed under one name is
 * found by another; pages tagged with a named term or anything below it in the hierarchy are included. The
 * returned array carries `notes` (a name that means two things here).
 * @param {string} root @param {any} config @param {string} query
 * @param {{limit?: number, raw?: boolean, now?: number, expand?: boolean, notes?: boolean}} [opts] `notes: false` leaves a person's own notes out
 */
export function search(root, config, query, opts = {}) {
  const limit = opts.limit ?? 8;
  const now = opts.now ?? Date.now();
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return Object.assign([], { notes: [] });
  const docs = loadDocs(root, config, opts);

  const byPath = new Map();
  const take = (scored, total, via) => {
    for (const { d, score, matched } of scored) {
      const full = matched === total;
      const cur = byPath.get(d.path);
      // A full match beats a partial one; between equals the higher score wins.
      if (!cur || (full && !cur.full) || (full === cur.full && score > cur.score)) byPath.set(d.path, { d, score, matched, total, full, via });
    }
  };
  // Asking for a note by its name or an alias finds that note first, however often other notes use the word.
  const asked = norm(query);
  take(scoreDocs(docs, terms).map((x) => (x.d.names?.includes(asked) ? { ...x, score: x.score + 100 } : x)), terms.length, null);

  let notes = [];
  if (opts.expand !== false) {
    const pages = docs.filter((d) => d.lane === 'wiki').map((d) => ({ rel: d.path, about: d.aboutList }));
    const vocab = loadVocabulary(root, config, pages);
    if (vocab.size) {
      const ex = expandQuery(vocab, query);
      notes = ex.notes;
      for (const alt of ex.queries) {
        const t = [...new Set(tokenize(alt))];
        if (t.length) take(scoreDocs(docs, t), t.length, alt);
      }
      // Pages tagged with a named term (or one below it) are on topic even when the words differ.
      const fullScores = [...byPath.values()].filter((x) => x.full).map((x) => x.score);
      const floor = (fullScores.length ? Math.min(...fullScores) : 1) * 0.5;
      for (const d of docs) {
        if (ex.tagged.has(d.path) && !byPath.has(d.path)) byPath.set(d.path, { d, score: floor, matched: terms.length, total: terms.length, full: true, via: ex.tagged.get(d.path) });
      }
    }
  }

  const dir = notesDir(root, config);
  if (dir && !fs.existsSync(dir)) notes = [...notes, `the notes folder ${dir} is missing, so only this vault was searched`];

  const all = [...byPath.values()];
  const full = all.filter((s) => s.full).sort((a, b2) => b2.score - a.score);
  const some = all.filter((s) => !s.full).sort((a, b2) => b2.matched / b2.total - a.matched / a.total || b2.score - a.score);
  const out = [...full, ...some].slice(0, limit).map(({ d, score, full: isFull, via }) => {
    const ageDays = Math.floor((now - (d.verified ? Date.parse(d.verified) || d.mtime : d.mtime)) / 86400000);
    return {
      path: d.path,
      lane: d.lane,
      type: d.type,
      title: d.title,
      verified: d.verified,
      score: Number(score.toFixed(3)),
      partial: !isFull,
      via: via || null,
      stale: ageDays > config.stale_days ? ageDays : null,
      snippets: snippets(d.body, terms),
    };
  });
  return Object.assign(out, { notes });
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
  const head = (results.notes || []).map((n) => `note: ${n}`);
  if (!results.length) {
    return `${head.length ? head.join('\n') + '\n' : ''}no matches for "${query}": retry with the concept, the artifact name and the system name\n`;
  }
  const lines = [...head];
  for (const r of results) {
    const meta = [r.type ? `[${r.type}]` : '', r.title].filter(Boolean).join(' ');
    lines.push(`${r.path} ${meta}${r.partial ? '  (partial match)' : ''}`);
    const notes = [];
    if (r.via) notes.push(`found via "${r.via}"`);
    if (r.lane === 'source') notes.push('source: not on a wiki page yet');
    if (r.verified) notes.push(`verified ${r.verified}`);
    if (r.stale) notes.push(`stale: ${r.stale}d old, re-check`);
    if (notes.length) lines.push(`  (${notes.join(' · ')})`);
    for (const s of r.snippets) lines.push(`  ... ${s}`);
  }
  return lines.join('\n') + '\n';
}
