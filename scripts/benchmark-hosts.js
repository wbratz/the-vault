// Synthetic, local benchmark. No real sessions, network access or model calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { dueSessions } from '../src/learn.js';
import { runHook } from '../src/hook.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-bench-'));
const sessions = path.join(root, 'sessions');
const project = path.join(root, 'projects', 'fixture');
const env = { ...process.env, VAULT_ROOT: root, VAULT_AUTO: 'off', VAULT_STATE_DIR: path.join(root, 'state'),
  VAULT_PROJECTS_DIR: path.dirname(project), VAULT_PRIVATE_SESSIONS: path.join(root, 'private.txt'),
  VAULT_CODEX_SESSIONS_DIR: sessions };
function measure(name, n, fn) {
  const times = [];
  for (let i = 0; i < n; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const p = (fraction) => times[Math.ceil(n * fraction) - 1].toFixed(2);
  console.log(name, n, 'samples, p50', p(.5), 'ms, p95', p(.95), 'ms');
}

try {
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(root, 'vault.yaml'), 'session_knowledge:\n  settle_hours: 0\n');
  const config = loadConfig(root);
  const state = { sessions: {} };
  const content = JSON.stringify({ entrypoint: 'cli', cwd: root, type: 'user', message: { content: 'hello' } }).padEnd(512 * 1024 - 1) + '\n';
  const digest = createHash('sha256').update(content).digest('hex');
  for (let i = 0; i < 128; i++) {
    const id = 'fixture-' + i;
    const file = path.join(project, id + '.jsonl');
    fs.writeFileSync(file, content);
    const { dev, ino, size, mtimeMs } = fs.statSync(file);
    state.sessions[id] = { file: fs.realpathSync(file), status: 'done', size, mtime: mtimeMs, digest, identity: dev + ':' + ino };
  }
  measure('learn discovery (128 unchanged Claude sessions, 64 MiB)', 10, () => {
    const skipped = {};
    assert.deepEqual(dueSessions(root, config, state, { env, skipped }), []);
    assert.deepEqual(skipped, {});
  });
  fs.mkdirSync(sessions);
  fs.mkdirSync(path.join(root, 'wiki'));
  fs.writeFileSync(path.join(root, 'wiki/rule.md'), '<!-- vault:trigger path="other.json$" -->\n# Rule\n');
  fs.appendFileSync(path.join(root, 'vault.yaml'), 'codex:\n  capture: true\n  repos:\n    - ' + JSON.stringify(root.replaceAll(path.sep, '/')) + '\n');
  fs.mkdirSync(path.join(root, '.the-vault'), { recursive: true });
  fs.writeFileSync(path.join(root, '.the-vault', 'codex-activated'), '2026-01-01T00:00:00Z');
  const file = path.join(sessions, 'rollout-bench.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd: root, id: 'bench', source: 'cli',
    originator: 'codex-tui', timestamp: '2026-01-02T00:00:00Z' } }) + '\n');
  const input = JSON.stringify({ cwd: root, session_id: 'bench', turn_id: 'turn', transcript_path: file,
    tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: example.json\n+{}\n*** End Patch' } });
  assert.match(runHook('pre-tool-use', input.replace('example.json', 'other.json'), env, 'codex').stdout, /From wiki/);
  measure('Codex pre-tool-use in process', 100, () => {
    assert.equal(runHook('pre-tool-use', input, env, 'codex').stderr, '');
  });
  const bin = fileURLToPath(new URL('../bin/the-vault.js', import.meta.url));
  measure('Codex pre-tool-use including process startup', 40, () => {
    const result = spawnSync(process.execPath, [bin, 'hook', 'pre-tool-use', '--host', 'codex'], { input, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {});
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
