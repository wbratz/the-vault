import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml } from '../src/yaml.js';
import { parseFrontmatter } from '../src/frontmatter.js';

test('parses maps, lists, scalars and comments', () => {
  const y = parseYaml(`
# comment
types: [concept, decision]
router:
  rules: default
  open:
    - hot.md
    - index.md   # trailing comment
  max_bytes: 2048
flag: true
name: "a: b"
empty:
`);
  assert.deepEqual(y.types, ['concept', 'decision']);
  assert.equal(y.router.rules, 'default');
  assert.deepEqual(y.router.open, ['hot.md', 'index.md']);
  assert.equal(y.router.max_bytes, 2048);
  assert.equal(y.flag, true);
  assert.equal(y.name, 'a: b');
  assert.equal(y.empty, null);
});

test('dates stay strings', () => {
  assert.equal(parseYaml('verified: 2026-12-08').verified, '2026-12-08');
});

test('throws on unsupported input instead of guessing', () => {
  assert.throws(() => parseYaml('just a line without colon'));
});

test('frontmatter: has, missing, unclosed', () => {
  const ok = parseFrontmatter('---\ntype: decision\nabout: [a]\n---\n# Body\n');
  assert.equal(ok.has, true);
  assert.equal(ok.data.type, 'decision');
  assert.equal(ok.body, '# Body\n');
  assert.equal(parseFrontmatter('# no fm').has, false);
  assert.match(parseFrontmatter('---\ntype: x\n').error, /not closed/);
});
