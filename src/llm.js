import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hasSecret } from './privacy.js';

/** Safe to report in a cadence log. */
export class ModelError extends Error {}
/** A missing executable affects the whole run, so stop retrying individual chunks. */
export class BinaryUnavailable extends ModelError {}

// Backend output can echo a transcript, credentials or a full JSON result into a committed log.
// Report actionable categories and flag names, never arbitrary excerpts.
function reason(output) {
  const text = String(output || '').slice(0, 16384);
  const flag = /(?:unknown|unrecognized|unexpected|invalid) (?:option|argument|flag)[:\s'"]+(--?[a-z][\w-]{0,60})/i.exec(text)?.[1];
  if (flag) return 'unsupported option' + (hasSecret(flag) ? '' : ' ' + flag);
  if (/quota|billing|insufficient credits?|credit balance|usage limit/i.test(text)) return 'model quota or billing limit reached';
  if (/rate.limit|too many requests|\b429\b/i.test(text)) return 'rate limited, retry later';
  if (/not logged in|log ?in|sign in|unauthori[sz]ed|authentication|credentials?|api[ _-]?key|\b401\b/i.test(text)) return 'authentication failed, check the model login or credentials';
  if (/permission denied|forbidden|\b403\b/i.test(text)) return 'permission denied, check model access';
  if (/context.{0,20}(?:limit|length)|too many tokens|prompt is too long/i.test(text)) return 'input exceeds the model context limit';
  if (/timed? ?out|ETIMEDOUT/i.test(text)) return 'model request timed out';
  if (/ENOTFOUND|ECONN|network|fetch failed/i.test(text)) return 'network connection failed';
  if (/overloaded|unavailable|\b50[0234]\b/i.test(text)) return 'model service unavailable';
  if (/unknown model|model not found|invalid model/i.test(text)) return 'unknown model, check the configured model name';
  return 'unrecognized backend error, check the model command locally';
}

function envelope(stdout) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    const m = stdout.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('the model printed no JSON');
    j = JSON.parse(m[0]);
  }
  if (j && j.is_error) throw new ModelError('model error: ' + reason(JSON.stringify([j.result, j.error, j.errors, j.subtype])));
  if (j && j.structured_output && typeof j.structured_output === 'object') return j.structured_output;
  if (j && typeof j.result === 'string') {
    const m = j.result.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
  }
  if (j && typeof j === 'object' && !('type' in j && 'session_id' in j)) return j; // a stand-in printed the object itself
  throw new Error('the model returned no structured result');
}

/**
 * One model call that must return JSON. Runs `claude -p` with no tools, no hooks and no settings (the text it
 * reads is untrusted, so the call can do nothing but answer). `VAULT_LLM_CMD` replaces it with any executable
 * that reads the prompt on stdin and prints JSON. Two tiers: the work model reads and extracts; the decide model
 * (`decides: true`) makes calls that change what is kept, shown or placed.
 * @param {string} prompt
 * @param {{schema: object, decides?: boolean, runner?: (prompt: string, o: {schema: object, decides: boolean}) => object, env?: NodeJS.ProcessEnv}} opts
 * @returns {any}
 */
export function extract(prompt, opts) {
  const decides = !!opts.decides;
  if (opts.runner) return opts.runner(prompt, { schema: opts.schema, decides });
  const env = opts.env || process.env;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'the-vault-llm-'));
  const child = { ...env, VAULT_OFF: '1', CLAUDE_NO_VAULT: '1', VAULT_MODEL_WORKER: '1', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'the-vault-extraction', CODEX_HOME: path.join(cwd, 'codex'), VAULT_CODEX_SESSIONS_DIR: path.join(cwd, 'codex', 'sessions') };
  const cmd = env.VAULT_LLM_CMD || env.VAULT_LEARN_CMD;
  try {
    let r;
    if (cmd) {
      const nodeScript = process.platform === 'win32' && /\.[cm]?js$/i.test(cmd);
      r = spawnSync(nodeScript ? process.execPath : cmd, nodeScript ? [path.resolve(cmd)] : [], { input: prompt, encoding: 'utf8', cwd, env: child, maxBuffer: 64 * 1024 * 1024, timeout: 900000 });
    } else {
      const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(opts.schema), '--tools', '', '--no-session-persistence', '--disable-slash-commands', '--setting-sources', ''];
      const model = decides ? env.VAULT_DECIDE_MODEL || env.VAULT_LEARN_MODEL : env.VAULT_WORK_MODEL || env.VAULT_LEARN_MODEL;
      if (model) args.push('--model', model);
      r = spawnSync('claude', args, { input: prompt, encoding: 'utf8', cwd, env: child, maxBuffer: 64 * 1024 * 1024, timeout: 900000 });
    }
    if (r.error && r.error.code === 'ENOENT') throw new BinaryUnavailable(cmd ? 'the configured model command is unavailable' : 'the `claude` program is not on PATH');
    if (r.error) throw new ModelError(`could not run the model (${r.error.code || 'unknown error'})`);
    if (r.status !== 0) {
      throw new ModelError(`model exited ${r.status ?? r.signal}: ${reason(r.stderr + '\n' + r.stdout)}`);
    }
    try { return envelope(r.stdout); } catch (error) {
      if (error instanceof ModelError) throw error;
      throw new ModelError('the model returned invalid structured output');
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** A schema for `{ key: [ {field: type, ...} ] }`, to keep the callers short. */
export function listSchema(key, fields, required) {
  const props = {};
  for (const [k, t] of Object.entries(fields)) props[k] = typeof t === 'string' ? { type: t } : t;
  return {
    type: 'object',
    properties: { [key]: { type: 'array', items: { type: 'object', properties: props, required: required || Object.keys(fields) } } },
    required: [key],
  };
}
