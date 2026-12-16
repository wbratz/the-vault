import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { runHook } from '../src/hook.js';
import { addRule, loadRules, removeRule, rulesReport } from '../src/rules.js';
import { promoteRules, refuseMoment, readProposals } from '../src/promote.js';
import { routesCommand, loadRoutes } from '../src/routes.js';
import { stripQuoted, loadTriggers } from '../src/triggers.js';

const stateEnv = () => ({ VAULT_AUTO: 'off', VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) });
const hook = (ev, root, extra, env) => runHook(ev, JSON.stringify({ cwd: root, session_id: 's1', ...extra }), env);
const ctx = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');

test('stripQuoted drops heredoc bodies and quoted text with spaces', () => {
  assert.equal(stripQuoted('git commit -m "run git push later"').includes('push'), false);
  assert.equal(stripQuoted("cat <<'EOF'\ngh pr create\nEOF\nls").includes('gh pr'), false);
  assert.ok(stripQuoted('git push origin main').includes('git push'));
});

test('command trigger: fires on a matching Bash command once, not on text that only mentions it', () => {
  const root = makeVault({
    'wiki/ship.md': page('runbook', 'release', '# Ship\n\n<!-- vault:trigger command="git push|gh pr create" section="## Before pushing" -->\n## Before pushing\nRun the tests first.\n'),
  });
  const env = stateEnv();
  const bash = (command) => hook('pre-tool-use', root, { tool_name: 'Bash', tool_input: { command } }, env);
  assert.equal(bash('git commit -m "git push soon"').stdout, '');
  assert.match(ctx(bash('git push origin main')), /Run the tests first/);
  assert.equal(bash('git push origin main').stdout, '');
});

test('command trigger: a trigger with neither path nor command is a problem', () => {
  const root = makeVault({ 'wiki/a.md': page('runbook', 'x', '<!-- vault:trigger tools="Bash" section="## H" -->\n## H\nx\n') });
  assert.match(loadTriggers(root, loadConfig(root)).problems[0].message, /path.*command/);
});

test('rules: session rule shows with the first prompt only; prompt rule when it matches; each once', () => {
  const root = makeVault({});
  const config = loadConfig(root);
  addRule(root, config, { text: 'Answer first, fewest words.', when: { session: true } });
  addRule(root, config, { text: 'Open the PR as a draft.', when: { prompt: 'pull request|open the pr' } });
  const env = stateEnv();
  const p = (prompt) => ctx(hook('user-prompt-submit', root, { prompt }, env));
  assert.match(p('hello there'), /Answer first/);
  assert.equal(p('how is the weather going to be today'), '');
  const t = p('please open the PR for this');
  assert.match(t, /draft/);
  assert.doesNotMatch(t, /Answer first/);
  assert.equal(p('and open the PR again'), '');
});

test('rules: a prompt repeated word for word matches nothing (a /loop tick)', () => {
  const root = makeVault({});
  addRule(root, loadConfig(root), { text: 'Be brief.', when: { prompt: 'poll' } });
  const env = stateEnv();
  const loop = '[poll] check the deploy status and report anything unusual, please';
  assert.match(ctx(hook('user-prompt-submit', root, { prompt: loop }, env)), /Be brief/);
  assert.equal(ctx(hook('user-prompt-submit', root, { prompt: loop }, env)), '');
});

test('rules: pasted blocks are not matched; command rules ignore quoted text; compaction shows them again', () => {
  const root = makeVault({});
  const config = loadConfig(root);
  addRule(root, config, { text: 'Never force-push.', when: { command: 'git push' } });
  addRule(root, config, { text: 'Cite sources.', when: { prompt: 'deploy' } });
  const env = stateEnv();
  assert.equal(ctx(hook('user-prompt-submit', root, { prompt: 'look at this <pasted_content id="x">deploy deploy</pasted_content> thanks' }, env)), '');
  assert.equal(ctx(hook('pre-tool-use', root, { tool_name: 'Bash', tool_input: { command: 'git commit -m "no git push here"' } }, env)), '');
  assert.match(ctx(hook('pre-tool-use', root, { tool_name: 'Bash', tool_input: { command: 'git push' } }, env)), /Never force-push/);
  assert.equal(ctx(hook('pre-tool-use', root, { tool_name: 'Bash', tool_input: { command: 'git push' } }, env)), '');
  hook('session-start', root, { source: 'compact' }, env);
  assert.match(ctx(hook('pre-tool-use', root, { tool_name: 'Bash', tool_input: { command: 'git push' } }, env)), /Never force-push/);
});

test('rules: at most max_per_event, the rest wait; off switches; report counts showings', () => {
  const root = makeVault({ 'vault.yaml': 'types: [concept]\nrules:\n  max_per_event: 2\n' });
  const config = loadConfig(root);
  for (const n of ['one', 'two', 'three']) addRule(root, config, { text: `Rule ${n}.`, when: { prompt: 'go' } });
  const env = stateEnv();
  const first = ctx(hook('user-prompt-submit', root, { prompt: 'go ahead now please' }, env));
  assert.match(first, /Rule one/);
  assert.match(first, /Rule two/);
  assert.match(first, /1 more match/);
  assert.match(ctx(hook('user-prompt-submit', root, { prompt: 'go on with the next part' }, env)), /Rule three/);
  assert.equal(ctx(hook('user-prompt-submit', root, { prompt: 'go somewhere else entirely' }, { ...env, VAULT_RULES: 'off' })), '');
  const rep = rulesReport(root, config, env);
  assert.equal(rep.find((r) => r.id === 'rule-one').shown, 1);
  assert.equal(removeRule(root, config, 'rule-one'), true);
  assert.equal(loadRules(root, config).length, 2);
});

test('rules: bad regex and a second `when` are refused; a duplicate is not added twice', () => {
  const root = makeVault({});
  const config = loadConfig(root);
  assert.throws(() => addRule(root, config, { text: 'x', when: { prompt: '(' } }), /invalid regex/);
  assert.throws(() => addRule(root, config, { text: 'x', when: { session: true, prompt: 'a' } }), /exactly one/);
  const a = addRule(root, config, { text: 'Same.', when: { session: true } });
  assert.equal(addRule(root, config, { text: 'same.', when: { session: true } }).id, a.id);
});

const proposal = (title, evidence) => `## Lesson proposal (2026-12-08): ${title}\n${evidence.join('\n')}\n- Gap: knowledge: no page had the rule.\n- Covered by: none\n- Proposed change: (none given)\n`;

test('promote: two sessions or a manual lesson become a rule; one session does not; a contradiction is held', () => {
  const root = makeVault({ 'wiki/std.md': page('concept', 'style', '# Style\n\nTabs everywhere.\n') });
  const config = loadConfig(root);
  fs.writeFileSync(
    path.join(root, 'proposed.md'),
    '# Proposed\n\n' +
      proposal('Run the tests before pushing.', ['- Evidence: session aaaaaaaa, turn 3: "run them first".', '- Evidence: session bbbbbbbb, turn 9: "tests again".']) +
      '\n' + proposal('Use spaces, never tabs.', ['- Evidence: session cccccccc (logged in-session): "spaces".']) +
      '\n' + proposal('Only one session saw this.', ['- Evidence: session dddddddd, turn 1: "x".']) +
      '\n' + proposal('Ship it with a rainbow.', ['- Evidence: session eeeeeeee (logged in-session): "x".'])
  );
  const runner = (prompt) => {
    assert.match(prompt, /wiki\/std\.md: Style/);
    return {
      items: [
        { id: 1, contradicts: false, kind: 'command', pattern: 'git push|gh pr create' },
        { id: 2, contradicts: true, contradicts_with: 'wiki/std.md', kind: 'session', pattern: null },
        { id: 3, contradicts: false, kind: 'prompt', pattern: '.' }, // too broad
      ],
    };
  };
  const r = promoteRules(root, config, { runner, now: new Date('2026-12-09') });
  assert.equal(r.considered, 3); // the one-session proposal is not considered
  assert.deepEqual(r.promoted, ['run-the-tests-before-pushing']);
  assert.equal(r.held.length, 1);
  assert.equal(r.refused.length, 1);
  const rules = loadRules(root, config);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].when.command, 'git push|gh pr create');
  assert.match(rules[0].source, /2 sessions/);
  assert.match(fs.readFileSync(path.join(root, 'proposed.md'), 'utf8'), /Promoted to rule: `run-the-tests-before-pushing`/);
  assert.match(fs.readFileSync(path.join(root, 'rules', 'applied.md'), 'utf8'), /run-the-tests-before-pushing/);
  // Running again does nothing for the promoted one, and does not call the model for it.
  const again = promoteRules(root, config, { runner: () => ({ items: [] }) });
  assert.equal(again.promoted.length, 0);
  assert.equal(readProposals(root).filter((p) => p.promoted).length, 1);
});

test('promote: a moment that matches ordinary messages or commands is refused', () => {
  assert.match(refuseMoment('prompt', '.'), /ordinary/);
  assert.match(refuseMoment('prompt', 'the|a'), /ordinary/);
  assert.match(refuseMoment('command', 'git'), /ordinary/);
  assert.match(refuseMoment('prompt', '('), /invalid/);
  assert.equal(refuseMoment('command', 'git push --force'), null);
  assert.equal(refuseMoment('session', null), null);
  assert.match(refuseMoment('none', null), /no moment/);
});

test('promote: a failed model call changes nothing', () => {
  const root = makeVault({});
  fs.writeFileSync(path.join(root, 'proposed.md'), '# Proposed\n\n' + proposal('Do X.', ['- Evidence: session aaaaaaaa (logged in-session): "x".']));
  const r = promoteRules(root, loadConfig(root), { runner: () => { throw new Error('boom'); } });
  assert.equal(r.promoted.length, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(loadRules(root, loadConfig(root)).length, 0);
});

const routePage = page('reference', 'jira', '# Jira\n\n<!-- vault:route name="jira" tools="mcp__jira__.*" down-when="Authorization Required" section="## When the connector fails" use="the jira CLI" -->\n\n## When the connector fails\nUse `jira issue view KEY`.\n');

test('routes: a failing tool goes down for every session, is denied while down, named in the router, and clears on success', () => {
  const root = makeVault({ 'wiki/jira.md': routePage });
  const env = stateEnv();
  const call = { tool_name: 'mcp__jira__get_issue', tool_input: {} };
  assert.equal(hook('pre-tool-use', root, call, env).stdout, '');
  assert.equal(hook('post-tool-use-failure', root, { ...call, error: 'some other error' }, env).stdout, '');
  const fail = hook('post-tool-use-failure', root, { ...call, error: 'Enzo: Authorization Required' }, env);
  assert.match(ctx(fail), /jira issue view KEY/);
  const denied = JSON.parse(hook('pre-tool-use', root, { ...call, session_id: 'other-session' }, env).stdout).hookSpecificOutput;
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /jira issue view KEY/);
  assert.match(ctx(hook('session-start', root, {}, env)), /ROUTE DOWN: jira[^\n]*the jira CLI/);
  assert.match(routesCommand(root, loadConfig(root), ['status'], env), /DOWN jira/);
  hook('post-tool-use', root, { ...call, tool_response: 'ok' }, env);
  assert.equal(hook('pre-tool-use', root, call, env).stdout, '');
  assert.match(routesCommand(root, loadConfig(root), ['status'], env), /up\s+jira/);
});

test('routes: reset, manual down, and problems are reported', () => {
  const root = makeVault({ 'wiki/jira.md': routePage, 'wiki/bad.md': page('reference', 'x', '<!-- vault:route name="x" tools="(" down-when="e" use="u" -->\n# X\n') });
  const env = stateEnv();
  const cfg = loadConfig(root);
  assert.match(routesCommand(root, cfg, ['down', 'jira', 'by hand'], env), /marked down/);
  assert.match(routesCommand(root, cfg, ['status'], env), /DOWN jira/);
  routesCommand(root, cfg, ['reset', 'jira'], env);
  assert.match(routesCommand(root, cfg, ['status'], env), /up\s+jira/);
  assert.match(loadRoutes(root, cfg).problems[0].message, /invalid regex/);
});

test('routes: a non-mcp tool is never gated, and no route state means no cost', () => {
  const root = makeVault({ 'wiki/jira.md': routePage });
  const env = stateEnv();
  hook('post-tool-use-failure', root, { tool_name: 'mcp__jira__x', error: 'Authorization Required' }, env);
  assert.equal(hook('pre-tool-use', root, { tool_name: 'Read', tool_input: { file_path: 'x' } }, env).stdout, '');
});

test('lint: reports a bad route and a bad rule file; clean when fine', async () => {
  const { lint } = await import('../src/lint.js');
  const root = makeVault({ 'wiki/jira.md': routePage, 'index.md': '# i\n[j](wiki/jira.md)\n' });
  const cfg = loadConfig(root);
  assert.equal(lint(root, cfg).filter((f) => f.check === 'routes' || f.check === 'rules').length, 0);
  fs.mkdirSync(path.join(root, 'rules'));
  fs.writeFileSync(path.join(root, 'rules', 'rules.json'), JSON.stringify({ rules: [{ id: 'a', text: 't', when: { prompt: '(' } }, { id: 'a', text: 'u', when: { session: true } }] }));
  const msgs = lint(root, cfg).filter((f) => f.check === 'rules').map((f) => f.message);
  assert.equal(msgs.length, 2);
  fs.writeFileSync(path.join(root, 'rules', 'rules.json'), '{nope');
  assert.match(lint(root, cfg).find((f) => f.check === 'rules').message, /not valid JSON/);
});
