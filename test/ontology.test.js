import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { loadVocabulary, resolveTerm, withNarrower, expandQuery, vocabularyProblems } from '../src/vocabulary.js';
import { search, formatResults } from '../src/search.js';
import { lint } from '../src/lint.js';
import { runHook } from '../src/hook.js';
import { place } from '../src/integrate.js';
import { projectFor, pagesFor, elsewhereCommand } from '../src/elsewhere.js';
import { pageIndex } from '../src/integrate.js';
import { checkPage, setFrontmatter, autotag, warnOnWrite } from '../src/tags.js';

const stateEnv = () => ({ VAULT_AUTO: 'off', VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) });
const files = {
  'vocabulary/terms.yaml': 'queue:\n  def: the job queue service\n  kind: named\npayments:\n  def: taking money\n  kind: named\nretry-policy:\n  def: how failed work is retried\n  kind: concept\n',
  'vocabulary/labels.yaml': 'queue:\n  alt: [job runner, worker pool]\n  hidden: [celery]\nretry-policy:\n  alt: [backoff]\n',
  'vocabulary/hierarchy.yaml': 'retry-policy: payments\nqueue: payments\n',
  'wiki/queue.md': page('concept', 'queue', '# Worker pool\n\nThe fleet that drains jobs. Scale it with the replicas value.\n'),
  'wiki/retry.md': page('runbook', 'retry-policy', '# Retries\n\nCapped at five attempts.\n', 'applies-when: editing deploy config\n'),
  'wiki/pay.md': page('concept', 'payments', '# Payments\n\nCharges and refunds.\n'),
  'wiki/other.md': page('concept', 'retry-policy', '# Another retry page\n\nMore on retries.\n'),
};

test('vocabulary: terms, labels and hierarchy load; an alternate or hidden label resolves; narrower is transitive', () => {
  const root = makeVault(files);
  const cfg = loadConfig(root);
  const pages = pageIndex(root, cfg);
  const v = loadVocabulary(root, cfg, pages.map((p) => ({ rel: p.rel, about: p.about })));
  assert.equal(resolveTerm(v, 'job runner').id, 'queue');
  assert.equal(resolveTerm(v, 'Celery').id, 'queue');
  assert.equal(resolveTerm(v, 'nope'), null);
  assert.deepEqual([...withNarrower(v, 'payments')].sort(), ['payments', 'queue', 'retry-policy']);
  assert.equal(v.get('queue').def, 'the job queue service');
  assert.deepEqual(v.get('queue').pages, ['wiki/queue.md']);
});

test('search: a page is found by an alternate name it never uses, and says how; --no-expand turns it off', () => {
  const root = makeVault(files);
  const cfg = loadConfig(root);
  const r = search(root, cfg, 'job runner');
  assert.equal(r[0].path, 'wiki/queue.md');
  assert.equal(r[0].via !== null, true);
  assert.match(formatResults(r, 'job runner'), /found via/);
  assert.equal(search(root, cfg, 'celery')[0].path, 'wiki/queue.md'); // a hidden label finds it too
  assert.equal(search(root, cfg, 'job runner', { expand: false }).some((x) => x.path === 'wiki/queue.md' && !x.partial), false);
});

test('search: a broad term reaches pages tagged with it or anything below it, and nothing else', () => {
  const root = makeVault(files);
  const r = search(root, loadConfig(root), 'payments').map((x) => x.path);
  assert.ok(r.includes('wiki/queue.md'));
  assert.ok(r.includes('wiki/retry.md'));
  const none = search(root, loadConfig(root), 'queue').map((x) => x.path);
  assert.equal(none.includes('wiki/pay.md'), false);
});

test('search: a name that means two things here carries a note; a vault with no vocabulary is unchanged', () => {
  const root = makeVault({ ...files, 'vocabulary/terms.yaml': files['vocabulary/terms.yaml'] + 'knowledge-service:\n  def: the GCP one\n  kind: named\n', 'vocabulary/labels.yaml': 'queue:\n  alt: [pool]\n  not: [knowledge-service]\nknowledge-service:\n  not: [queue]\n' });
  const r = search(root, loadConfig(root), 'pool');
  assert.match(r.notes[0], /not knowledge-service/);
  const plain = makeVault({ 'wiki/a.md': page('concept', 'x', '# A\n\nhello world\n') });
  assert.deepEqual(search(plain, loadConfig(plain), 'hello').map((x) => x.path), ['wiki/a.md']);
});

test('lint: vocabulary problems — unknown parent, cycle, clashing label, concept with one page, unknown about, alternate used as id', () => {
  const root = makeVault({
    'vocabulary/terms.yaml': ['a', 'b', 'c', 'd'].map((x, i) => `${x}:\n  def: ${x} thing\n  kind: ${i ? 'named' : 'concept'}\n`).join(''),
    'vocabulary/labels.yaml': 'b:\n  alt: [shared, bee]\nc:\n  alt: [shared]\n',
    'vocabulary/hierarchy.yaml': 'a: ghost\nc: d\nd: c\n',
    'wiki/p.md': page('concept', 'bee, unknown-thing', '# P\n'),
    'index.md': '# i\n[p](wiki/p.md)\n',
  });
  const msgs = lint(root, loadConfig(root)).filter((f) => f.check === 'vocabulary').map((f) => f.message).join('\n');
  assert.match(msgs, /ghost/);
  assert.match(msgs, /own ancestor/);
  assert.match(msgs, /label "shared" names/);
  assert.match(msgs, /concept a is the subject of 0 page/);
  assert.match(msgs, /about "unknown-thing" is not in the vocabulary/);
  assert.match(msgs, /about "bee" is an alternate name: use b/);
});

test('lint: a vault with no vocabulary files adds no vocabulary findings; names separated by not: are fine', () => {
  const root = makeVault({ 'wiki/a.md': page('concept', 'x', '# A\n'), 'index.md': '[a](wiki/a.md)\n' });
  assert.equal(lint(root, loadConfig(root)).filter((f) => f.check === 'vocabulary').length, 0);
  const ok = makeVault({
    'vocabulary/terms.yaml': 'k1:\n  def: one\n  kind: named\nk2:\n  def: two\n  kind: named\n',
    'vocabulary/labels.yaml': 'k1:\n  alt: [knowledge]\n  not: [k2]\nk2:\n  alt: [knowledge]\n  not: [k1]\n',
  });
  assert.equal(lint(ok, loadConfig(ok)).filter((f) => f.message.includes('label "knowledge"')).length, 0);
});

test('integrate place(): a fact tagged with an alternate name lands on the page tagged with the id; with no page for it, on a page about its broader term', () => {
  const root = makeVault(files);
  const cfg = loadConfig(root);
  const pages = pageIndex(root, cfg);
  const v = loadVocabulary(root, cfg, pages.map((p) => ({ rel: p.rel, about: p.about })));
  const [map] = place(root, cfg, [{ fact: 'jobs drain faster with more replicas', about: ['job runner'] }], pages, v);
  assert.deepEqual(Object.keys(map), ['wiki/queue.md']);
  const { 'wiki/queue.md': _gone, ...without } = files;
  const lone = makeVault(without);
  const p2 = pageIndex(lone, cfg);
  const v2 = loadVocabulary(lone, cfg, p2.map((p) => ({ rel: p.rel, about: p.about })));
  const [m2] = place(lone, cfg, [{ fact: 'workers need a pool size', about: ['queue'] }], p2, v2);
  assert.deepEqual(Object.keys(m2), ['wiki/pay.md']);
});

const projCfg = 'types: [concept, decision, runbook]\nprojects:\n  api:\n    match: [api-service]\n    about: [payments]\n';

test('elsewhere: a project lists pages about its terms and what is below them, rules first, house rules apart; the router shows a capped block', () => {
  const root = makeVault({ ...files, 'vault.yaml': projCfg, 'wiki/house.md': page('standard' in {} ? 'x' : 'concept', 'working-style', '# House\n', 'applies-when: any task\n') });
  const cfg = loadConfig(root);
  assert.equal(projectFor(cfg, '/work/api-service/src').name, 'api');
  assert.equal(projectFor(cfg, '/work/other'), null);
  const g = pagesFor(root, cfg, pageIndex(root, cfg), 'api');
  assert.deepEqual(g.rules.map((p) => p.rel), ['wiki/retry.md']);
  assert.ok(g.direct.some((p) => p.rel === 'wiki/pay.md'));
  assert.ok(g.below.some((p) => p.rel === 'wiki/queue.md'));
  assert.deepEqual(g.house.map((p) => p.rel), ['wiki/house.md']);
  assert.match(elsewhereCommand(root, cfg, pageIndex(root, cfg), 'api'), /Rules[\s\S]*wiki\/retry\.md[\s\S]*Apply everywhere[\s\S]*wiki\/house\.md/);
  const out = JSON.parse(runHook('session-start', JSON.stringify({ cwd: path.join(root, 'api-service') }), stateEnv()).stdout).hookSpecificOutput.additionalContext;
  assert.match(out, /Pages for api/);
  assert.match(out, /wiki\/retry\.md: Retries \(applies when: editing deploy config\)/);
  const away = JSON.parse(runHook('session-start', JSON.stringify({ cwd: root }), stateEnv()).stdout).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(away, /Pages for api/);
});

test('tags: checkPage names what is wrong; a Write of an untagged wiki page is warned once per session, never blocked', () => {
  const root = makeVault(files);
  const cfg = loadConfig(root);
  const v = loadVocabulary(root, cfg, []);
  assert.deepEqual(checkPage(page('concept', 'queue'), cfg, v), []);
  assert.match(checkPage('# no frontmatter', cfg, v)[0], /no frontmatter/);
  assert.match(checkPage(page('widget', 'queue'), cfg, v)[0], /not one of/);
  assert.match(checkPage(page('concept', 'celery'), cfg, v)[0], /use queue/);
  const env = stateEnv();
  const input = { session_id: 's', cwd: root, tool_name: 'Write', tool_input: { file_path: path.join(root, 'wiki/new.md'), content: '# New\n' } };
  const w = warnOnWrite(input, root, cfg, env);
  assert.match(w, /wiki\/new\.md will not lint clean/);
  assert.match(w, /Known terms: .*queue/);
  assert.equal(warnOnWrite(input, root, cfg, env), null);
  const r = runHook('pre-tool-use', JSON.stringify({ ...input, session_id: 'other' }), env);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /will not lint clean/);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, undefined);
  assert.equal(warnOnWrite({ ...input, tool_input: { file_path: path.join(root, 'notes.md'), content: '#' } }, root, cfg, env), null);
});

test('tags: setFrontmatter keeps the body byte for byte, replaces about, adds type, or prepends a header', () => {
  const body = '# T\n\nbody  with   spaces\r\n\n';
  assert.equal(setFrontmatter(`---\ntype: concept\n---\n${body}`, { type: '', about: ['a', 'b'] }), `---\ntype: concept\nabout: [a, b]\n---\n${body}`);
  assert.equal(setFrontmatter('---\r\ntype: concept\r\n---\r\n# T\r\n', { type: '', about: ['a'] }), '---\r\ntype: concept\r\nabout: [a]\r\n---\r\n# T\r\n');
  assert.equal(setFrontmatter(`---\nabout:\n  - old\ntype: concept\n---\n${body}`, { type: '', about: ['new'] }), `---\ntype: concept\nabout: [new]\n---\n${body}`);
  assert.equal(setFrontmatter(`---\nverified: 2026-01-01\n---\n${body}`, { type: 'runbook', about: ['x'] }), `---\ntype: runbook\nverified: 2026-01-01\nabout: [x]\n---\n${body}`);
  assert.equal(setFrontmatter('# T\r\nx\r\n', { type: 'concept', about: ['x'] }), '---\r\ntype: concept\r\nabout: [x]\r\n---\r\n# T\r\nx\r\n');
});

test('autotag: tags an untagged page keeping body and mtime; a named subject joins the vocabulary; a concept waits for a second page; plans are skipped; a failed call changes nothing', () => {
  const root = makeVault({
    'wiki/a.md': '---\ntype: concept\n---\n# Queue notes\n\nthe pool\n',
    'wiki/b.md': '# Cache\n\nredis details\n',
    'wiki/c.md': '---\ntype: concept\n---\n# Idea one\n',
    'wiki/d.md': '---\ntype: concept\n---\n# Idea two\n',
    'wiki/plan.md': '---\ntype: plan\n---\n# A plan\n',
    ...{ 'vocabulary/terms.yaml': files['vocabulary/terms.yaml'], 'vocabulary/labels.yaml': files['vocabulary/labels.yaml'] },
  });
  const cfg = loadConfig(root);
  fs.utimesSync(path.join(root, 'wiki/a.md'), new Date('2026-01-01'), new Date('2026-01-01'));
  const answers = {
    'wiki/a.md': { about: ['worker pool', 'made-up'] },
    'wiki/b.md': { about: [], type: 'runbook', new_subject: { name: 'Redis Cache', kind: 'named', def: 'the "shared" cache' } },
    'wiki/c.md': { about: [], new_subject: { name: 'idempotency', kind: 'concept', def: 'doing it twice is safe' } },
    'wiki/d.md': { about: [], new_subject: { name: 'idempotency', kind: 'concept', def: 'doing it twice is safe' } },
  };
  const runner = (prompt) => answers[/=== Page (\S+) ===/.exec(prompt)[1]];
  const r = autotag(root, cfg, { runner, now: new Date('2026-12-09') });
  assert.equal(r.considered, 4); // the plan is skipped
  const a = fs.readFileSync(path.join(root, 'wiki/a.md'), 'utf8');
  assert.equal(a, '---\ntype: concept\nabout: [queue]\n---\n# Queue notes\n\nthe pool\n'); // alt resolved, unknown id dropped
  assert.equal(fs.statSync(path.join(root, 'wiki/a.md')).mtime.toISOString().slice(0, 10), '2026-01-01');
  assert.match(fs.readFileSync(path.join(root, 'wiki/b.md'), 'utf8'), /^---\ntype: runbook\nabout: \[redis-cache\]\n---\n# Cache\n\nredis details\n$/);
  assert.match(fs.readFileSync(path.join(root, 'vocabulary/terms.yaml'), 'utf8'), /redis-cache:\n  def: "the 'shared' cache"\n  kind: named\n  ref: "wiki\/b\.md"/);
  // The first concept page only becomes a candidate; the second promotes the term and is tagged.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'wiki/c.md'), 'utf8'), /about:/);
  assert.match(fs.readFileSync(path.join(root, 'wiki/d.md'), 'utf8'), /about: \[idempotency\]/);
  assert.match(fs.readFileSync(path.join(root, 'vocabulary/terms.yaml'), 'utf8'), /idempotency:\n  def: "doing it twice is safe"\n  kind: concept/);
  assert.equal(fs.existsSync(path.join(root, 'vocabulary/candidates.yaml')), false);
  assert.match(fs.readFileSync(path.join(root, 'applied.md'), 'utf8'), /Auto-applied to Vocabulary[\s\S]*wiki\/a\.md/);
  assert.equal(fs.readFileSync(path.join(root, 'wiki/plan.md'), 'utf8'), '---\ntype: plan\n---\n# A plan\n');
  // the next run finds the first concept page and tags it with the now-known term
  const again = autotag(root, cfg, { runner: () => ({ about: ['idempotency'] }) });
  assert.equal(again.tagged.includes('wiki/c.md'), true);
  const bad = makeVault({ 'wiki/x.md': '# X\n' });
  const f = autotag(bad, loadConfig(bad), { runner: () => { throw new Error('boom'); } });
  assert.equal(f.errors.length, 1);
  assert.equal(fs.readFileSync(path.join(bad, 'wiki/x.md'), 'utf8'), '# X\n');
});
