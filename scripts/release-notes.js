// Print a version's CHANGELOG section (or, with --title, a release title). Fails when the tag, package.json and the
// changelog don't agree, so a release can't go out half-prepared. Used by .github/workflows/release.yml.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** @param {string} tag @param {string} version @param {string} changelog @returns {{title: string, notes: string}} */
export function releaseNotes(tag, version, changelog) {
  if (tag !== `v${version}`) throw new Error(`tag ${tag} does not match package.json version ${version}`);
  const parts = changelog.replace(/\r\n/g, '\n').split(/^## /m).slice(1);
  const section = parts.find((s) => s.startsWith(`${version} `));
  if (!section) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const [head, ...rest] = section.split('\n');
  if (!/^\S+ \(\d{4}-\d{2}-\d{2}\)$/.test(head.trim())) throw new Error(`CHANGELOG.md: "${head.trim()}" needs a date, like ${version} (2026-01-31)`);
  const notes = rest.join('\n').trim();
  const about = (/^### (.+)$/m.exec(notes) || [])[1];
  return { title: about ? `${tag}: ${about[0].toLowerCase()}${about.slice(1)}` : tag, notes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  try {
    const r = releaseNotes(process.argv[2] || '', JSON.parse(read('package.json')).version, read('CHANGELOG.md'));
    process.stdout.write((process.argv.includes('--title') ? r.title : r.notes) + '\n');
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
