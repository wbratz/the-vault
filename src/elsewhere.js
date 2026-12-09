import path from 'node:path';
import { loadVocabulary, withNarrower, norm } from './vocabulary.js';

/**
 * Per-project index. A project (a repo you work in) names the vocabulary terms it is about:
 *   projects:
 *     api:
 *       match: [api, backend-api]   # a folder name in the session's path; defaults to the project name
 *       about: [payments, retry-policy]
 * A session started in a matching folder is shown the curated pages tagged with those terms (or anything below
 * them in the hierarchy), rules first, instead of having to search for them. "House rules" are pages that say when
 * they apply (`applies-when`) and are about no project's terms: they apply everywhere.
 * @typedef {{rel: string, type: string|null, about: string[], heading: string, applies: string}} Page
 */

/** The project a working folder belongs to, or null. @param {any} config @param {string} cwd */
export function projectFor(config, cwd) {
  const segs = path.resolve(cwd).split(path.sep).map((s) => s.toLowerCase());
  for (const [name, p] of Object.entries(config.projects || {})) {
    const match = (p && p.match ? [].concat(p.match) : [name]).map((m) => String(m).toLowerCase());
    if (match.some((m) => segs.includes(m))) return { name, about: [].concat((p && p.about) || []).map(String) };
  }
  return null;
}

/**
 * @param {any} config @param {Page[]} pages @param {string} projectName
 * @returns {{rules: Page[], direct: Page[], below: Page[], house: Page[]}}
 */
export function pagesFor(root, config, pages, projectName) {
  const vocab = loadVocabulary(root, config, pages.map((p) => ({ rel: p.rel, about: p.about })));
  const proj = (config.projects || {})[projectName];
  const want = [].concat((proj && proj.about) || []).map(norm);
  const direct = new Set(want);
  const all = new Set(want.flatMap((w) => [...withNarrower(vocab, w)]));
  const projectTerms = new Set(Object.values(config.projects || {}).flatMap((p) => [].concat((p && p.about) || []).map(norm)));
  const tags = (p) => p.about.map(norm);
  const mine = pages.filter((p) => tags(p).some((t) => all.has(t)));
  const rules = mine.filter((p) => p.applies);
  const rest = mine.filter((p) => !p.applies);
  const house = pages.filter((p) => p.applies && !tags(p).some((t) => projectTerms.has(t) || [...projectTerms].some((pt) => withNarrower(vocab, pt).has(t))));
  return {
    rules,
    direct: rest.filter((p) => tags(p).some((t) => direct.has(t))),
    below: rest.filter((p) => !tags(p).some((t) => direct.has(t))),
    house,
  };
}

const line = (p) => `- ${p.rel}: ${p.heading}${p.applies ? ` (applies when: ${p.applies})` : ''}`;

/** The block the router adds for a project, capped, with a pointer to the full list. @returns {string[]} */
export function routerLines(root, config, pages, cwd, cmd = 'the-vault') {
  const proj = projectFor(config, cwd);
  if (!proj) return [];
  const g = pagesFor(root, config, pages, proj.name);
  const cap = Number((config.router && config.router.project_cap) || 8);
  const picked = [...g.rules, ...g.direct, ...g.below].slice(0, cap);
  const house = g.house.slice(0, 3);
  if (!picked.length && !house.length) return [];
  const out = [`Pages for ${proj.name} (\`${cmd} elsewhere ${proj.name}\` lists all):`, ...picked.map(line)];
  if (house.length) out.push('Apply everywhere:', ...house.map(line));
  return out;
}

/** `elsewhere <project>`: every page, uncapped. */
export function elsewhereCommand(root, config, pages, name) {
  const projects = Object.keys(config.projects || {});
  if (!name) return projects.length ? `projects: ${projects.join(', ')}\n` : 'no projects declared in vault.yaml (see docs/spec/ontology.md)\n';
  if (!(config.projects || {})[name]) return `no project "${name}" (declared: ${projects.join(', ') || 'none'})\n`;
  const g = pagesFor(root, config, pages, name);
  const sec = (t, ps) => (ps.length ? [`${t}`, ...ps.map(line), ''] : []);
  return [...sec('Rules (say when they apply):', g.rules), ...sec('About the project:', g.direct), ...sec('About what it is built from:', g.below), ...sec('Apply everywhere:', g.house)].join('\n').trim() + '\n' || '(none)\n';
}
