import fs from 'node:fs';
import path from 'node:path';
import { walk, rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';

/**
 * Notes that belong to a person: an existing Obsidian vault with this vault in a folder inside it.
 * `notes:` in vault.yaml names the folder. Everything here only reads. Nothing in the-vault writes to a note:
 * the code that writes works on `raw/`, `wiki/` and the control files, all under the vault's own root.
 */

const MAX_BYTES = 1024 * 1024; // an embedded drawing or a pasted export, not a note anyone wrote
const DATED = /^\d{4}-\d{2}-\d{2}\b/;

/** The person's notes folder, or null when this vault has none. @param {string} root @param {any} config */
export function notesDir(root, config) {
  const p = config.notes && config.notes.path;
  return p ? path.resolve(root, String(p)) : null;
}

const clean = (s) => String(s).replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '').toLowerCase();

/**
 * Is a note (path relative to the notes folder) kept out? An entry with a slash is a path from the notes folder; one
 * without matches a folder or note of that name anywhere, so a private folder can't be missed by being moved.
 * @param {string} relPath @param {string[]} exclude
 */
export function isExcluded(relPath, exclude) {
  const p = clean(relPath);
  return exclude.map(clean).filter(Boolean).some((x) => {
    if (x.includes('/')) return p === x || p === `${x}.md` || p.startsWith(`${x}/`);
    return p.split('/').some((seg) => seg === x || seg === `${x}.md`);
  });
}

/** Exclude entries that match no folder or note: a typo there would leave private notes readable. */
export function unmatchedExcludes(dir, exclude) {
  const names = [];
  const visit = (d, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(d, e.name);
      names.push(rel(dir, full));
      if (e.isDirectory() && depth < 40) visit(full, depth + 1);
    }
  };
  visit(dir, 0);
  return exclude.filter((x) => clean(x) && !names.some((n) => isExcluded(n, [x])));
}

/**
 * The notes the-vault may read, as absolute paths. Left out: this vault itself, any other the-vault inside, dot
 * folders (`.obsidian`, `.trash`), what `notes.exclude` names, Excalidraw drawings and files over 1 MB.
 * @param {string} root @param {any} config @returns {string[]}
 */
export function noteFiles(root, config) {
  const dir = notesDir(root, config);
  if (!dir || !fs.existsSync(dir)) return [];
  const exclude = asList(config.notes.exclude);
  const others = new Map();
  const inVault = (d) => { // this vault, or any other the-vault inside
    if (d === dir || !d.startsWith(dir + path.sep)) return false;
    if (!others.has(d)) others.set(d, fs.existsSync(path.join(d, 'vault.yaml')) || inVault(path.dirname(d)));
    return others.get(d);
  };
  return walk(dir).filter((f) => {
    if (f.toLowerCase().endsWith('.excalidraw.md') || isExcluded(rel(dir, f), exclude) || inVault(path.dirname(f))) return false;
    try {
      return fs.statSync(f).size <= MAX_BYTES;
    } catch {
      return false; // gone, or an iCloud file that isn't downloaded
    }
  });
}

/** Frontmatter list values by hand, for properties our small YAML reader refuses. */
function looseList(block, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*)\\n?((?:[ \\t]*-[ \\t]+.*\\n?)*)`, 'mi').exec(block);
  if (!m) return [];
  const inline = m[1].trim().replace(/^\[|\]$/g, '');
  const items = inline ? inline.split(',') : m[2].split('\n').map((l) => l.replace(/^\s*-\s+/, ''));
  return items.map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

/** Remove fenced code and inline code, so their contents are not read as links or tags. */
export function stripCode(text) {
  return text.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1/gm, '').replace(/`[^`\n]*`/g, '');
}

/**
 * Read a note as Obsidian does: the file name is the title, `aliases` are other titles, tags come from the properties
 * and from the text (`#billing/retries`).
 * @param {string} text @param {string} file
 */
export function readNote(text, file) {
  const fm = parseFrontmatter(text);
  let body = fm.body;
  let get = (k) => asList(fm.data[k]).flatMap((v) => v.split(','));
  if (fm.error) {
    const t = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const end = t.indexOf('\n---', 4);
    const block = end > 0 ? t.slice(4, end + 1) : '';
    if (end > 0) body = t.slice(t.indexOf('\n', end + 1) + 1 || t.length);
    get = (k) => looseList(block, k);
  }
  const vals = (...keys) => [...new Set(keys.flatMap(get).map((s) => s.trim().replace(/^#/, '')).filter(Boolean))];
  const inline = [...stripCode(body).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gmu)].map((m) => m[1]);
  return { title: path.basename(file, path.extname(file)), aliases: vals('aliases', 'alias'), tags: [...new Set([...vals('tags', 'tag'), ...inline])], body };
}

/** Targets of `[[links]]` and `![[embeds]]` to notes, without heading, block or display text. */
export function wikilinks(text) {
  const out = [];
  for (const m of stripCode(text).matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
    const t = m[1].split('|')[0].replace(/\\$/, '').split('#')[0].trim();
    if (t && (!path.extname(t) || /\.md$/i.test(t) || /\s/.test(path.extname(t)))) out.push(t.replace(/\.md$/i, ''));
  }
  return out;
}

/** Resolve `[[name]]` over these files: by path from the end, by file name, then by alias. Returns a file or null. */
export function linkResolver(files, aliases = new Map()) {
  const byName = new Map();
  for (const f of files) {
    const k = path.basename(f, path.extname(f)).toLowerCase();
    byName.set(k, [...(byName.get(k) || []), f]);
  }
  return (target) => {
    const t = target.toLowerCase().replace(/^\/+/, '');
    const hits = byName.get(t.split('/').pop()) || [];
    if (!t.includes('/')) return hits[0] || aliases.get(t) || null;
    return hits.find((f) => f.toLowerCase().split(path.sep).join('/').endsWith(`/${t}.md`)) || null;
  };
}

/** A daily note records a day. It isn't about one subject, and it isn't wrong for being old. */
export const isDated = (file) => DATED.test(path.basename(file));

/** `[[Name]]`, or `[[Folder/Name|Name]]` when two notes share the name. */
export function linkTo(root, config, file, files) {
  const name = path.basename(file, '.md');
  const same = files.filter((f) => path.basename(f, '.md').toLowerCase() === name.toLowerCase()).length > 1;
  return same ? `[[${rel(notesDir(root, config), file).replace(/\.md$/i, '')}|${name}]]` : `[[${name}]]`;
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
};

/** What an Obsidian vault already says is not a note: its template folders, and its own "Excluded files" (plain paths). */
export function obsidianExcludes(dir) {
  const o = path.join(dir, '.obsidian');
  const found = [
    readJson(path.join(o, 'templates.json')).folder,
    readJson(path.join(o, 'plugins', 'templater-obsidian', 'data.json')).templates_folder,
    ...asList(readJson(path.join(o, 'app.json')).userIgnoreFilters).filter((f) => !f.startsWith('/')),
  ];
  const out = [];
  for (const f of found) {
    const p = String(f || '').replace(/^\/+|\/+$/g, '');
    if (p && !out.includes(p) && fs.existsSync(path.join(dir, p))) out.push(p);
  }
  return out;
}
