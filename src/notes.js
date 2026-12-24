import fs from 'node:fs';
import path from 'node:path';
import { rel } from './config.js';
import { parseFrontmatter, asList } from './frontmatter.js';
import { scalar } from './yaml.js';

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

// NFC: macOS can store an accented name in either Unicode form, and the two must match.
const nfc = (s) => String(s).normalize('NFC');
const parts = (s) => nfc(s).replace(/\\/g, '/').toLowerCase().split('/').map((x) => x.trim()).filter((x) => x && x !== '.');

/** Every Markdown file under the notes folder. Links are not followed, and a folder we may not open is passed over. */
function markdown(dir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) for (const f of markdown(full)) out.push(f);
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(full);
  }
  return out.sort();
}

/** All Markdown around and inside the vault, kept-out notes too: only for telling whether a link or a name is taken. */
export const allNames = (root, config) => {
  const dir = notesDir(root, config);
  return dir ? markdown(dir) : [];
};

/**
 * Is a note (path relative to the notes folder) kept out? An entry with a slash is a path from the notes folder; one
 * without matches a folder or note of that name anywhere, so a private folder can't be missed by being moved.
 * `/Name` is the one at the top only. A trailing `/*` is ignored.
 * @param {string} relPath @param {string[]} exclude
 */
export function isExcluded(relPath, exclude) {
  const p = parts(relPath);
  const same = (seg, x, last) => seg === x || (last && seg === `${x}.md`);
  return exclude.some((entry) => {
    const x = parts(String(entry).replace(/(\/\*+)+\s*$/, ''));
    if (!x.length) return false;
    if (x.length === 1 && !/^\s*[\\/]/.test(entry)) return p.some((seg, i) => same(seg, x[0], i === p.length - 1));
    return x.length <= p.length && x.every((seg, i) => same(p[i], seg, i === p.length - 1));
  });
}

/** Exclude entries that match no folder or note: a typo there would leave private notes readable. */
export function unmatchedExcludes(dir, exclude) {
  const names = [];
  const visit = (d, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(d, e.name);
      names.push(rel(dir, full));
      if (e.isDirectory() && depth < 40) visit(full, depth + 1);
    }
  };
  visit(dir, 0);
  return exclude.filter((x) => parts(x).length && !names.some((n) => isExcluded(n, [x])));
}

/**
 * The notes the-vault may read, as absolute paths. Left out: this vault itself, any other the-vault inside, dot
 * folders (`.obsidian`, `.trash`), symbolic links, what `notes.exclude` names, Excalidraw drawings and files over 1 MB.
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
  return markdown(dir).filter((f) => {
    if (f.toLowerCase().endsWith('.excalidraw.md') || isExcluded(rel(dir, f), exclude) || inVault(path.dirname(f))) return false;
    try {
      return fs.statSync(f).size <= MAX_BYTES;
    } catch {
      return false; // gone, or an iCloud file that isn't downloaded
    }
  });
}

/** `a, b` is two values. An item of a list is one, commas and all: `["Smith, John"]`. */
const splitPlain = (v) => (typeof v === 'string' ? v.split(',') : asList(v));

/** Frontmatter list values by hand, for properties our small YAML reader refuses. */
function looseList(block, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*)\\n?((?:[ \\t]*-[ \\t]+.*\\n?)*)`, 'mi').exec(block);
  if (!m) return [];
  const inline = m[1].trim();
  const v = inline ? scalar(inline) : m[2].split('\n').map((l) => scalar(l.replace(/^\s*-\s+/, ''))).filter((x) => x !== null);
  return splitPlain(v);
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
  let get = (k) => splitPlain(fm.data[k]);
  if (fm.error) {
    const t = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const end = t.indexOf('\n---', 4);
    const block = end > 0 ? t.slice(4, end + 1) : '';
    if (end > 0) body = t.slice(t.indexOf('\n', end + 1) + 1 || t.length);
    get = (k) => looseList(block, k);
  }
  const vals = (...keys) => [...new Set(keys.flatMap(get).map((s) => s.trim().replace(/^#/, '')).filter(Boolean))];
  const inline = [...stripCode(body).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gmu)].map((m) => m[1]);
  return { title: nfc(path.basename(file, path.extname(file))), aliases: vals('aliases', 'alias'), tags: [...new Set([...vals('tags', 'tag'), ...inline])], body };
}

/** Targets of `[[links]]` and `![[embeds]]` to notes, without heading, block or display text. */
export function wikilinks(text) {
  const out = [];
  for (const m of stripCode(text).matchAll(/\[\[([^[\]\n]{1,500})\]\]/g)) {
    const t = m[1].split('|')[0].replace(/\\$/, '').split('#')[0].trim();
    if (t && (!path.extname(t) || /\.md$/i.test(t) || /\s/.test(path.extname(t)))) out.push(t.replace(/\.md$/i, ''));
  }
  return out;
}

/** Resolve `[[name]]` over these files: by path from the end, by file name, then by alias. Returns a file or null. */
export function linkResolver(files, aliases = new Map()) {
  const byName = new Map();
  for (const f of files) {
    const k = nfc(path.basename(f, path.extname(f))).toLowerCase();
    byName.set(k, [...(byName.get(k) || []), f]);
  }
  return (target) => {
    const t = nfc(target).toLowerCase().replace(/^\/+/, '');
    const hits = byName.get(t.split('/').pop()) || [];
    if (!t.includes('/')) return hits[0] || aliases.get(t) || null;
    return hits.find((f) => nfc(f).toLowerCase().split(path.sep).join('/').endsWith(`/${t}.md`)) || null;
  };
}

/** A daily note records a day. It isn't about one subject, and it isn't wrong for being old. */
export const isDated = (file) => DATED.test(path.basename(file));

/**
 * A function that writes a link to a note: `[[Name]]`, or `[[Folder/Name|Name]]` when anything else in the folder has
 * the name, a kept-out note and our own pages included, so a link never opens the wrong one. Null when a wikilink
 * can't hold the name (`C# guide`) or can't be made exact (a note at the top that shares its name): the caller
 * writes an ordinary Markdown link.
 */
export function linker(root, config) {
  const dir = notesDir(root, config);
  const key = (f) => nfc(path.basename(f).replace(/\.md$/i, '')).toLowerCase();
  const count = new Map();
  for (const f of allNames(root, config)) count.set(key(f), (count.get(key(f)) || 0) + 1);
  return (file) => {
    const p = rel(dir, file).replace(/\.md$/i, '');
    const name = p.split('/').pop();
    if (/[#|^[\]]/.test(p)) return null;
    if ((count.get(key(file)) || 0) <= 1) return `[[${name}]]`;
    return p.includes('/') ? `[[${p}|${name}]]` : null;
  };
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
};

/**
 * What an Obsidian vault already says is not a note: its template folders, and its own "Excluded files". Those are paths
 * from the top. `notCopied` lists the patterns that name no folder or file (a regex, a partial path), for the person.
 */
export function obsidianExcludes(dir) {
  const o = path.join(dir, '.obsidian');
  const found = [
    readJson(path.join(o, 'templates.json')).folder,
    readJson(path.join(o, 'plugins', 'templater-obsidian', 'data.json')).templates_folder,
  ];
  const filters = asList(readJson(path.join(o, 'app.json')).userIgnoreFilters);
  const exclude = [];
  const notCopied = [];
  for (const f of [...found, ...filters]) {
    const p = String(f || '').replace(/^\/+|\/+$/g, '');
    if (!p) continue;
    const regex = filters.includes(f) && f.startsWith('/');
    if (!regex && fs.existsSync(path.join(dir, p))) exclude.push(`/${p}`);
    else if (filters.includes(f)) notCopied.push(f);
  }
  return { exclude: [...new Set(exclude)], notCopied };
}
