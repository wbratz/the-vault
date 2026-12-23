import fs from 'node:fs';
import path from 'node:path';
import { downLines } from './routes.js';
import { routerLines } from './elsewhere.js';
import { pageIndex } from './integrate.js';
import { notesDir } from './notes.js';

export const DEFAULT_RULES = [
  'Never say something is "not documented" or "doesn\'t exist" without searching the vault first: `{cmd} search "<terms>"`.',
  'Zero results mean wrong words, not absence. Retry with the concept, the artifact name and the system name.',
  'Cite what you retrieve, inline: (from vault: <page path>).',
  'raw/ is append-only. Never edit or delete a file under it.',
  'When the user tells you something to keep ("remember that ...", a decision, a gotcha) or shares material, stage it: `{cmd} stage --name <slug> --stdin` with the text on stdin. It is placed on a page automatically.',
  'Append one line to log.md for each change you make to the vault.',
];

/** Added when the vault sits inside a person's own notes. */
export const NOTES_RULE =
  'Every other note in {dir} is the user\'s own: search and read them, link them as [[Note name]], but edit, move or rename one only when the user asks for that. If a note looks wrong or out of date, say so and write the suggestion to proposed.md.';

/**
 * Render the session-start router block. Lists files to open; never inlines their content.
 * @param {string} root
 * @param {any} config
 * @param {string} [cmd] how to run the CLI, shown in the rules
 * @returns {string}
 */
export function renderRouter(root, config, cmd = 'the-vault', env = process.env, cwd = null) {
  const rules = (Array.isArray(config.router.rules) ? config.router.rules.map(String) : DEFAULT_RULES).map((r) =>
    r.replaceAll('{cmd}', cmd)
  );
  const notes = notesDir(root, config);
  if (notes) rules.push(NOTES_RULE.replaceAll('{dir}', notes));
  const open = (config.router.open || []).filter((f) => fs.existsSync(path.join(root, String(f))));
  const lines = [
    '# the-vault router',
    `Vault: ${root}`,
    '',
    'Rules:',
    ...rules.map((r, i) => `${i + 1}. ${r}`),
    '',
  ];
  if (open.length) {
    lines.push('Open these, in order:', ...open.map((f) => `- ${f}`), '');
  }
  if (cwd && config.projects && Object.keys(config.projects).length) {
    const here = routerLines(root, config, pageIndex(root, config), cwd, cmd);
    if (here.length) lines.push(...here, '');
  }
  const down = env === null ? [] : downLines(root, config, env);
  if (down.length) lines.push(...down, '');
  lines.push(`Pages are not inlined. Open what the task needs; \`${cmd} search\` finds the rest.`);
  return lines.join('\n');
}
