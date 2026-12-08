// Minimal YAML subset: nested maps (2+ space indent), inline lists [a, b], block lists (- x),
// quoted and plain scalars, booleans, numbers, null, # comments. Anything else throws.
// Kept in-house so the package has zero dependencies.

/** @param {string} s */
function stripComment(s) {
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim();
    }
  }
  return s.trim();
}

/** @param {string} s */
function unquote(s) {
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** @param {string} s */
function splitInline(s) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const c of s) {
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ',') {
      parts.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim() !== '' || parts.length) parts.push(cur);
  return parts;
}

/** @param {string} raw @returns {any} */
export function scalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s[0] === '[' && s.at(-1) === ']') {
    return splitInline(s.slice(1, -1)).map((p) => scalar(p)).filter((v) => v !== null);
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return unquote(s);
}

/** @param {string} text @returns {any} */
export function parseYaml(text) {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((raw) => ({ raw, indent: raw.length - raw.trimStart().length, text: stripComment(raw.trim()) }))
    .filter((l) => l.text !== '');
  let i = 0;

  function isItem(l) {
    return l.text === '-' || l.text.startsWith('- ');
  }

  function parseBlock(indent) {
    return isItem(lines[i]) ? parseList(indent) : parseMap(indent);
  }

  function parseList(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && isItem(lines[i])) {
      out.push(scalar(lines[i].text.slice(1)));
      i++;
    }
    return out;
  }

  function parseMap(indent) {
    const obj = {};
    while (i < lines.length && lines[i].indent === indent && !isItem(lines[i])) {
      const m = lines[i].text.match(/^("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*))?$/);
      if (!m) throw new Error(`unsupported YAML line: ${lines[i].raw.trim()}`);
      const key = unquote(m[1].trim());
      const rest = m[2] === undefined ? '' : m[2].trim();
      i++;
      if (rest === '') {
        const next = lines[i];
        if (next && (next.indent > indent || (next.indent === indent && isItem(next)))) {
          obj[key] = parseBlock(next.indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = scalar(rest);
      }
    }
    return obj;
  }

  if (lines.length === 0) return {};
  const result = parseBlock(lines[0].indent);
  if (i < lines.length) throw new Error(`unsupported YAML near: ${lines[i].raw.trim()}`);
  return result;
}
