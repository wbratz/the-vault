import fs from 'node:fs';
import { findRoot, loadConfig } from './config.js';
import { renderRouter } from './router.js';
import { evaluateTriggers } from './triggers.js';
import { vaultCommand } from './cmd.js';
import { recallContext } from './recall.js';
import { kickCatchUp, lastTick } from './schedule.js';
import { servedThisTurn, formatServed } from './served.js';
import { rulesForPrompt, rulesForCommand, resetShown } from './rules.js';
import { routeGate, routeObserve } from './routes.js';
import { warnOnWrite } from './tags.js';

/**
 * Handle one hook event. Fails open: any problem returns no output.
 * @param {string} event 'session-start' | 'pre-tool-use' | 'post-tool-use' | 'post-tool-use-failure' | 'user-prompt-submit' | 'stop'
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
      const cmd = env.VAULT_CMD || vaultCommand();
      let extra = '';
      // Self-heal: if the scheduled run is overdue (a laptop that was asleep), start it now, detached, at most
      // once per catch_up_hours. A session never waits for it. VAULT_AUTO=off stops the spawn, not the warning.
      if (env.VAULT_AUTO !== 'off') kickCatchUp(root, cmd, { env, config });
      const t = lastTick(root);
      if (t && t.ok === false) extra = `\n\n⚠ the-vault: the last automatic run had failures (${t.summary}). See log.md, or run \`${cmd} doctor\`.`;
      if (input.source === 'compact') resetShown(input, env); // a compacted session lost the rules it was shown
      return out('SessionStart', renderRouter(root, config, cmd, env, input.cwd || process.cwd()) + extra);
    }
    if (event === 'pre-tool-use') {
      const gate = routeGate(input, root, config, env);
      if (gate) return deny(gate.deny, 'This tool is marked down, so the call was stopped.');
      const r = evaluateTriggers(input, root, config, env);
      if (r && r.deny) return deny(r.deny);
      const parts = [r && r.context, rulesForCommand(input, root, config, env), warnOnWrite(input, root, config, env)].filter(Boolean);
      return parts.length ? out('PreToolUse', parts.join('\n\n---\n\n')) : none;
    }
    if (event === 'post-tool-use' || event === 'post-tool-use-failure') {
      const r = routeObserve(event, input, root, config, env);
      return r ? out(event === 'post-tool-use' ? 'PostToolUse' : 'PostToolUseFailure', r.context) : none;
    }
    if (event === 'user-prompt-submit') {
      const parts = [rulesForPrompt(input, root, config, env), recallContext(input, env)].filter(Boolean);
      return parts.length ? out('UserPromptSubmit', parts.join('\n\n')) : none;
    }
    if (event === 'stop') {
      // Shows the person what the turn that just ended was given. Never reaches the model. Skips headless runs.
      if (env.VAULT_SERVED === 'off' || String(env.CLAUDE_CODE_ENTRYPOINT || '').startsWith('sdk')) return none;
      if (!input.transcript_path || !fs.existsSync(input.transcript_path)) return none;
      const s = servedThisTurn(input.transcript_path, root, input.session_id || 'no-session', env);
      return s ? { stdout: JSON.stringify({ systemMessage: formatServed(s) }) + '\n', stderr: '' } : none;
    }
    return { stdout: '', stderr: `the-vault: unknown hook event "${event}"\n` };
  } catch (e) {
    return { stdout: '', stderr: `the-vault: hook failed open: ${e.message}\n` };
  }
}

function out(hookEventName, additionalContext) {
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }) + '\n', stderr: '' };
}

function deny(text, lead = 'the-vault stopped this edit once so you read the rule first. Apply it, then repeat the edit.') {
  const reason = `${lead}\n\n${text}`;
  return {
    stdout:
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
      }) + '\n',
    stderr: '',
  };
}
