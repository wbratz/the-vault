import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { installHooks } from './install.js';
import { DEFAULTS, NOTES_FOLDER } from './config.js';
import { obsidianExcludes, unmatchedExcludes } from './notes.js';

const TYPE_RE = /^[a-z][a-z0-9-]*$/;

/** @param {string} s */
export function cleanName(s) {
  return String(s).replace(/["\\\n\r]/g, '').trim();
}

/**
 * Parse and validate a comma-separated list of page types.
 * @param {string | string[]} v @returns {string[]}
 */
export function parseTypes(v) {
  const list = (Array.isArray(v) ? v : String(v).split(',')).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (!list.length) throw new Error('at least one page type is needed');
  for (const t of list) {
    if (!TYPE_RE.test(t)) throw new Error(`page type "${t}" must be lowercase letters, digits and dashes`);
  }
  return [...new Set(list)];
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Read by Claude Code's summarizer when it compacts a session (docs/spec/compaction.md). Copy it into
 * ~/.claude/CLAUDE.md to cover sessions outside the vault.
 */
export const COMPACT_INSTRUCTIONS = `## Compact Instructions

When you summarize this conversation, include a section titled "Facts ledger":
- Each system, service, dependency, data store and ID (issue, pull request, commit, URL) the session worked with, spelled exactly as it appeared in what was read, followed by what it is and where it was seen (file and line, vault page, URL or command).
- What the user decided, approved or ruled out, quoted.
- The files, vault pages and links that were opened, by path or URL.
Keep names as names. "The database" or "the cloud provider" does not replace what something is called. If a detail was not in the conversation, leave it out.
`;

const yamlString = (s) => (s.includes('"') ? `'${s}'` : `"${s}"`);

function templates({ name, types, date, notes = null }) {
  const starterType = types.includes('concept') ? 'concept' : types[0];
  return {
    'vault.yaml': `# the-vault config. Spec: https://github.com/wbratz/the-vault/tree/main/docs/spec
name: ${name}
types: [${types.join(', ')}]
router:
  open: [hot.md, index.md]
stale_days: ${DEFAULTS.stale_days}
${notes ? `# Your own notes. The agent can search and read them; the-vault never writes to them.
notes:
  path: ..
  # Folders or notes to keep out of search and the nightly loop. A bare name matches at any depth, /Name only at the top.
  exclude: [${notes.exclude.map(yamlString).join(', ')}]
git:
  commit: false            # true: commit this folder's own files after each run (never pushes a repo it only sits in)
` : ''}# The automatic loop (the-vault tick) has working defaults. Uncomment to tune:
# session_knowledge:
#   settle_hours: 6        # a session is read this long after you stop typing in it
#   max_calls: 20          # model calls per run
#   repos: []              # only sessions in these folders; empty = every interactive session
${notes ? '' : `# git:
#   commit: true           # commit the knowledge files after each run
#   push: false
`}# authority:               # which page types the agent may append to on its own
#   auto: [concept, reference, runbook]
#   silent: [decision]
#   never: [plan]
`,
    'index.md': `# ${name}: index

What exists in this vault. Add one line per page.

- [How this vault works](wiki/how-this-vault-works.md): the loop, the folders and how to add a page.
`,
    'hot.md': `# Hot

What is active right now. Keep this short: a few lines the agent should know at the start of a session.

- Nothing yet.
`,
    'log.md': `# Log

## [${date}] created
Vault created with \`the-vault init\`.
`,
    'raw/.gitkeep': '',
    'inbox/.gitkeep': '',
    'lessons/.gitkeep': '',
    'proposed.md': `# Proposed

Changes to what a page already says, and lessons from corrections. A person settles these. One exception: the automatic loop can turn a well-evidenced lesson into a standing rule; it notes that under the lesson and lists the rule in \`rules/applied.md\`.
`,
    'applied.md': `# Applied

Additions the agent already made to curated pages. Nothing here needs approval: skim it, or revert with git.
`,
    'wiki/how-this-vault-works.md': `---
type: ${starterType}
about: [this-vault]
verified: ${date}
---
# How this vault works

The loop: a source goes into \`raw/\` and is never edited. A page in \`wiki/\` summarizes it and cites it. The agent finds the page when it applies, and \`the-vault lint\` checks that nothing has rotted.

## Add a page

Create a Markdown file under \`wiki/\` that starts with frontmatter:

\`\`\`yaml
---
type: ${starterType}      # one of: ${types.join(', ')}
about: [billing-api]      # one to three subjects the page is mainly about
verified: ${date}         # optional: a date you checked it
---
\`\`\`

End each claim someone would act on with its source, for example \`[doc: raw/2026-01-05-incident.md]\` or \`[code: repo:path/to/file]\`. Then link the page from [index.md](../index.md).

## Add a rule that fires on an edit

Put a trigger comment above the section to inject:

\`\`\`markdown
<!-- vault:trigger path="deploy/.*\\.ya?ml$" section="## Environment variables" deliver="before" -->
\`\`\`

\`deliver="before"\` stops the first matching edit and shows the rule; leave it out to show the rule with the edit's result.
`,
    'CLAUDE.md': `# ${name}

A the-vault knowledge base. Read \`hot.md\` and \`index.md\` first; open other pages only when the task needs them.

Rules:
1. Never say something is "not documented" without searching: \`the-vault search "<terms>"\`. Zero results mean wrong words; retry with the concept, the artifact name and the system name.
2. Cite what you retrieve: (from vault: <page path>).
3. \`raw/\` is append-only. Never edit or delete a file under it.
4. Every page under \`wiki/\` starts with frontmatter (\`type\`, \`about\`). Claims someone would act on end with a source tag.
5. Append one line to \`log.md\` for each change you make.
6. Changing a stated opinion needs a person: write the proposal to \`proposed.md\` instead.
7. When the user tells you something to keep, or shares material, run \`the-vault stage --name <slug> --stdin\` (text on stdin). It is routed to \`raw/\` and placed on a page automatically. Never write into \`raw/\` by hand.
${notes ? `8. The notes outside this folder are the user's own. Search and read them, and link them as \`[[Note name]]\`. Edit, move or rename one only when the user asks for that; otherwise write the suggestion to \`proposed.md\`.
` : ''}
Layout: \`inbox/\` staged notes, \`raw/\` sources (\`raw/session-knowledge/\` is read from your sessions), \`wiki/\` pages, \`index.md\` catalog, \`hot.md\` active items, \`log.md\` history, \`vault.yaml\` config. Run \`the-vault lint\` before finishing.

${COMPACT_INSTRUCTIONS}`,
    '.gitignore': `.the-vault/
.DS_Store
node_modules/
.claude/settings.local.json
CLAUDE.local.md
`,
  };
}

function insideGit(dir) {
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a vault. Never overwrites: an existing vault.yaml is an error, any other existing file is skipped.
 * With `obsidian`, `dir` is an existing Obsidian vault: the new vault goes in its `the-vault/` folder and reads the
 * notes around it. No existing file is changed.
 * @param {{dir: string, obsidian?: boolean, exclude?: string[], name?: string, types?: string[], hooks?: boolean, git?: boolean, bin?: string, date?: string}} o
 * @returns {{root: string, created: string[], skipped: string[], hooks: string | null, git: boolean, notes: {dir: string, exclude: string[], notCopied: string[]} | null}}
 */
export function initVault(o) {
  const base = path.resolve(o.dir);
  const root = o.obsidian ? path.join(base, NOTES_FOLDER) : base;
  if (o.obsidian && !fs.existsSync(path.join(base, '.obsidian'))) {
    throw new Error(`${base} is not an Obsidian vault (no .obsidian folder). Give the folder you open in Obsidian`);
  }
  if (fs.existsSync(path.join(root, 'vault.yaml'))) {
    throw new Error(`${root} already has a vault.yaml; not touching it`);
  }
  const asked = o.obsidian ? (o.exclude || []).map((x) => x.trim()).filter(Boolean) : [];
  const missing = asked.length ? unmatchedExcludes(base, asked) : [];
  if (missing.length) throw new Error(`nothing in ${base} is called ${missing.map((m) => `"${m}"`).join(', ')}, so it can't be kept out. Nothing was created`);
  const theirs = o.obsidian ? obsidianExcludes(base) : null;
  const notes = theirs ? { dir: base, exclude: [...new Set([...theirs.exclude, ...asked])], notCopied: theirs.notCopied } : null;
  const name = cleanName(o.name || path.basename(base)) || 'vault';
  const types = o.types && o.types.length ? parseTypes(o.types) : [...DEFAULTS.types].filter((t) => t !== 'plan');
  const files = templates({ name, types, date: o.date || today(), notes });
  const created = [];
  const skipped = [];
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) {
      skipped.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    created.push(rel);
  }
  let hooks = null;
  if (o.hooks && o.bin) hooks = installHooks(root, o.bin);
  let git = false;
  if (o.git !== false && !notes && !insideGit(root)) {
    try {
      execFileSync('git', ['-C', root, 'init', '-q'], { stdio: 'ignore' });
      git = true;
    } catch {
      /* git not available: fine */
    }
  }
  return { root, created, skipped, hooks, git, notes };
}
