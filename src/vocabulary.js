import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yaml.js';

/**
 * The ontology layer: a controlled vocabulary the agent and the code share, so a fact filed under one name is found
 * by another.
 *   vocabulary/terms.yaml      id: "what it is"   or   id: {def, kind, ref}     kind: named | concept
 *   vocabulary/labels.yaml     id: {alt: [...], hidden: [...], not: [...]}      the thesaurus
 *   vocabulary/hierarchy.yaml  id: broader-id       or   id: [broader, ...]     the taxonomy
 *   vocabulary/candidates.yaml name: [page, ...]                                a concept waiting for a second page
 * `about` on a page names terms by id. The root `vocabulary.yaml` (id: def) is still read. Every file is optional.
 */

export const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const words = (s) => String(s).toLowerCase().match(/[a-z0-9]+/g) || [];

export const vocabDir = (root, config) => path.join(root, (config.dirs && config.dirs.vocabulary) || 'vocabulary');

function readYaml(file) {
  try {
    const y = parseYaml(fs.readFileSync(file, 'utf8'));
    return y && typeof y === 'object' ? y : {};
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    return { __error: e.message };
  }
}

const list = (v) => (v === null || v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(String).filter(Boolean));

/**
 * @typedef {{id: string, def: string, kind: 'named'|'concept'|'', ref: string, alt: string[], hidden: string[], not: string[], broader: string[], pages: string[], declared: boolean}} Term
 * @param {string} root @param {any} config
 * @param {{rel: string, about: string[]}[]} pages curated pages with their `about`
 * @returns {Map<string, Term> & {errors?: string[]}} keyed by normalized id
 */
export function loadVocabulary(root, config, pages = []) {
  const terms = new Map();
  const errors = [];
  const get = (id, declared) => {
    const k = norm(id);
    if (!terms.has(k)) terms.set(k, { id: String(id), def: '', kind: '', ref: '', alt: [], hidden: [], not: [], broader: [], pages: [], declared: false });
    const t = terms.get(k);
    if (declared) t.declared = true;
    return t;
  };
  const dir = vocabDir(root, config);
  for (const file of [path.join(root, 'vocabulary.yaml'), path.join(dir, 'terms.yaml')]) {
    const y = readYaml(file);
    if (y.__error) errors.push(`${path.basename(file)}: ${y.__error}`);
    for (const [id, v] of Object.entries(y)) {
      if (id === '__error') continue;
      const t = get(id, true);
      if (typeof v === 'string') t.def = v;
      else if (v && typeof v === 'object') {
        t.def = v.def ? String(v.def) : t.def;
        t.kind = v.kind === 'named' || v.kind === 'concept' ? v.kind : t.kind;
        t.ref = v.ref ? String(v.ref) : t.ref;
      }
    }
  }
  const labels = readYaml(path.join(dir, 'labels.yaml'));
  if (labels.__error) errors.push(`labels.yaml: ${labels.__error}`);
  for (const [id, v] of Object.entries(labels)) {
    if (id === '__error' || !v || typeof v !== 'object') continue;
    const t = get(id, false);
    t.alt.push(...list(v.alt));
    t.hidden.push(...list(v.hidden));
    t.not.push(...list(v.not));
  }
  const hier = readYaml(path.join(dir, 'hierarchy.yaml'));
  if (hier.__error) errors.push(`hierarchy.yaml: ${hier.__error}`);
  for (const [id, v] of Object.entries(hier)) {
    if (id === '__error') continue;
    get(id, false).broader.push(...list(v));
  }
  for (const p of pages) for (const a of p.about || []) get(a, false).pages.push(p.rel);
  if (errors.length) terms.errors = errors;
  return terms;
}

/** The term a name refers to: its id, an alternate label or a hidden label. Null when unknown. */
export function resolveTerm(terms, name) {
  const k = norm(name);
  if (terms.has(k)) return terms.get(k);
  for (const t of terms.values()) if ([...t.alt, ...t.hidden].some((l) => norm(l) === k)) return t;
  return null;
}

/** An id and every term below it in the hierarchy (the ids whose `broader` leads here). */
export function withNarrower(terms, id) {
  const out = new Set([norm(id)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [k, t] of terms) {
      if (!out.has(k) && t.broader.some((b) => out.has(norm(b)))) {
        out.add(k);
        grew = true;
      }
    }
  }
  return out;
}

/** Every name a term answers to: its id, alternates and hidden labels. */
export const namesOf = (t) => [t.id, ...t.alt, ...t.hidden];

/**
 * Expand a search query with its thesaurus alternates. A term is hit when the query contains its id or any label
 * as a run of whole words. Returns the extra queries (each is searched on its own, best score kept) and the
 * pages tagged with a hit term or anything below it.
 * @returns {{queries: string[], tagged: Map<string, string>, notes: string[]}}
 */
export function expandQuery(terms, query) {
  const q = ` ${words(query).join(' ')} `;
  const queries = [];
  const tagged = new Map();
  const notes = [];
  const seen = new Set([q.trim()]);
  for (const t of terms.values()) {
    const hitName = namesOf(t).find((n) => n && q.includes(` ${words(n).join(' ')} `));
    if (!hitName) continue;
    for (const n of namesOf(t)) {
      const w = words(n).join(' ');
      if (w && !seen.has(w)) {
        seen.add(w);
        queries.push(n);
      }
    }
    for (const k of withNarrower(terms, t.id)) for (const p of terms.get(k).pages) if (!tagged.has(p)) tagged.set(p, t.id);
    for (const other of t.not) notes.push(`"${hitName}" is ${t.id} here, not ${other}`);
  }
  return { queries, tagged, notes };
}

/** Problems with the vocabulary files and the `about` tags, for lint. @returns {{level: 'error'|'warning', path: string, message: string}[]} */
export function vocabularyProblems(root, config, terms, pages) {
  const out = [];
  const add = (level, p, message) => out.push({ level, path: p, message });
  for (const e of terms.errors || []) add('error', 'vocabulary', e);
  const declaredAny = [...terms.values()].some((t) => t.declared);
  // hierarchy: known ids, no cycles
  for (const t of terms.values()) {
    for (const b of t.broader) if (!terms.has(norm(b))) add('error', 'vocabulary/hierarchy.yaml', `${t.id}: broader term "${b}" is not a known term`);
    for (const n of t.not) if (!terms.has(norm(n))) add('warning', 'vocabulary/labels.yaml', `${t.id}: not: "${n}" is not a known term`);
    for (const n of t.not) {
      const o = terms.get(norm(n));
      if (o && !o.not.some((x) => norm(x) === norm(t.id))) add('warning', 'vocabulary/labels.yaml', `${t.id} says it is not ${o.id}, but ${o.id} does not say it is not ${t.id}`);
    }
  }
  for (const [k, t] of terms) {
    const seen = new Set();
    const walk = (id) => {
      for (const b of terms.get(norm(id)) ? terms.get(norm(id)).broader : []) {
        if (norm(b) === k) return true;
        if (seen.has(norm(b))) continue;
        seen.add(norm(b));
        if (walk(b)) return true;
      }
      return false;
    };
    if (walk(t.id)) add('error', 'vocabulary/hierarchy.yaml', `${t.id} is its own ancestor`);
  }
  // one label, one term, unless `not:` separates them; ids that differ only by separators or case need `not:` too
  const owners = new Map();
  for (const t of terms.values()) for (const n of [...t.alt, ...t.hidden]) {
    const k = norm(n);
    if (!owners.has(k)) owners.set(k, []);
    owners.get(k).push(t);
  }
  for (const [label, ts] of owners) {
    const uniq = [...new Set(ts.map((t) => t.id))];
    const real = (t) => t && (t.declared || t.alt.length || t.hidden.length || t.broader.length); // a bare tag on a page is not a term of its own
    const clash = terms.has(label) && real(terms.get(label)) && !uniq.includes(terms.get(label).id);
    if (uniq.length > 1 || clash) {
      const ids = [...new Set([...uniq, ...(clash ? [terms.get(label).id] : [])])];
      const separated = ids.every((a) => ids.every((b) => a === b || (terms.get(norm(a)).not.some((x) => norm(x) === norm(b)) && terms.get(norm(b)).not.some((x) => norm(x) === norm(a)))));
      if (!separated) add('error', 'vocabulary/labels.yaml', `label "${label}" names ${ids.join(' and ')}: give each a not: entry or drop the label`);
    }
  }
  // a tag on a page must be a known term when the vocabulary is in use
  if (declaredAny) {
    // A bare tag on a page is not a term of its own: only declared terms, or ones given labels or a parent, count.
    const isReal = (t) => t && (t.declared || t.alt.length || t.hidden.length || t.broader.length);
    const known = (name) => {
      const t = terms.get(norm(name));
      if (isReal(t)) return t;
      for (const x of terms.values()) if (isReal(x) && [...x.alt, ...x.hidden].some((l) => norm(l) === norm(name))) return x;
      return null;
    };
    for (const p of pages) {
      for (const a of p.about || []) {
        const t = known(a);
        if (!t) add('warning', p.rel, `about "${a}" is not in the vocabulary (add it to vocabulary/terms.yaml)`);
        else if (norm(t.id) !== norm(a)) add('warning', p.rel, `about "${a}" is an alternate name: use ${t.id}`);
      }
    }
    for (const t of terms.values()) {
      if (!t.declared) continue;
      if (!t.def) add('warning', 'vocabulary/terms.yaml', `${t.id} has no definition`);
      const n = new Set(withNarrower(terms, t.id).size ? [...withNarrower(terms, t.id)].flatMap((k) => terms.get(k).pages) : []).size;
      if (t.kind === 'concept' && n < 2) add('warning', 'vocabulary/terms.yaml', `concept ${t.id} is the subject of ${n} page(s); a concept needs two, or it is only a page title`);
      if (t.kind === 'named' && n < 1) add('warning', 'vocabulary/terms.yaml', `${t.id} is named but no page is about it`);
    }
  }
  return out;
}

/** What the model is shown: `id | what it is`, one per line. */
export function vocabText(terms, headings = new Map()) {
  const rows = [...terms.values()].map((t) => {
    const labels = [...t.alt].slice(0, 4);
    const what = t.def || (t.pages.length ? `page: ${headings.get(t.pages[0]) || t.pages[0]}` : 'no page yet');
    return `${t.id} | ${what}${labels.length ? ` (also: ${labels.join(', ')})` : ''}`;
  });
  return rows.join('\n') || '(no subjects yet: leave `about` empty and name the subject in `unmatched`)';
}
