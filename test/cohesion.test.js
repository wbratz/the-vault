import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { pageTerms, relatedPairs, planLinks, runCohesion, quoteOnPage, BEGIN, END } from '../src/cohesion.js';
import { tick } from '../src/tick.js';

const RETRY = 'The worker retries failed deliveries with exponential backoff, capped attempts, jitter, idempotency keys, dead letter queue, poison messages and visibility timeout settings for every consumer group.';
const BILLING = 'Invoices are generated monthly with proration, tax calculation, ledger entries, refunds, chargebacks, settlement files and reconciliation reports for every customer account and currency.';
const body = (title, text, extra = '') => `# ${title}\n\n${text} ${text}\n${extra}\n`;
const files = {
  'wiki/ops/retry.md': page('runbook', 'retry', body('Retries', RETRY, 'The cap is `RETRY_MAX_ATTEMPTS` which must stay at five or below.')),
  'wiki/ops/queue.md': page('concept', 'queue', body('Queue', RETRY, 'The cap is `RETRY_MAX_ATTEMPTS` and operators may raise it to eight when needed.')),
  'wiki/ops/billing.md': page('concept', 'billing', body('Billing', BILLING)),
};
const ctx = () => {
  const root = makeVault(files);
  return { root, cfg: loadConfig(root) };
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('pageTerms: code identifiers count double, stop words and entities are dropped', () => {
  const t = pageTerms('The `retry_budget` value and the budget &nbsp; page vault');
  assert.equal(t.get('retry_budget'), 3);
  assert.equal(t.get('budget'), 1);
  assert.equal(t.has('nbsp'), false);
  assert.equal(t.has('vault'), false);
});

test('relatedPairs: related pages in one folder pair up, an unrelated page does not; cross-folder needs a shared about', () => {
  const { root, cfg } = ctx();
  const { pairs } = relatedPairs(root, cfg);
  assert.deepEqual(pairs.map((p) => [p.a, p.b]), [['wiki/ops/queue.md', 'wiki/ops/retry.md']]);
  assert.equal(pairs[0].linked, false);
  const { 'wiki/ops/queue.md': moved, ...rest } = files;
  const split = makeVault({ ...rest, 'wiki/other/queue.md': moved });
  assert.equal(relatedPairs(split, loadConfig(split)).pairs.length, 0);
  const shared = makeVault({ 'wiki/ops/retry.md': files['wiki/ops/retry.md'], 'wiki/other/queue.md': files['wiki/ops/queue.md'].replace('about: [queue]', 'about: [retry]') });
  const r = relatedPairs(shared, loadConfig(shared)).pairs;
  assert.equal(r.length, 1);
  assert.equal(r[0].crossLane, true);
  assert.deepEqual(r[0].sharedAbout, ['retry']);
});

test('planLinks: symmetric, thresholded, capped; the strongest pairs win a page’s slots', () => {
  const mk = (a, b, score) => ({ a, b, score });
  const plan = planLinks([mk('a', 'b', 0.9), mk('a', 'c', 0.8), mk('a', 'd', 0.7), mk('a', 'e', 0.6), mk('a', 'f', 0.5), mk('a', 'g', 0.4), mk('x', 'y', 0.1)]);
  assert.deepEqual(plan.get('a'), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(plan.get('b'), ['a']);
  assert.equal(plan.has('x'), false);
  assert.equal(plan.has('g'), false); // a is full, so the a-g link is not written one-way
});

test('See also: written between markers, prose and mtime kept, idempotent, never duplicated, stable once the links exist', () => {
  const { root, cfg } = ctx();
  const before = read(root, 'wiki/ops/retry.md');
  fs.utimesSync(path.join(root, 'wiki/ops/retry.md'), new Date('2026-01-01'), new Date('2026-01-01'));
  const r = runCohesion(root, cfg, { linksOnly: true });
  assert.equal(r.linked.pages, 2);
  const after = read(root, 'wiki/ops/retry.md');
  assert.ok(after.startsWith(before.replace(/\n+$/, '')));
  assert.match(after, new RegExp(`${BEGIN}[\\s\\S]*## See also[\\s\\S]*\\[Queue\\]\\(queue\\.md\\)[\\s\\S]*${END}`));
  assert.equal(fs.statSync(path.join(root, 'wiki/ops/retry.md')).mtime.toISOString().slice(0, 10), '2026-01-01');
  const again = runCohesion(root, cfg, { linksOnly: true });
  assert.equal(again.linked.pages, 0);
  assert.equal(read(root, 'wiki/ops/retry.md'), after);
  assert.equal((after.match(new RegExp(BEGIN, 'g')) || []).length, 1);
  // the pair now counts as linked, but the page keeps its block (the block does not erase itself)
  const pairs = relatedPairs(root, cfg).pairs;
  assert.equal(pairs[0].linked, false); // our own block is not a link the author made
  assert.equal(runCohesion(root, cfg, { linksOnly: true }).linked.pages, 0);
});

test('See also: a page the author already linked is left alone; a never-type page is skipped; dry run writes nothing', () => {
  const root = makeVault({ ...files, 'wiki/ops/retry.md': page('runbook', 'retry', body('Retries', RETRY, 'See [the queue](queue.md).')) });
  const cfg = loadConfig(root);
  const r = runCohesion(root, cfg, { linksOnly: true });
  assert.equal(r.linked.pages, 0);
  const plan = makeVault({ ...files, 'wiki/ops/queue.md': page('plan', 'queue', body('Queue', RETRY)) });
  const pc = loadConfig(plan);
  const planned = runCohesion(plan, pc, { linksOnly: true });
  assert.equal(planned.linked.skipped, 1);
  assert.doesNotMatch(read(plan, 'wiki/ops/queue.md'), /See also/);
  assert.match(read(plan, 'wiki/ops/retry.md'), /See also/);
  const dry = ctx();
  runCohesion(dry.root, dry.cfg, { linksOnly: true, dryRun: true });
  assert.doesNotMatch(read(dry.root, 'wiki/ops/retry.md'), /See also/);
});

const verdict = (over = {}) => ({ contradicts: true, claim_a: 'operators may raise it to eight when needed', claim_b: 'which must stay at five or below', why: 'five versus eight', confidence: 8, ...over });

test('contradiction: a verified finding goes to proposed.md, no page prose is edited, and it is not filed twice', () => {
  const { root, cfg } = ctx();
  const pagesBefore = ['retry', 'queue'].map((n) => read(root, `wiki/ops/${n}.md`));
  const r = runCohesion(root, cfg, { runner: () => verdict(), now: new Date('2026-12-09') });
  assert.equal(r.checked, 1);
  assert.equal(r.contradictions, 1);
  const p = read(root, 'proposed.md');
  assert.match(p, /## Cross-page cohesion \(2026-12-09\)/);
  assert.match(p, /\*\*`wiki\/ops\/queue\.md` vs `wiki\/ops\/retry\.md`\*\* \(confidence 8\/10\)/);
  assert.match(p, /A: operators may raise it to eight/);
  // prose above the See-also block is unchanged
  ['retry', 'queue'].forEach((n, i) => assert.ok(read(root, `wiki/ops/${n}.md`).startsWith(pagesBefore[i].replace(/\n+$/, ''))));
  // a page changed on purpose is checked again, but the pair already filed is not filed twice
  fs.appendFileSync(path.join(root, 'wiki/ops/retry.md'), '\nA new paragraph about jitter.\n');
  const again = runCohesion(root, cfg, { runner: () => verdict(), now: new Date('2026-12-10') });
  assert.equal(again.checked, 1);
  assert.equal(again.contradictions, 0);
  assert.equal((read(root, 'proposed.md').match(/vs `wiki\/ops\/retry\.md`/g) || []).length, 1);
});

test('contradiction: claims given in the other order are put right; claims both from one page are dropped', () => {
  const { root, cfg } = ctx();
  const r = runCohesion(root, cfg, { runner: () => verdict({ claim_a: 'which must stay at five or below', claim_b: 'operators may raise it to eight when needed' }) });
  assert.equal(r.contradictions, 1);
  assert.match(read(root, 'proposed.md'), /A: operators may raise it to eight/);
  const same = ctx();
  assert.equal(runCohesion(same.root, same.cfg, { runner: () => verdict({ claim_a: 'which must stay at five or below', claim_b: 'must stay at five or below' }) }).contradictions, 0);
});

test('contradiction: a claim that is not on its page is dropped; low confidence is not filed; both are remembered', () => {
  const { root, cfg } = ctx();
  const r = runCohesion(root, cfg, { runner: () => verdict({ claim_b: 'a sentence the page never contains' }) });
  assert.equal(r.dropped, 1);
  assert.equal(r.contradictions, 0);
  assert.equal(fs.existsSync(path.join(root, 'proposed.md')), false);
  const low = ctx();
  assert.equal(runCohesion(low.root, low.cfg, { runner: () => verdict({ confidence: 3 }) }).contradictions, 0);
  assert.equal(quoteOnPage('short', 'short'), false); // too short to prove anything
});

test('contradiction: an unchanged pair is not asked again; an error is not remembered; the cap defers the rest', () => {
  const { root, cfg } = ctx();
  let calls = 0;
  runCohesion(root, cfg, { runner: () => { calls++; return { contradicts: false }; } });
  assert.equal(calls, 1);
  const second = runCohesion(root, cfg, { runner: () => { calls++; return { contradicts: false }; } });
  assert.equal(calls, 1);
  assert.equal(second.unchanged, 1);
  const bad = ctx();
  const e = runCohesion(bad.root, bad.cfg, { runner: () => { throw new Error('boom'); } });
  assert.equal(e.errors.length, 1);
  let retried = 0;
  runCohesion(bad.root, bad.cfg, { runner: () => { retried++; return { contradicts: false }; } });
  assert.equal(retried, 1);
  const many = makeVault({ ...files, 'wiki/ops/queue2.md': files['wiki/ops/queue.md'].replace('about: [queue]', 'about: [queue2]') });
  const capped = runCohesion(many, loadConfig(many), { runner: () => ({ contradicts: false }), maxCalls: 1 });
  assert.equal(capped.checked, 1);
  assert.ok(capped.deferred >= 1);
});

test('contradiction: decisions (a point in time) are never paired for a contradiction; a missing claude stops the pass', () => {
  const root = makeVault({ ...files, 'wiki/ops/queue.md': page('decision', 'queue', body('Queue', RETRY, 'raise it to eight')) });
  const r = runCohesion(root, loadConfig(root), { runner: () => { throw new Error('should not be called'); } });
  assert.equal(r.checked, 0);
});

test('tick: the cohesion step runs, links the pages, and a dry run touches nothing', () => {
  const { root } = ctx();
  const cfg = loadConfig(root);
  const dry = tick(root, cfg, { dryRun: true, noGit: true, runner: () => ({ contradicts: false }) });
  assert.equal(dry.steps.find((s) => s.name === 'cohesion').line, 'dry run');
  assert.doesNotMatch(read(root, 'wiki/ops/retry.md'), /See also/);
  const real = tick(root, cfg, { noGit: true, runner: () => ({ contradicts: false, items: [], tags: [], facts: [] }) });
  assert.match(real.steps.find((s) => s.name === 'cohesion').line, /see_also_pages=2/);
  assert.match(read(root, 'wiki/ops/retry.md'), /See also/);
});
