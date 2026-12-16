import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extract, ModelError } from '../src/llm.js';
import { makeVault } from './helpers.js';

test('model failures preserve actionable causes without copying transcripts or credentials into logs', () => {
  const cmd = path.join(makeVault(), 'model.js');
  const secret = 'ghp_' + 'X'.repeat(32);
  const extra = ' confidential prompt ' + secret;
  const env = { ...process.env, VAULT_LLM_CMD: cmd };
  for (const [status, stdout, stderr, expected] of [
    [1, '', 'unknown option --bad-flag' + extra, /unsupported option --bad-flag/],
    [1, 'Not logged in' + extra, '', /authentication failed/],
    [0, JSON.stringify({ is_error: true, result: 'Quota exhausted' + extra }), '', /quota/],
    [0, JSON.stringify({ is_error: true, error: { message: '429' + extra } }), '', /rate limited/],
    [0, '{' + extra, '', /invalid structured output/],
  ]) {
    fs.writeFileSync(cmd, '#!/usr/bin/env node\nprocess.stdout.write(' + JSON.stringify(stdout) +
      '); process.stderr.write(' + JSON.stringify(stderr) + '); process.exitCode = ' + status + ';', { mode: 0o755 });
    assert.throws(() => extract('synthetic', { schema: {}, env }), (error) => {
      assert.ok(error instanceof ModelError);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /confidential|ghp_/);
      return true;
    });
  }
});
