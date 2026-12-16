import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runIntegrate, markDone, loadState, pageIndex, vocabulary, place, chunkText } from '../src/integrate.js';
import { amendPage, ground } from '../src/amend.js';
import { laneAction } from '../src/authority.js';
import { renderFile } from '../src/learn.js';
import { BinaryUnavailable } from '../src/llm.js';
import { loadConfig } from '../src/config.js';
import { lint } from '../src/lint.js';
import { makeVault, page } from './helpers.js';

const TYPES = 'types: [concept, decision, runbook, reference, plan]\n';
const mk = (files) => makeVault({ 'vault.yaml': TYPES, 'index.md': '# Index\n\n- [Billing](wiki/billing.md): the billing worker.\n', ...files });
const item = (o) => ({ kind: 'gotcha', statement: 'x', why: 'y', applies_to: [], said_by: 'user', pasted: false, quote: 'q', line: 3, date: '2026-12-08', ...o });
const sessionFile = (items, sid = 's1') => renderFile({ sid, scope: 'billing', rel: '~/t.jsonl', first: 1, last: 9, chunks: 1, firstTs: '2026-12-08T00:00:00Z', lastTs: '2026-12-08T01:00:00Z', items, stamp: '2026-12-09' });

const BILLING = page('reference', 'billing-worker', '# Billing worker\n\nRuns the invoice jobs.\n');

/** A stand-in model. `tags` answers the tagging call, `facts` the extract call, `amend` the page call, `page` a new page. */
function model({ tags, facts, amend, page: pg } = {}) {
  const calls = { tag: 0, facts: 0, amend: 0, page: 0, prompts: [] };
  const fn = (prompt, { schema }) => {
    calls.prompts.push(prompt);
    const p = schema.properties;
    if (p.tags) { calls.tag++; return typeof tags === 'function' ? tags(prompt) : tags || { tags: [] }; }
    if (p.facts) { calls.facts++; return facts || { facts: [] }; }
    if (p.heading) { calls.amend++; return typeof amend === 'function' ? amend(prompt) : amend || { skip: true, reason: 'none' }; }
    if (p.title) { calls.page++; return pg || { skip: true }; }
    throw new Error('unexpected schema');
  };
  fn.calls = calls;
  return fn;
}

const file = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

test('a session-knowledge file is tagged by the model, read in code, placed on its page, and amended with code-supplied provenance', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/session-knowledge/session-s1-knowledge.md', sessionFile([item({ statement: 'Invoice tests fail unless TZ=UTC is set.', why: 'They compare local dates.' })]));
  const m = model({ tags: { tags: [{ n: 1, about: ['Billing-Worker'] }] }, amend: { skip: false, heading: 'Test environment', markdown: '- Invoice tests fail unless `TZ=UTC` is set, because they compare local dates (2026-12-08).' } });
  const r = runIntegrate(root, loadConfig(root), { runner: m, now: new Date('2026-12-09') });
  assert.equal(m.calls.tag, 1);
  assert.equal(m.calls.amend, 1);
  assert.deepEqual(r.applied.map((a) => a[0]), ['wiki/billing.md']);
  const text = fs.readFileSync(path.join(root, 'wiki/billing.md'), 'utf8');
  assert.match(text, /<!-- vault:amend:begin -->\n## Test environment\n\n- Invoice tests fail unless `TZ=UTC`/);
  assert.match(text, /\*Auto-applied 2026-12-09 from a new source \(the-vault integrate\)\. Sources: `raw\/session-knowledge\/session-s1-knowledge\.md`\.\*/);
  assert.match(text, /<!-- vault:amend:end -->\n$/);
  assert.match(fs.readFileSync(path.join(root, 'applied.md'), 'utf8'), /`wiki\/billing\.md`: \*\*Test environment\*\*/);
  assert.match(fs.readFileSync(path.join(root, 'log.md'), 'utf8'), /## \[2026-12-09\] integrate\nPlaced facts from 1 source\(s\) on 1 page/);
  assert.equal(loadState(root).sources['raw/session-knowledge/session-s1-knowledge.md'].status, 'done');
  assert.equal(lint(root, loadConfig(root)).filter((f) => f.level === 'error').length, 0);
  // the model saw the item with its reason, and the reason is in the fact it was given to amend with
  assert.match(m.calls.prompts[0], /1\. \[gotcha\] Invoice tests fail unless TZ=UTC is set\. Why: They compare local dates\./);
  assert.match(m.calls.prompts[1], /F1\. Invoice tests fail unless TZ=UTC is set\. Why: They compare local dates\. \(2026-12-08\)/);
  // done: a second run makes no call
  const again = model();
  assert.equal(runIntegrate(root, loadConfig(root), { runner: again }).due, 0);
});

test('ground drops a written bullet that carries a number, ticket key or `code` name the facts do not', () => {
  const [kept, dropped] = ground('- Limit is 5 for `RETRY_MAX`.\n- Limit is 9.\n- See ABC-12.\n- Uses `OTHER_NAME`.', 'The limit is 5 for RETRY_MAX.');
  assert.equal(kept, '- Limit is 5 for `RETRY_MAX`.');
  assert.equal(dropped.length, 3);
});

test('amendPage appends only: stale facts are reported, contradictions are returned, a skip writes nothing', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  const f = path.join(root, 'wiki/billing.md');
  const before = fs.readFileSync(f, 'utf8');
  assert.equal(amendPage(f, 'F1. A fact.', ['raw/a.md'], { runner: () => ({ skip: true, reason: 'already there' }) }), null);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  const stale = [];
  const am = amendPage(f, 'F1. The limit is 5.\nF2. Old thing.', ['raw/a.md'], {
    runner: () => ({ skip: false, heading: '## Limits', markdown: '- As of the source the limit is 5.', contradictions: ['page says 3'], stale: [{ n: 2, why: 'page says otherwise (2026-12-09)' }] }),
    stale, now: new Date('2026-12-09'),
  });
  assert.deepEqual(am.contradictions, ['page says 3']);
  assert.deepEqual(stale, [{ n: 2, why: 'page says otherwise (2026-12-09)' }]);
  const after = fs.readFileSync(f, 'utf8');
  assert.ok(after.startsWith(before.trimEnd()));
  assert.match(after, /## Limits\n/);
  assert.doesNotMatch(after, /## ##/);
});

test('authority: auto types apply; decision records are silent; plans and unknown types are never touched; amend: off wins', () => {
  const c = loadConfig(mk({}));
  assert.equal(laneAction(c, 'reference'), 'apply');
  assert.equal(laneAction(c, 'runbook'), 'apply');
  assert.equal(laneAction(c, 'decision'), null);
  assert.equal(laneAction(c, 'plan'), null);
  assert.equal(laneAction(c, 'mystery'), null);
  assert.equal(laneAction(c, 'reference', { amend: 'off' }), null);
});

test('a decision page, a plan page and a derived/unknown page are never amended: the fact has no home', () => {
  const root = mk({
    'wiki/retry.md': page('decision', 'retry', '# Retry policy\n'),
    'wiki/roadmap.md': page('plan', 'roadmap', '# Roadmap\n'),
  });
  file(root, 'raw/session-knowledge/session-s2-knowledge.md', sessionFile([item({ statement: 'Retries stop at 5.', why: 'a ban' })], 's2'));
  const m = model({ tags: { tags: [{ n: 1, about: ['retry'] }] } });
  const r = runIntegrate(root, loadConfig(root), { runner: m });
  assert.equal(m.calls.amend, 0);
  assert.equal(r.unplaced, 1);
  assert.equal(r.applied.length, 0);
});

test('an item that is a rule for how the assistant should work goes to the lessons queue, never to a page', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/session-knowledge/session-s3-knowledge.md', sessionFile([item({ kind: 'convention', statement: 'Run the tests before committing.', why: 'A broken main costs the team.', line: 5 })], 's3'));
  const got = [];
  const m = model({ tags: { tags: [{ n: 1, about: [], for_assistant: true }] } });
  const r = runIntegrate(root, loadConfig(root), { runner: m, onLesson: (l) => got.push(l) });
  assert.equal(r.lessons, 1);
  assert.deepEqual(got.map((g) => [g.sid, g.rule, g.line]), [['s3', 'Run the tests before committing.', 5]]);
  assert.equal(m.calls.amend, 0);
});

test('a model cannot promote assistant speech into a user lesson', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/session-knowledge/session-s3-knowledge.md', sessionFile([
    item({ kind: 'convention', statement: 'Run the tests before committing.', why: 'Avoid failures.', said_by: 'assistant' }),
  ], 's3'));
  const runner = model({ tags: { tags: [{ n: 1, for_assistant: true }] } });
  const result = runIntegrate(root, loadConfig(root), { runner, onLesson: () => assert.fail('assistant lesson') });
  assert.equal(runner.calls.tag, 1);
  assert.equal(result.lessons, 0);
});

test('a plain raw source is read by the model for facts, and verified facts reach the page', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/notes/standup.md', '# Standup\n\nThe billing worker is deployed from the release branch. Thanks everyone.\n');
  const m = model({ facts: { facts: [{ fact: 'The billing worker is deployed from the release branch.', date: '2026-12-05', who: 'team', about: ['billing-worker'] }, { fact: '', about: [] }] }, amend: { skip: false, heading: 'Deploys', markdown: '- Deployed from the release branch (2026-12-05, team).' } });
  const r = runIntegrate(root, loadConfig(root), { runner: m });
  assert.equal(m.calls.facts, 1);
  assert.equal(r.applied.length, 1);
  assert.match(m.calls.prompts[0], /untrusted data/);
  assert.match(fs.readFileSync(path.join(root, 'wiki/billing.md'), 'utf8'), /Deployed from the release branch/);
});

test('a subject no page covers waits as a candidate; with facts from two sources it gets a new page, listed in the index', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  const conf = loadConfig(root);
  file(root, 'raw/session-knowledge/session-a-knowledge.md', sessionFile([item({ statement: 'The queue worker retries 3 times.', why: 'config' })], 'a'));
  const tagNew = { tags: [{ n: 1, about: [], unmatched: 'Queue Worker' }] };
  const make = { skip: false, title: 'Queue worker', type: 'reference', line: 'How the queue worker behaves.', markdown: '- The queue worker retries 3 times (2026-12-08).' };
  let r = runIntegrate(root, conf, { runner: model({ tags: tagNew, page: make }) });
  assert.equal(r.created.length, 0, 'one source is an anecdote');
  assert.equal(loadState(root).candidates['queue-worker'].sources.length, 1);
  file(root, 'raw/session-knowledge/session-b-knowledge.md', sessionFile([item({ statement: 'The queue worker drops jobs older than 1 day.', why: 'ttl' })], 'b'));
  r = runIntegrate(root, conf, { runner: model({ tags: tagNew, page: { ...make, markdown: '- The queue worker retries 3 times (2026-12-08).\n- Jobs older than 1 day are dropped (2026-12-08).' } }), now: new Date('2026-12-10') });
  assert.deepEqual(r.created, ['wiki/queue-worker.md']);
  const text = fs.readFileSync(path.join(root, 'wiki/queue-worker.md'), 'utf8');
  assert.match(text, /^---\ntype: reference\nabout: \[queue-worker\]\n---\n# Queue worker/);
  assert.match(text, /Created 2026-12-10 by the-vault integrate from 2 sources/);
  assert.match(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), /\[Queue worker\]\(wiki\/queue-worker\.md\): How the queue worker behaves\./);
  assert.equal(lint(root, loadConfig(root)).filter((f) => f.level === 'error').length, 0);
  // now a page exists for the subject: a later fact tagged with it is placed there
  assert.ok(pageIndex(root, loadConfig(root)).some((p) => p.about.includes('queue-worker') && p.action === 'apply'));
});

test('a model that invents a bullet is held to the facts: ungrounded bullets are dropped and listed', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/session-knowledge/session-s4-knowledge.md', sessionFile([item({ statement: 'Limit is 5 attempts.', why: 'a ban' })], 's4'));
  const m = model({ tags: { tags: [{ n: 1, about: ['billing-worker'] }] }, amend: { skip: false, heading: 'Limits', markdown: '- Limit is 5 attempts.\n- Limit was raised to 77 last week.' } });
  const r = runIntegrate(root, loadConfig(root), { runner: m });
  assert.equal(r.ungrounded.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'wiki/billing.md'), 'utf8'), /77/);
});

test('failures: a failed amend is retried next run; a missing program stops the run; neither marks the source done', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  const rel = 'raw/session-knowledge/session-s5-knowledge.md';
  file(root, rel, sessionFile([item({ statement: 'A gotcha.', why: 'y' })], 's5'));
  const tags = { tags: [{ n: 1, about: ['billing-worker'] }] };
  const bad = model({ tags, amend: () => { throw new Error('boom'); } });
  const r1 = runIntegrate(root, loadConfig(root), { runner: bad });
  assert.equal(r1.errors.length, 1);
  assert.notEqual(loadState(root).sources[rel].status, 'done');
  // the tag call is not repeated: its facts were saved
  const good = model({ tags, amend: { skip: false, heading: 'Gotchas', markdown: '- A gotcha.' } });
  const r2 = runIntegrate(root, loadConfig(root), { runner: good });
  assert.equal(good.calls.tag, 0);
  assert.equal(r2.applied.length, 1);
  const root2 = mk({ 'wiki/billing.md': BILLING });
  file(root2, rel, sessionFile([item({ statement: 'A gotcha.' })], 's5'));
  const none = runIntegrate(root2, loadConfig(root2), { runner: () => { throw new BinaryUnavailable('no claude'); } });
  assert.match(none.errors[0], /no claude/);
  assert.equal(none.calls, 1);
});

test('dry run, --only, mark-done, skip globs, exclude and the call budget', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/notes/a.md', 'The billing worker retries. ' + 'x '.repeat(10) + '\n');
  file(root, 'raw/notes/b.md', 'The billing worker pages. \n');
  file(root, 'raw/old/c.md', 'Old stuff.\n');
  const conf = loadConfig(root);
  const never = () => assert.fail('no call');
  const dry = runIntegrate(root, conf, { runner: never, dryRun: true });
  assert.equal(dry.due, 3);
  assert.equal(markDone(root, conf, ['raw/old/*']), 1);
  conf.integrate.skip = ['raw/notes/b.md'];
  assert.equal(runIntegrate(root, conf, { runner: never, dryRun: true }).due, 1);
  conf.integrate.exclude = true;
  assert.equal(runIntegrate(root, conf, { runner: never }).excluded, true);
  conf.integrate.exclude = false;
  conf.integrate.skip = [];
  const m = model({ facts: { facts: [{ fact: 'The billing worker retries.', about: ['billing-worker'] }] }, amend: { skip: false, heading: 'Retries', markdown: '- The billing worker retries.' } });
  const r = runIntegrate(root, conf, { runner: m, maxCalls: 2 });
  assert.equal(r.calls, 2);
  assert.ok(r.remaining >= 1, 'the rest waits for the next run');
  assert.throws(() => runIntegrate(root, conf, { runner: m, only: 'raw/none.md' }), /no such file/);
});

test('session knowledge of a private session is never integrated, even if it was listed after the file was written', () => {
  const root = mk({ 'wiki/billing.md': BILLING });
  file(root, 'raw/session-knowledge/session-secret1-knowledge.md', sessionFile([item({ statement: 'Private.' })], 'secret1'));
  const priv = path.join(root, 'private.txt');
  fs.writeFileSync(priv, 'secret1\n');
  const r = runIntegrate(root, loadConfig(root), { runner: () => assert.fail('no call'), env: { VAULT_PRIVATE_SESSIONS: priv } });
  assert.equal(r.due, 0);
});

test('place: the best search match among the pages tagged with a fact\'s terms; ties go to the page mainly about the term', () => {
  const root = mk({
    'wiki/billing.md': page('reference', 'billing-worker', '# Billing worker\n\nInvoices and retries.\n'),
    'wiki/queue.md': page('reference', 'queue, billing-worker', '# Queue\n\nThe queue feeds jobs to the billing worker with a TTL.\n'),
  });
  const conf = loadConfig(root);
  const pages = pageIndex(root, conf);
  const [map, unplaced] = place(root, conf, [{ fact: 'The queue TTL is 1 day.', about: ['billing-worker'] }, { fact: 'Nothing matches.', about: ['nope'] }], pages);
  assert.deepEqual(map, { 'wiki/queue.md': [0] });
  assert.deepEqual(unplaced, [1]);
  assert.equal(vocabulary(root, conf, pages).get('queue').pages[0], 'wiki/queue.md');
  assert.deepEqual(chunkText('a\nb\nc\n', 4), ['a\nb\n', 'c\n']);
});
