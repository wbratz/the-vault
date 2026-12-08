import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeVault, page } from './helpers.js';
import { loadTriggers, triggerContext } from '../src/triggers.js';
import { loadConfig } from '../src/config.js';

const env = () => ({ VAULT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vstate-')) });
const PAGE = page(
  'runbook',
  'deploy',
  `# Deploy

<!-- vault:trigger tools="Write|Edit" path="deploy/.*\\.ya?ml$" section="## Env vars" -->
## Env vars

Keep RETRY at 5 or below.

### Detail

nested heading stays in the section

## Rollout

NOT-IN-SECTION
`
);

function input(root, file, tool = 'Edit', sid = 's1') {
  return { session_id: sid, cwd: root, tool_name: tool, tool_input: { file_path: path.join(root, file) } };
}

test('injects the section for a matching edit, including sub-headings, not the next section', () => {
  const root = makeVault({ 'wiki/deploy.md': PAGE });
  const text = triggerContext(input(root, 'deploy/worker.yaml'), root, loadConfig(root), env());
  assert.match(text, /From wiki\/deploy\.md/);
  assert.match(text, /Keep RETRY at 5/);
  assert.match(text, /nested heading stays/);
  assert.doesNotMatch(text, /NOT-IN-SECTION/);
  assert.doesNotMatch(text, /vault:trigger/);
});

test('fires once per session, again in another session', () => {
  const root = makeVault({ 'wiki/deploy.md': PAGE });
  const e = env();
  const cfg = loadConfig(root);
  assert.ok(triggerContext(input(root, 'deploy/a.yaml'), root, cfg, e));
  assert.equal(triggerContext(input(root, 'deploy/b.yaml'), root, cfg, e), null);
  assert.ok(triggerContext(input(root, 'deploy/a.yaml', 'Edit', 's2'), root, cfg, e));
});

test('does not fire for a non-matching path or tool', () => {
  const root = makeVault({ 'wiki/deploy.md': PAGE });
  const cfg = loadConfig(root);
  assert.equal(triggerContext(input(root, 'src/app.js'), root, cfg, env()), null);
  assert.equal(triggerContext(input(root, 'deploy/a.yaml', 'Read'), root, cfg, env()), null);
});

test('caps sections per event', () => {
  const pages = {};
  for (let i = 0; i < 5; i++) {
    pages[`wiki/p${i}.md`] = page('runbook', `p${i}`, `# P${i}\n<!-- vault:trigger path="x\\.js$" section="## S${i}" -->\n## S${i}\nbody${i}\n`);
  }
  const root = makeVault(pages);
  const text = triggerContext(input(root, 'x.js'), root, loadConfig(root), env());
  assert.equal(text.split('From wiki/').length - 1, 3);
});

test('reports bad regex and missing section as problems', () => {
  const root = makeVault({
    'wiki/a.md': page('runbook', 'a', '<!-- vault:trigger path="(" -->\n## S\nx\n'),
    'wiki/b.md': page('runbook', 'b', '<!-- vault:trigger path="x" section="## Missing" -->\n## S\nx\n'),
  });
  const { triggers, problems } = loadTriggers(root, loadConfig(root));
  assert.equal(triggers.length, 0);
  assert.equal(problems.length, 2);
});
