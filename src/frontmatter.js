import { parseYaml } from './yaml.js';

/**
 * Split a Markdown file into frontmatter data and body.
 * @param {string} text
 * @returns {{data: Record<string, any>, body: string, has: boolean, error?: string}}
 */
export function parseFrontmatter(text) {
  const t = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!t.startsWith('---\n')) return { data: {}, body: t, has: false };
  const end = t.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: t, has: false, error: 'frontmatter is not closed' };
  const after = t.indexOf('\n', end + 1);
  const body = after === -1 ? '' : t.slice(after + 1);
  try {
    const data = parseYaml(t.slice(4, end));
    return { data: data && typeof data === 'object' ? data : {}, body, has: true };
  } catch (e) {
    return { data: {}, body, has: true, error: e.message };
  }
}

/** @param {any} v @returns {string[]} */
export function asList(v) {
  if (v === null || v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).map((x) => String(x)).filter((x) => x !== '');
}
