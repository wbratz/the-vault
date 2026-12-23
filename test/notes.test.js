import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { page } from './helpers.js';
import { initVault } from '../src/init.js';
import { findRoot, loadConfig } from '../src/config.js';
import { noteFiles, readNote, wikilinks, isExcluded, linkResolver } from '../src/notes.js';
import { search, formatResults } from '../src/search.js';
import { lint } from '../src/lint.js';
import { renderRouter } from '../src/router.js';
import { relatedPairs, runCohesion, BEGIN } from '../src/cohesion.js';
import { doctor } from '../src/doctor.js';
import { tick } from '../src/tick.js';
import { stage } from '../src/inbox.js';
import { runHook } from '../src/hook.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/the-vault.js');
const RETRY = 'The worker retries failed deliveries with exponential backoff, capped attempts, jitter, idempotency keys, dead letter queue, poison messages and visibility timeout settings for every consumer group.';

const NOTES = {
  '.obsidian/app.json': '{"alwaysUpdateLinks":true,"userIgnoreFilters":["Archive/","/^scratch/"]}',
  '.obsidian/templates.json': '{"folder":"Templates"}',
  '.trash/Old retry.md': '# old retry note\n',
  'Projects/Retry policy.md': `---\ntags: [work, billing]\naliases:\n  - Backoff rules\n---\nKeep \`RETRY_MAX\` at 5. See [[Queue design#Dead letters|dead letters]].\n\n> [!warning] Raising it doubled charges once.\n\n${RETRY} ${RETRY}\n\n![[diagram.png]] #payments/retries\n`,
  'Projects/Queue design.md': 'Up:: [[Billing MOC]]\n\n## Dead letters\nMessages land here after 5 tries. ^dlq\n',
  'Billing MOC.md': '# Map\n- [[Retry policy]]\n- [[Not written yet]]\n\n```dataview\nLIST FROM #billing\n```\n',
  'Daily/2026-12-01.md': `- [ ] ask Sam about [[Backoff rules]]\n\n${RETRY} ${RETRY}\n`,
  'Templates/Note.md': '---\ncreated: {{date}}\n---\nretry template\n',
  'Archive/Dead.md': 'retry archive\n',
  'Journal/Private.md': 'retry feelings\n',
  'Drawing.excalidraw.md': 'retry drawing\n',
  'Windows.md': '---\r\nup: [[Billing MOC]]\r\naliases: [CRLF note]\r\n---\r\nKiwi line one\r\n',
  'No newline.md': 'kumquat',
  'Attachments/diagram.png': 'x',
};

function obsidian(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-'));
  for (const [p, content] of Object.entries({ ...NOTES, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), content);
  }
  return dir;
}

/** Every file outside the-vault/: content hash and modified time. */
function snapshot(dir) {
  const out = {};
  const visit = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (f === path.join(dir, 'the-vault')) continue;
      if (e.isDirectory()) visit(f);
      else out[path.relative(dir, f)] = [crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), fs.statSync(f).mtimeMs];
    }
  };
  visit(dir);
  return out;
}

function setup(extra, opts = {}) {
  const dir = obsidian(extra);
  const r = initVault({ dir, obsidian: true, exclude: ['Journal'], name: 'Mine', ...opts });
  return { dir, root: r.root, r, cfg: loadConfig(r.root) };
}
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const paths = (root, cfg, q) => search(root, cfg, q, { limit: 50 }).map((h) => h.path);

test('init --obsidian adds one folder, changes nothing else, and lints clean', () => {
  const dir = obsidian();
  const before = snapshot(dir);
  const top = fs.readdirSync(dir);
  const r = initVault({ dir, obsidian: true, exclude: ['Journal'] });
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(fs.readdirSync(dir).filter((x) => !top.includes(x)), ['the-vault']);
  assert.equal(r.git, false, 'no git repository is made inside someone’s notes');
  assert.deepEqual(r.notes.exclude, ['Templates', 'Archive', 'Journal']); // Obsidian's own settings, then ours
  const cfg = loadConfig(r.root);
  assert.equal(cfg.git.commit, false);
  assert.deepEqual(lint(r.root, cfg), []);
});

test('init --obsidian refuses a folder that is not an Obsidian vault, and a private folder that does not exist', () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-'));
  assert.throws(() => initVault({ dir: plain, obsidian: true }), /not an Obsidian vault/);
  const dir = obsidian();
  assert.throws(() => initVault({ dir, obsidian: true, exclude: ['Jornal'] }), /nothing in .* is called "Jornal"/);
  assert.equal(fs.existsSync(path.join(dir, 'the-vault')), false);
});

test('search finds every note that has the words, and none that are kept out', () => {
  const { root, cfg } = setup();
  const got = paths(root, cfg, 'retry').filter((p) => p.startsWith('../'));
  assert.deepEqual(got.sort(), ['../Billing MOC.md', '../Projects/Retry policy.md']);
  assert.deepEqual(paths(root, cfg, 'retries').filter((p) => p.startsWith('../')).sort(), ['../Daily/2026-12-01.md', '../Projects/Retry policy.md']);
  assert.equal(paths(root, cfg, 'kiwi')[0], '../Windows.md');
  assert.equal(paths(root, cfg, 'kumquat')[0], '../No newline.md');
});

test('search knows a note by its file name, its aliases and its tags', () => {
  const { root, cfg } = setup();
  assert.equal(search(root, cfg, 'queue design')[0].path, '../Projects/Queue design.md');
  const alias = search(root, cfg, 'backoff rules')[0];
  assert.equal(alias.path, '../Projects/Retry policy.md');
  assert.equal(alias.lane, 'note');
  assert.equal(search(root, cfg, 'payments')[0].path, '../Projects/Retry policy.md');
  assert.match(formatResults(search(root, cfg, 'backoff rules'), 'x'), /\[your note\] Retry policy/);
});

test('a note named exactly what was asked comes first, however often others use the word', () => {
  const extra = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`R/Review ${i}.md`, '# Review\nreview review review review\n']));
  const { root, cfg } = setup({ ...extra, 'review.md': `${'filler words here '.repeat(300)}\n` });
  assert.equal(search(root, cfg, 'Review')[0].path, '../review.md');
});

test('readNote survives properties the small YAML reader refuses, and code is not read as tags', () => {
  const n = readNote('---\nup: {a: 1}\n- odd\naliases: ["One, two", Three]\ntags:\n  - a/b\n---\nText #real `#code` 5#not #123\n```\n#fenced\n```\n', '/x/My note.md');
  assert.equal(n.title, 'My note');
  assert.ok(n.aliases.includes('Three'));
  assert.deepEqual(n.tags.sort(), ['a/b', 'real']);
  assert.doesNotMatch(n.body, /aliases/);
});

test('wikilinks: heading, block, alias, embed, table pipe, dots in a name; not attachments or code', () => {
  assert.deepEqual(wikilinks('[[A#h|x]] ![[B#^id]] [[C\\|c]] [[v1.2 plan]] [[d.md]] [[p.png]] `[[code]]` [[#here]]\n```\n[[fence]]\n```'), ['A', 'B', 'C', 'v1.2 plan', 'd']);
  const files = ['/v/a/Plan.md', '/v/b/Plan.md'];
  const r = linkResolver(files, new Map([['road map', '/v/a/Plan.md']]));
  assert.equal(r('b/Plan'), '/v/b/Plan.md');
  assert.equal(r('Road Map'), '/v/a/Plan.md');
  assert.equal(r('c/Plan'), null);
});

test('exclude: a bare name at any depth, a path from the top, any case, and never a partial name', () => {
  assert.ok(isExcluded('Life/journal/x.md', ['Journal']));
  assert.ok(isExcluded('Life/Secret.md', ['secret']));
  assert.ok(isExcluded('Work/HR/x.md', ['Work/HR/']));
  assert.equal(isExcluded('Work/HR2/x.md', ['Work/HR']), false);
  assert.equal(isExcluded('Journaling tips.md', ['Journal']), false);
  assert.equal(isExcluded('a.md', ['', '/']), false);
});

test('a session anywhere in the Obsidian vault finds it; another the-vault folder does not hijack its parent', () => {
  const { dir, root } = setup();
  const env = { THE_VAULT_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'home-')) };
  assert.equal(findRoot(path.join(dir, 'Projects'), env), root);
  assert.equal(findRoot(root, env), root);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'other-'));
  initVault({ dir: path.join(other, 'the-vault'), git: false });
  assert.equal(findRoot(other, env), null);
});

test('the session start says whose notes they are, within the size limit', () => {
  const { dir, root, cfg } = setup();
  const text = renderRouter(root, cfg);
  assert.ok(text.includes(`Every other note in ${dir} is the user's own`));
  assert.ok(Buffer.byteLength(text) <= cfg.router.max_bytes);
  const env = { ...process.env, VAULT_AUTO: 'off', VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'st-')) };
  const hook = runHook('session-start', JSON.stringify({ session_id: 's', cwd: path.join(dir, 'Projects'), source: 'startup' }), env);
  assert.match(hook.stdout, /the user's own/);
});

test('lint checks our links to notes and counts theirs to us, and never judges a note', () => {
  const { dir, root, cfg } = setup({ 'Reads us.md': 'see [[linked page]]\n' });
  write(root, 'wiki/linked page.md', page('concept', 'x', '# Linked\n\nSee [[Backoff rules]], [[Projects/Queue design]], [[Private]] and [[Nothing here]].\n'));
  assert.deepEqual(lint(root, cfg).map((f) => [f.level, f.path, f.message]), [['warning', 'wiki/linked page.md', '[[Nothing here]] matches no note']]);
  assert.ok(dir);
});

const WIKI = page('reference', 'deliveries', `# Deliveries\n\nFollows the queue design.\n\n${RETRY} ${RETRY}\n\n- \`RETRY_MAX\` is 8.\n`);

test('related: a wiki page links to notes with [[links]], notes are never paired with each other, daily notes are left out', () => {
  const { dir, root, cfg } = setup();
  write(root, 'wiki/deliveries.md', WIKI);
  const { pairs } = relatedPairs(root, cfg);
  assert.deepEqual(pairs.map((p) => [p.a, p.b, p.nameOnly]).sort(), [['../Projects/Queue design.md', 'wiki/deliveries.md', true], ['../Projects/Retry policy.md', 'wiki/deliveries.md', false]]);
  const before = snapshot(dir);
  runCohesion(root, cfg, { linksOnly: true });
  const text = fs.readFileSync(path.join(root, 'wiki/deliveries.md'), 'utf8');
  assert.match(text, /- \[\[Queue design\]\]\n- \[\[Retry policy\]\]/);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(lint(root, cfg).filter((f) => f.check === 'links').length, 0);
  runCohesion(root, cfg, { linksOnly: true });
  assert.equal(fs.readFileSync(path.join(root, 'wiki/deliveries.md'), 'utf8'), text, 'a second run changes nothing');
});

test('the starter page is not compared with notes', () => {
  const { root, cfg } = setup({ 'How this vault works.md': fs.readFileSync(path.join(setup().root, 'wiki/how-this-vault-works.md'), 'utf8') });
  assert.deepEqual(relatedPairs(root, cfg).pairs, []);
});

test('two notes with one name are linked by path', () => {
  const { root, cfg } = setup({ 'Old/Queue design.md': 'x\n' });
  write(root, 'wiki/deliveries.md', WIKI);
  runCohesion(root, cfg, { linksOnly: true });
  assert.match(fs.readFileSync(path.join(root, 'wiki/deliveries.md'), 'utf8'), /\[\[Projects\/Queue design\|Queue design\]\]/);
});

test('a popular note can be linked from more pages than the per-page cap', () => {
  const { root, cfg } = setup();
  for (let i = 0; i < 7; i++) write(root, `wiki/p${i}.md`, page('concept', `s${i}`, `# P${i}\n\nSee the queue design. ${'word'.repeat(3)}${i} ${Array.from({ length: 45 }, (_, k) => `term${i}x${k}`).join(' ')}\n`));
  runCohesion(root, cfg, { linksOnly: true });
  for (let i = 0; i < 7; i++) assert.match(fs.readFileSync(path.join(root, `wiki/p${i}.md`), 'utf8'), /\[\[Queue design\]\]/, `p${i}`);
});

test('the whole nightly loop leaves every note byte-for-byte the same, and files a note that looks wrong in proposed.md', () => {
  const { dir, root, cfg } = setup();
  write(root, 'wiki/deliveries.md', WIKI);
  stage(root, cfg, { name: 'notes-schedule', text: 'Deliveries run at 02:00.' });
  const before = snapshot(dir);
  const asked = [];
  const runner = (prompt, { schema }) => {
    asked.push(prompt);
    const p = schema.properties;
    if (p.contradicts) return { contradicts: true, claim_a: 'Keep `RETRY_MAX` at 5.', claim_b: '`RETRY_MAX` is 8.', why: 'Different caps.', confidence: 9 };
    if (p.facts) return { facts: [{ fact: 'Deliveries run at 02:00.', about: ['deliveries'] }] };
    if (p.heading) return { skip: false, heading: 'Schedule', markdown: '- Deliveries run at 02:00.' };
    if (p.category) return { category: 'notes', reason: 'x' };
    return { proposals: [], results: [], items: [], tags: [] };
  };
  const env = { ...process.env, VAULT_PROJECTS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')), VAULT_PRIVATE_SESSIONS: path.join(os.tmpdir(), 'none') };
  const r = tick(root, cfg, { runner, env });
  assert.ok(r.ok, r.summary);
  assert.equal(r.steps.find((s) => s.name === 'git').line, 'off');
  assert.deepEqual(snapshot(dir), before);
  assert.match(fs.readFileSync(path.join(root, 'wiki/deliveries.md'), 'utf8'), /run at 02:00/);
  assert.match(fs.readFileSync(path.join(root, 'proposed.md'), 'utf8'), /`\.\.\/Projects\/Retry policy\.md` vs `wiki\/deliveries\.md`[\s\S]*Keep `RETRY_MAX` at 5/);
  assert.ok(asked.every((p) => !/feelings|retry archive|retry template/.test(p)), 'kept-out notes never reach a model');
  assert.ok(!fs.readFileSync(path.join(dir, 'Projects/Retry policy.md'), 'utf8').includes(BEGIN));
});

test('doctor counts the notes and warns when an exclude name matches nothing; a missing folder fails', () => {
  const { dir, root } = setup();
  const find = () => doctor(root, loadConfig(root), { env: { PATH: '' }, home: fs.mkdtempSync(path.join(os.tmpdir(), 'h-')), run: () => ({ status: 1, stdout: '' }) }).filter((f) => f.name === 'notes');
  assert.equal(noteFiles(root, loadConfig(root)).length, 6);
  assert.deepEqual(find().map((f) => f.level), ['ok']);
  assert.match(find()[0].message, /6 of your notes are searchable, read-only; kept out: Templates, Archive, Journal/);
  fs.renameSync(path.join(dir, 'Journal'), path.join(dir, 'Diary'));
  assert.deepEqual(find().map((f) => f.level), ['ok', 'warn']);
  const y = path.join(root, 'vault.yaml');
  fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('path: ..', 'path: ../gone'));
  assert.deepEqual(find().map((f) => f.level), ['fail']);
  assert.match(formatResults(search(root, loadConfig(root), 'frontmatter'), 'x'), /notes folder .* is missing/);
});

test('a vault without notes: is untouched by all this', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v-'));
  fs.writeFileSync(path.join(root, 'Outside.md'), 'retry\n');
  initVault({ dir: path.join(root, 'v'), git: false });
  const cfg = loadConfig(path.join(root, 'v'));
  assert.deepEqual(noteFiles(path.join(root, 'v'), cfg), []);
  assert.doesNotMatch(renderRouter(path.join(root, 'v'), cfg), /user's own/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'v/vault.yaml'), 'utf8'), /^notes:/m);
});

test('CLI: init --obsidian, then search from inside the notes', () => {
  const dir = obsidian();
  const env = { ...process.env, THE_VAULT_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'home-')) };
  const run = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
  const ok = run(['init', '--obsidian', dir, '--exclude', 'Journal', '--yes'], os.tmpdir());
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /searchable and never written to; kept out: Templates, Archive, Journal/);
  assert.match(run(['search', 'backoff rules'], path.join(dir, 'Projects')).stdout, /^\.\.\/Projects\/Retry policy\.md/);
  assert.equal(run(['init', '--obsidian', dir, '--yes'], os.tmpdir()).status, 2, 'a second init changes nothing');
  assert.equal(run(['init', '--obsidian', os.tmpdir(), '--yes'], os.tmpdir()).status, 2);
});
