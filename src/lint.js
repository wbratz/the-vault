import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { walk, rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';
import { renderRouter } from './router.js';
import { loadTriggers } from './triggers.js';
import { loadRoutes } from './routes.js';
import { rulesFile, checkWhen } from './rules.js';
import { loadVocabulary, vocabularyProblems } from './vocabulary.js';
import { noteFiles, notesDir, readNote, wikilinks, linkResolver, allNames } from './notes.js';

/** @typedef {{level: 'error'|'warning', check: string, path: string, message: string}} Finding */

const ROOT_PAGES = new Set(['index.md', 'hot.md', 'log.md']);

/** Remove fenced code blocks so their contents are not scanned. */
function stripFences(text) {
  return text.replace(/^(```|~~~)[\s\S]*?^\1/gm, '');
}

/** @param {string} target */
function isExternal(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#');
}

function linkTargets(text) {
  const body = stripFences(text).replace(/`[^`\n]*`/g, '');
  const out = [];
  for (const m of body.matchAll(/\[[^\]]{0,2000}\]\((<[^>]{1,1000}>|[^)\s]{1,1000})(?:\s+"[^"]{0,500}")?\)/g)) {
    let t = m[1];
    if (t.startsWith('<')) t = t.slice(1, -1);
    if (isExternal(t)) continue;
    t = t.split('#')[0].split('?')[0];
    if (!t) continue;
    try {
      t = decodeURI(t).replace(/%23/g, '#'); // decodeURI leaves it, and See-also writes it
    } catch {
      /* keep raw */
    }
    out.push(t);
  }
  for (const m of body.matchAll(/\[doc:\s*([^\]]{1,1000})\]/g)) {
    const t = m[1].trim();
    if (!isExternal(t) && (t.includes('/') || t.endsWith('.md'))) out.push(t);
  }
  return out;
}

function resolveTarget(root, fromFile, target) {
  const a = path.resolve(path.dirname(fromFile), target);
  if (fs.existsSync(a)) return a;
  const b = path.resolve(root, target);
  if (fs.existsSync(b)) return b;
  return null;
}

/**
 * @param {string} root @param {any} config
 * @param {{now?: number}} [opts]
 * @returns {Finding[]}
 */
export function lint(root, config, opts = {}) {
  const now = opts.now ?? Date.now();
  /** @type {Finding[]} */
  const findings = [];
  const add = (level, check, p, message) => findings.push({ level, check, path: p, message });

  const wikiFiles = walk(path.join(root, config.dirs.wiki));
  const allMd = walk(root);

  // Frontmatter, staleness
  for (const file of wikiFiles) {
    const p = rel(root, file);
    const text = fs.readFileSync(file, 'utf8');
    const fm = parseFrontmatter(text);
    if (fm.error) {
      add('error', 'frontmatter', p, fm.error);
      continue;
    }
    if (!fm.has) {
      add('error', 'frontmatter', p, 'no frontmatter (needs type and about)');
      continue;
    }
    const type = fm.data.type ? String(fm.data.type) : '';
    if (!type) add('error', 'frontmatter', p, 'missing type');
    else if (!config.types.includes(type)) add('error', 'frontmatter', p, `type "${type}" is not one of: ${config.types.join(', ')}`);
    if (!asList(fm.data.about).length) add('error', 'frontmatter', p, 'missing about (one to three subjects)');
    const verified = fm.data.verified ? Date.parse(String(fm.data.verified)) : NaN;
    const basis = Number.isNaN(verified) ? fs.statSync(file).mtimeMs : verified;
    const age = Math.floor((now - basis) / 86400000);
    if (age > config.stale_days) {
      add('warning', 'staleness', p, `${age} days since ${Number.isNaN(verified) ? 'last edit (no verified date)' : 'verified'}`);
    }
  }

  // Links and doc citations
  const referenced = new Set();
  const wikiPaths = wikiFiles.map((f) => rel(root, f));
  for (const file of allMd) {
    const text = fs.readFileSync(file, 'utf8');
    const p = rel(root, file);
    for (const target of linkTargets(text)) {
      const resolved = resolveTarget(root, file, target);
      if (!resolved) {
        add('error', 'links', p, `link does not resolve: ${target}`);
      } else if (resolved !== file) {
        referenced.add(rel(root, resolved));
      }
    }
    // literal path mentions count as a reference
    for (const wp of wikiPaths) {
      if (wp !== p && text.includes(wp)) referenced.add(wp);
    }
  }

  // A person's own notes around the vault: their [[links]] to our pages count, and ours to them must resolve. The
  // notes themselves are not checked: they follow their owner's rules, not ours.
  const dir = notesDir(root, config);
  if (dir && fs.existsSync(dir)) {
    const aliases = new Map();
    const texts = [];
    for (const f of noteFiles(root, config)) {
      let text;
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const a of readNote(text, f).aliases) if (!aliases.has(a.toLowerCase())) aliases.set(a.toLowerCase(), f);
      texts.push([f, text]);
    }
    const resolve = linkResolver([...new Set([...allMd, ...allNames(root, config)])], aliases); // kept-out notes too: a link to one isn't broken
    const ours = new Set(allMd);
    const sources = path.join(root, config.dirs.raw) + path.sep; // never edited, so a finding there can't be fixed
    for (const [f, text] of [...texts, ...allMd.map((x) => [x, fs.readFileSync(x, 'utf8')])]) {
      for (const t of wikilinks(text)) {
        const hit = resolve(t);
        if (hit && hit !== f) referenced.add(rel(root, hit));
        else if (!hit && ours.has(f) && !f.startsWith(sources)) add('warning', 'links', rel(root, f), `[[${t}]] matches no note`);
      }
      if (!ours.has(f)) for (const t of linkTargets(text)) {
        const hit = resolveTarget(dir, f, t);
        if (hit) referenced.add(rel(root, hit));
      }
    }
  }

  // Orphans
  for (const p of wikiPaths) {
    if (ROOT_PAGES.has(p)) continue;
    if (!referenced.has(p)) add('warning', 'orphans', p, 'no other file links to or names this page');
  }

  // Raw immutability
  for (const f of rawChanges(root, config)) {
    add('error', 'raw-immutable', f, 'file under raw/ was modified or deleted after it was added');
  }

  // Router size
  const routerBytes = Buffer.byteLength(renderRouter(root, config));
  if (routerBytes > Number(config.router.max_bytes)) {
    add('warning', 'router-size', 'vault.yaml', `router block is ${routerBytes} bytes, over max_bytes ${config.router.max_bytes}`);
  }

  // Triggers
  for (const prob of loadTriggers(root, config).problems) {
    add('error', 'triggers', prob.page, prob.message);
  }

  for (const prob of loadRoutes(root, config).problems) {
    add('error', 'routes', prob.page, prob.message);
  }

  // Vocabulary, labels, hierarchy
  const pageList = [];
  for (const file of wikiFiles) {
    const fm = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    if (fm.has && !fm.error) pageList.push({ rel: rel(root, file), about: asList(fm.data.about) });
  }
  for (const f of vocabularyProblems(root, config, loadVocabulary(root, config, pageList), pageList)) add(f.level, 'vocabulary', f.path, f.message);

  // Standing rules
  const rf = rulesFile(root, config);
  if (fs.existsSync(rf)) {
    try {
      const j = JSON.parse(fs.readFileSync(rf, 'utf8'));
      const ids = new Set();
      for (const r of Array.isArray(j) ? j : j.rules || []) {
        const bad = !r || !r.id || !r.text ? 'a rule needs id and text' : checkWhen(r.when) || (ids.has(r.id) ? `duplicate id ${r.id}` : null);
        if (bad) add('error', 'rules', rel(root, rf), `${r && r.id ? r.id + ': ' : ''}${bad}`);
        if (r && r.id) ids.add(r.id);
      }
    } catch (e) {
      add('error', 'rules', rel(root, rf), `not valid JSON (${e.message})`);
    }
  }

  return findings;
}

/** Files under raw/ that git shows as modified or deleted (committed or not). */
function rawChanges(root, config) {
  const rawDir = config.dirs.raw;
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  try {
    git('rev-parse', '--is-inside-work-tree');
  } catch {
    return [];
  }
  const changed = new Set();
  try {
    for (const l of git('log', '--diff-filter=MD', '--name-only', '--format=', '--', rawDir).split('\n')) {
      if (l.trim()) changed.add(l.trim());
    }
    for (const l of git('status', '--porcelain', '--', rawDir).split('\n')) {
      const m = l.match(/^(.[MD]|[MD].)\s+(.*)$/);
      if (m) changed.add(m[2].trim());
    }
  } catch {
    return [];
  }
  return [...changed].sort();
}

/** @param {Finding[]} findings */
export function formatReport(findings) {
  if (!findings.length) return '# the-vault lint\n\nNo findings.\n';
  const checks = [...new Set(findings.map((f) => f.check))];
  const errors = findings.filter((f) => f.level === 'error').length;
  const out = [`# the-vault lint`, '', `${errors} error(s), ${findings.length - errors} warning(s)`, ''];
  for (const c of checks) {
    out.push(`## ${c}`);
    for (const f of findings.filter((x) => x.check === c)) out.push(`- ${f.level}: ${f.path}: ${f.message}`);
    out.push('');
  }
  return out.join('\n');
}
