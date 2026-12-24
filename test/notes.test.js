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
import { runIntegrate } from '../src/integrate.js';
import { gitSync } from '../src/gitsync.js';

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
  assert.deepEqual(r.notes.exclude, ['/Templates', '/Archive', 'Journal']); // Obsidian's own settings, then ours
  assert.deepEqual(r.notes.notCopied, ['/^scratch/']);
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
  assert.match(find()[0].message, /6 of your notes are searchable, read-only; kept out: \/Templates, \/Archive, Journal/);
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
  assert.match(ok.stdout, /searchable and never written to; kept out: \/Templates, \/Archive, Journal/);
  assert.match(run(['search', 'backoff rules'], path.join(dir, 'Projects')).stdout, /^\.\.\/Projects\/Retry policy\.md/);
  assert.equal(run(['init', '--obsidian', dir, '--yes'], os.tmpdir()).status, 2, 'a second init changes nothing');
  assert.equal(run(['init', '--obsidian', os.tmpdir(), '--yes'], os.tmpdir()).status, 2);
});

// ---------------------------------------------------------------- found by an independent review of this feature

const posix = process.platform !== 'win32';
const yaml = (root, fn) => fs.writeFileSync(path.join(root, 'vault.yaml'), fn(fs.readFileSync(path.join(root, 'vault.yaml'), 'utf8')));
const none = () => ({ contradicts: false, items: [], tags: [], proposals: [], results: [], facts: [] });
const quiet = () => ({ ...process.env, VAULT_PROJECTS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')), VAULT_PRIVATE_SESSIONS: path.join(os.tmpdir(), 'none') });

test('dirs: may not point at the person’s folders, by path or by link', () => {
  const { dir, root } = setup({ 'Inbox/Call mum.md': 'x\n' });
  yaml(root, (y) => `${y}\ndirs:\n  inbox: ../Inbox\n`);
  assert.throws(() => loadConfig(root), /dirs\.inbox .* is not a folder inside/);
  const cli = spawnSync(process.execPath, [BIN, 'tick', '--no-git'], { cwd: root, encoding: 'utf8', env: { ...quiet(), VAULT_LLM_CMD: 'false' } });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /^vault\.yaml: dirs\.inbox/);
  assert.ok(fs.existsSync(path.join(dir, 'Inbox/Call mum.md')));
  if (posix) {
    yaml(root, (y) => y.replace('../Inbox', 'linked'));
    fs.symlinkSync(path.join(dir, 'Inbox'), path.join(root, 'linked'));
    assert.throws(() => loadConfig(root), /dirs\.inbox/);
  }
});

test('a link inside the-vault/ that leads out stops everything before a read or a write; one that stays inside is fine', { skip: !posix }, () => {
  const spots = { 'wiki/billing.md': '../../Billing MOC.md', 'raw/notes': '../../Projects', 'log.md': '../Gone.md', '.the-vault': '../Projects', 'wiki/s.md': '../../Journal/Private.md' };
  for (const [at, to] of Object.entries(spots)) {
    const { dir, root } = setup();
    fs.rmSync(path.join(root, at), { recursive: true, force: true });
    fs.symlinkSync(to, path.join(root, at));
    const before = snapshot(dir);
    const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: { ...quiet(), VAULT_LLM_CMD: 'false' } });
    for (const c of [['tick'], ['search', 'feelings'], ['recent'], ['doctor'], ['recall', '--session', 'abcdefgh', 'x']]) {
      const r = run(...c);
      assert.deepEqual([r.status, /is a link to something outside/.test(r.stderr), r.stdout], [2, true, ''], `${at} ${c[0]} ${r.stderr}`);
    }
    assert.deepEqual(snapshot(dir), before, at);
    const hook = runHook('session-start', JSON.stringify({ session_id: 's', cwd: root, source: 'startup' }), { ...quiet(), VAULT_AUTO: 'off' });
    assert.match(hook.stdout, /the-vault is off until this is fixed/);
  }
  const { root } = setup();
  fs.symlinkSync('how-this-vault-works.md', path.join(root, 'wiki/same.md'));
  assert.ok(loadConfig(root));
});

test('an accented name is kept out in either Unicode form, and found by either', () => {
  const nfd = 'Prive\u0301';
  const nfcName = nfd.normalize('NFC');
  assert.ok(isExcluded(`${nfd}/diary.md`, [nfcName]));
  assert.ok(isExcluded(`${nfcName}/diary.md`, [`/${nfd}/`]));
  const { root, cfg } = setup({ [`${nfd}/diary.md`]: 'plum\n', 'Cafe\u0301.md': 'x\n' }, { exclude: ['Journal', nfcName] });
  assert.deepEqual(paths(root, cfg, 'plum'), []);
  assert.equal(paths(root, cfg, 'Caf\u00e9').length, 1);
});

test('exclude: top-level only with a slash, stray spaces, doubled slashes and /* are read as meant', () => {
  assert.equal(isExcluded('Projects/Archive/x.md', ['/Archive']), false);
  assert.ok(isExcluded('Archive/x.md', ['/Archive']));
  for (const e of ['Journal ', 'Journal/*', 'Journal/**', './Journal']) assert.ok(isExcluded('Journal/x.md', [e]), e);
  assert.ok(isExcluded('Work/HR/x.md', ['Work//HR']));
  assert.ok(isExcluded('Work/HR/x.md', ['Work\\HR']));
});

test('a link to a note goes away once the note is kept out, renamed or removed', () => {
  const { dir, root, cfg } = setup({ 'Private/Merger plans.md': 'secret\n' });
  write(root, 'wiki/a.md', page('concept', 'a', `# A\n\nSee the merger plans. ${Array.from({ length: 45 }, (_, k) => `termx${k}`).join(' ')}\n`));
  runCohesion(root, cfg, { linksOnly: true });
  const read = () => fs.readFileSync(path.join(root, 'wiki/a.md'), 'utf8');
  assert.match(read(), /\[\[Merger plans\]\]/);
  yaml(root, (y) => y.replace('"Journal"', '"Journal", "Private"'));
  runCohesion(root, loadConfig(root), { linksOnly: true });
  assert.doesNotMatch(read(), /\[\[Merger plans\]\]|see-also/);
  assert.ok(dir);
});

test('a page type called "note" is an ordinary page', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v-'));
  for (const n of ['a', 'b']) write(root, `wiki/${n}.md`, page('note', n, `# ${n}\n\n${RETRY} ${RETRY}\n`));
  write(root, 'vault.yaml', 'types: [note]\n');
  assert.equal(runCohesion(root, loadConfig(root), { linksOnly: true }).linked.pages, 2);
});

test('a link is exact when our own page or a kept-out note has the same name, and possible when the name has a #', () => {
  const { root, cfg } = setup({ 'Projects/Billing api.md': 'x\n', 'Journal/Queue design.md': 'x\n', 'C# style guide.md': 'x\n' });
  write(root, 'wiki/billing api.md', WIKI.replace('Follows the queue design.', 'Follows the queue design, the billing api and the C# style guide.'));
  runCohesion(root, cfg, { linksOnly: true });
  const text = fs.readFileSync(path.join(root, 'wiki/billing api.md'), 'utf8');
  assert.match(text, /\[\[Projects\/Billing api\|Billing api\]\]/);
  assert.match(text, /\[\[Projects\/Queue design\|Queue design\]\]/);
  assert.match(text, /\[C# style guide\]\(<\.\.\/\.\.\/C%23 style guide\.md>\)/);
  assert.deepEqual(lint(root, cfg).filter((f) => f.check === 'links'), []);
});

test('git: a vault inside a larger repository commits only its own files and never pulls or pushes', () => {
  const { dir, root } = setup();
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', 'Projects');
  const r = gitSync(root, { git: { commit: true, push: true } }, {});
  assert.ok(r.committed);
  assert.match(r.note, /not pushed: the vault is a folder inside a larger repository/);
  const files = git('show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n');
  assert.ok(files.length > 3 && files.every((f) => f.startsWith('the-vault/')), files.join());
  assert.match(git('status', '--porcelain').stdout, /^A  .*Projects/m, 'what the person had staged is still staged');
});

test('many notes on a subject do not stop a fact reaching its page', () => {
  const extra = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`N/n${i}.md`, 'kestrel drains the ledger queue at noon\n']));
  const { root, cfg } = setup(extra);
  write(root, 'wiki/one.md', page('reference', 'paint, kestrel', '# One\n\nColour is blue.\n'));
  write(root, 'wiki/two.md', page('reference', 'ledger, kestrel', '# Two\n\nThe ledger queue.\n'));
  write(root, 'raw/notes/s.md', 'kestrel drains the ledger queue at noon\n');
  const runner = (p, { schema }) => (schema.properties.facts ? { facts: [{ fact: 'kestrel drains the ledger queue at noon', about: ['kestrel'] }] } : { skip: false, heading: 'H', markdown: '- kestrel drains the ledger queue at noon' });
  const r = runIntegrate(root, cfg, { runner, env: quiet() });
  assert.deepEqual([r.applied.length, r.unplaced], [1, 0]);
});

test('a folder that can’t be opened is passed over', { skip: !posix || process.getuid?.() === 0 }, () => {
  const { dir, root, cfg } = setup({ 'Locked/x.md': 'x\n', 'Shut.md': 'x\n' });
  fs.chmodSync(path.join(dir, 'Locked'), 0);
  fs.chmodSync(path.join(dir, 'Shut.md'), 0);
  try {
    assert.ok(paths(root, cfg, 'backoff rules').length);
    lint(root, cfg);
    runCohesion(root, cfg, { linksOnly: true });
    doctor(root, cfg, { env: { PATH: '' }, home: dir, run: () => ({ status: 1, stdout: '' }) });
  } finally {
    fs.chmodSync(path.join(dir, 'Locked'), 0o755);
    fs.chmodSync(path.join(dir, 'Shut.md'), 0o644);
  }
});

test('an alias keeps its comma in a list and is split only in a plain line', () => {
  assert.deepEqual(readNote('---\naliases: ["Smith, John", Jo]\n---\n', 'a.md').aliases, ['Smith, John', 'Jo']);
  assert.deepEqual(readNote('---\nup: {a: 1}\n- odd\naliases: ["Smith, John", Jo]\n---\n', 'a.md').aliases, ['Smith, John', 'Jo']);
  assert.deepEqual(readNote('---\naliases: one, two\n---\n', 'a.md').aliases, ['one', 'two']);
});

test('a very long line of unclosed links does not stall lint', () => {
  const { root, cfg } = setup({ 'Long.md': '[[x '.repeat(25000) });
  write(root, 'wiki/long.md', page('concept', 'l', `# L\n\n${'[[x '.repeat(25000)}\n`));
  const t = Date.now();
  lint(root, cfg);
  assert.ok(Date.now() - t < 2500, `${Date.now() - t} ms`);
});

test('notes in other alphabets are found by name', () => {
  const { root, cfg } = setup({ 'Планы на год.md': 'x\n', '会議.md': 'x\n' });
  assert.equal(paths(root, cfg, 'планы')[0], '../Планы на год.md');
  assert.equal(paths(root, cfg, '会議')[0], '../会議.md');
});

test('lint does not report a [[test]] in a saved source, which is never edited', () => {
  const { root, cfg } = setup();
  write(root, 'raw/notes/script.md', 'if [[ -f x ]]; then\n');
  assert.deepEqual(lint(root, cfg), []);
});

test('a plain word is found when it touches another script or an emoji, and a huge word does not stop search', () => {
  const { root, cfg } = setup({ 'a.md': '使用Kafka集群部署\n', 'b.md': '⚠️Deploy only on Monday\n', 'c.md': 'CO₂ level\n', 'd.md': `${'x_'.repeat(200000)}y\n` });
  for (const [q, p] of [['kafka', 'a'], ['deploy', 'b'], ['CO', 'c']]) assert.equal(paths(root, cfg, q)[0], `../${p}.md`, q);
});

test('notes in a separate folder: our own links still resolve', () => {
  const { dir } = setup();
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sep-')), 'v');
  initVault({ dir: root, git: false });
  yaml(root, (y) => `${y}\nnotes:\n  path: ${JSON.stringify(dir.split(path.sep).join('/'))}\n`);
  write(root, 'wiki/one.md', page('concept', 'a', '# One\n\n[[two]]\n'));
  write(root, 'wiki/two.md', page('concept', 'b', '# Two\n\n[[one]]\n'));
  assert.deepEqual(lint(root, loadConfig(root)), []);
});

test('a note named with % and # gets a link that works', () => {
  const { root, cfg } = setup({ '100% C# sure.md': 'x\n' });
  write(root, 'wiki/deliveries.md', WIKI.replace('Follows the queue design.', 'Follows 100% C# sure.'));
  runCohesion(root, cfg, { linksOnly: true });
  assert.match(fs.readFileSync(path.join(root, 'wiki/deliveries.md'), 'utf8'), /100%25 C%23 sure\.md/);
  assert.deepEqual(lint(root, cfg).filter((f) => f.check === 'links'), []);
});

test('git: a routed inbox file leaves nothing staged behind', () => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g-')), 'v');
  initVault({ dir: root });
  const text = 'a note long enough for git to see the move as a rename\n'.repeat(5);
  write(root, 'inbox/m.md', text);
  gitSync(root, { git: { commit: true } }, {});
  fs.rmSync(path.join(root, 'inbox/m.md'));
  write(root, 'raw/notes/m.md', text);
  gitSync(root, { git: { commit: true } }, {});
  assert.doesNotMatch(spawnSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, /inbox/);
});

test('a short note that disagrees with a page naming it is checked; a page that only names it is not', () => {
  const { dir, root, cfg } = setup({ 'Projects/Payments worker.md': 'The setting `RETRY_MAX` must stay at 5 in production.\n' });
  const filler = Array.from({ length: 45 }, (_, k) => `termx${k}`).join(' ');
  write(root, 'wiki/pay.md', page('reference', 'pay', `# Pay\n\nThe payments worker runs with setting \`RETRY_MAX\` at 8 in production. ${filler}\n`));
  write(root, 'wiki/other.md', page('reference', 'other', `# Other\n\nThe payments worker is run by another team. ${filler.replaceAll('termx', 'word')}\n`));
  const before = snapshot(dir);
  const asked = [];
  const runner = (p) => (asked.push(p), { contradicts: true, claim_a: '`RETRY_MAX` must stay at 5 in production', claim_b: 'runs with setting `RETRY_MAX` at 8 in production', why: 'x', confidence: 9 });
  const r = runCohesion(root, cfg, { runner });
  assert.equal(asked.length, 1);
  assert.equal(r.contradictions, 1);
  assert.match(fs.readFileSync(path.join(root, 'proposed.md'), 'utf8'), /Payments worker\.md` vs `wiki\/pay\.md`/);
  assert.match(fs.readFileSync(path.join(root, 'wiki/other.md'), 'utf8'), /\[\[Payments worker\]\]/);
  assert.deepEqual(snapshot(dir), before);
});
