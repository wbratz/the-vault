import { findRoot, loadConfig } from './config.js';
import { renderRouter } from './router.js';
import { evaluateTriggers } from './triggers.js';
import { vaultCommand } from './cmd.js';
import { recallContext } from './recall.js';

/**
 * Handle one hook event. Fails open: any problem returns no output.
 * @param {string} event 'session-start' | 'pre-tool-use' | 'user-prompt-submit'
 * @param {string} stdinText the JSON the host sends on stdin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{stdout: string, stderr: string}}
 */
export function runHook(event, stdinText, env = process.env) {
  const none = { stdout: '', stderr: '' };
  if (env.VAULT_OFF === '1') return none;
  try {
    let input = {};
    try {
      input = stdinText.trim() ? JSON.parse(stdinText) : {};
    } catch {
      input = {};
    }
    const root = findRoot(input.cwd || process.cwd(), env);
    if (!root) return none;
    const config = loadConfig(root);
    if (event === 'session-start') {
      return out('SessionStart', renderRouter(root, config, env.VAULT_CMD || vaultCommand()));
    }
    if (event === 'pre-tool-use') {
      const r = evaluateTriggers(input, root, config, env);
      if (!r) return none;
      if (r.deny) return deny(r.deny);
      return out('PreToolUse', r.context);
    }
    if (event === 'user-prompt-submit') {
      const text = recallContext(input, env);
      return text ? out('UserPromptSubmit', text) : none;
    }
    return { stdout: '', stderr: `the-vault: unknown hook event "${event}"\n` };
  } catch (e) {
    return { stdout: '', stderr: `the-vault: hook failed open: ${e.message}\n` };
  }
}

function out(hookEventName, additionalContext) {
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }) + '\n', stderr: '' };
}

function deny(text) {
  const reason = `the-vault stopped this edit once so you read the rule first. Apply it, then repeat the edit.\n\n${text}`;
  return {
    stdout:
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
      }) + '\n',
    stderr: '',
  };
}
