import { findRoot, loadConfig, ConfigError } from './config.js';
import { renderRouter } from './router.js';
import { evaluateTriggers, stateFileFor } from './triggers.js';
import path from 'node:path';
import { hosts, hookAllowed, privateId, privateIds, realFile, repoAllowed, captureReady } from './hosts/index.js';
import { sessionsDir as codexSessions } from './hosts/codex.js';
import { projectsDir, kindOf } from './hosts/claude.js';
import { recordDelivery, turnDelivery, withDeliveryLock } from './delivery.js';
import { hasSecret } from './privacy.js';
import { vaultCommand } from './cmd.js';
import { matches, recallContext } from './recall.js';
import { kickCatchUp, lastTick } from './schedule.js';
import { servedThisTurn, formatServed } from './served.js';
import { rulesForPrompt, rulesForCommand, resetShown } from './rules.js';
import { routeGate, routeObserve } from './routes.js';
import { warnOnWrite } from './tags.js';
import { off as compactionOff, preCompact, postCompact, restore, takePending, logEvent } from './compaction.js';
import { outwardWarning } from './outward.js';
import { lookupContext, lookupOff, LOOKUP_VERSION } from './lookup.js';

/**
 * Handle one hook event. Fails open: any problem returns no output.
 * @param {string} event 'session-start' | 'pre-tool-use' | 'post-tool-use' | 'post-tool-use-failure' | 'user-prompt-submit' | 'stop' | 'pre-compact' | 'post-compact'
 * @param {string} stdinText the JSON the host sends on stdin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{stdout: string, stderr: string}}
 */
export function runHook(event, stdinText, env = process.env, host = 'claude') {
  const codex = host === 'codex';
  const none = { stdout: codex ? '{}\n' : '', stderr: '' };
  if (!Object.hasOwn(hosts, host)) return { stdout: '', stderr: 'the-vault: unknown hook host\n' };
  if (env.VAULT_OFF === '1' || env.VAULT_MODEL_WORKER === '1') return none;
  try {
    let input = {};
    try {
      input = stdinText.trim() ? JSON.parse(stdinText) : {};
    } catch {
      input = {};
    }
    input = hosts[host].normalizeHook(input || {});
    if (!input) return none;
    const root = findRoot(input.cwd || process.cwd(), env);
    if (!root) return none;
    const config = loadConfig(root);
    if (!hookAllowed(input, root, config, env)) return none;
    const ledger = stateFileFor(input.session_id || 'no-session', env) + '.turns';
    const record = (...labels) => {
      if (!codex || env.VAULT_SERVED === 'off') return;
      try { recordDelivery(ledger, input.turn_id, labels.filter(Boolean)); } catch {
        // A summary write cannot discard a hook response whose trigger state was committed.
      }
    };
    const serialized = (fn) => codex ? withDeliveryLock(ledger, fn) : fn();
    const dispatch = () => {
      if (event === 'session-start') {
        const cmd = env.VAULT_CMD || vaultCommand();
        let extra = '';
        // Self-heal: if the scheduled run is overdue (a laptop that was asleep), start it now, detached, at most
        // once per catch_up_hours. A session never waits for it. VAULT_AUTO=off stops the spawn, not the warning.
        if (env.VAULT_AUTO !== 'off') kickCatchUp(root, cmd, { env, config });
        const t = lastTick(root);
        if (t && t.ok === false) extra = `\n\n⚠ the-vault: the last automatic run had failures (${t.summary}). See log.md, or run \`${cmd} doctor\`.`;
        const router = renderRouter(root, config, cmd, env, input.cwd || process.cwd());
        serialized(() => {
          if (input.source === 'compact') resetShown(input, env);
          record('router context');
        });
        const after = input.source === 'compact' || input.source === 'resume';
        // Order: the lookup block, the recent tail, then the restore (docs/spec/compaction.md, layer 6), so a cut keeps
        // the lookup block. The router follows them and is what a cut takes first.
        const look = after && !lookupOff(config, env) ? compactionFor(input, config, env, (file) => lookupContext(input, file, env)) : null;
        const back = after && compactionFor(input, config, env, (file) => restore(input, file, root, config, env));
        if (!look) return out('SessionStart', router + extra + (back ? '\n\n' + back : ''));
        const named = [['lookup', look.lookup], ['tail', look.tail], ['restore', back], ['router', router + extra]].filter(([, v]) => v);
        const parts = fit(named.map(([, v]) => v), SESSION_START_MAX);
        const sizes = Object.fromEntries(named.map(([k], i) => [k, parts[i] ? parts[i].length : 0])); // as injected, after the cut
        logEvent(env, { event: 'session-start-lookup', session: input.session_id, source: input.source, lookup: LOOKUP_VERSION, sizes: { lookup: 0, tail: 0, restore: 0, router: 0, ...sizes }, total: parts.join('\n\n---\n\n').length });
        return out('SessionStart', parts.join('\n\n---\n\n'));
      }
      if (event === 'pre-tool-use') {
        const gate = routeGate(input, root, config, env);
        if (gate) { record('route guidance'); return deny(gate.deny, 'the-vault: this tool is marked down, so the call was stopped.'); }
        const r = evaluateTriggers(input, root, config, env);
        const pages = r?.pages.map((p) => 'rule from ' + p) || [];
        if (r?.deny) { record(...pages); return deny(r.deny); }
        const rule = rulesForCommand(input, root, config, env);
        const warning = warnOnWrite(input, root, config, env);
        const back = compactionFor(input, config, env, () => takePending(input.session_id, env));
        const outward = compactionFor(input, config, env, (file) => outwardWarning(input, file, root, config, env));
        record(...pages, rule && 'standing rules', warning && 'write guidance', (back || outward) && 'compaction guidance');
        const parts = fit([r?.context, outward, back, rule, warning].filter(Boolean), 9500);
        return parts.length ? out('PreToolUse', parts.join('\n\n---\n\n')) : none;
      }
      if (event === 'post-tool-use' || event === 'post-tool-use-failure') {
        if (codex && (event !== 'post-tool-use' || !input.mcpStatus)) return none;
        if (hasSecret(input.tool_response) || hasSecret(input.error)) return none;
        const r = routeObserve(event, input, root, config, env);
        if (r) record('route guidance');
        return r ? out(event === 'post-tool-use' ? 'PostToolUse' : 'PostToolUseFailure', r.context) : none;
      }
      if (event === 'user-prompt-submit') {
        if (hasSecret(input.prompt)) return none;
        const ids = matches(input.prompt) && privateIds(env, config);
        const recall = ids && !privateId(ids, host, input.nativeSessionId) && recallContext(input, env, root, config);
        const rule = serialized(() => {
          const guidance = rulesForPrompt(input, root, config, env);
          record(guidance && 'standing rules', recall && 'recent-session recall');
          return guidance;
        });
        const back = compactionFor(input, config, env, () => takePending(input.session_id, env));
        const parts = [back, rule, recall].filter(Boolean);
        return parts.length ? out('UserPromptSubmit', parts.join('\n\n')) : none;
      }
      if (event === 'pre-compact') {
        // Plain stdout is added to the summary instructions. Never exit 2 here: that would block the compaction.
        const text = compactionFor(input, config, env, (file) => preCompact(input, file, root, config, env));
        // Codex ignores PreCompact output for the summary: the ledger is only saved, for PostCompact and SessionStart.
        return text && !codex ? { stdout: text + '\n', stderr: '' } : none;
      }
      if (event === 'post-compact') {
        compactionFor(input, config, env, (file) => postCompact(input, file, config, env));
        return none;
      }
      if (event === 'stop') {
        // Shows the person what the turn that just ended was given. Never reaches the model. Skips headless runs.
        if (env.VAULT_SERVED === 'off' || String(env.CLAUDE_CODE_ENTRYPOINT || '').startsWith('sdk')) return none;
        if (codex) {
          const labels = turnDelivery(ledger, input.turn_id);
          return labels?.length ? { stdout: JSON.stringify({ systemMessage: 'the-vault · ' + labels.join(' · ') }) + '\n', stderr: '' } : none;
        }
        const transcript = input.transcript_path && realFile(input.transcript_path, projectsDir(env));
        if (!transcript) return none;
        const ids = privateIds(env, config);
        if (!ids || privateId(ids, 'claude', path.basename(input.transcript_path, '.jsonl'))) return none;
        if (!repoAllowed('claude', kindOf(transcript.file).cwd, config)) return none;
        const s = servedThisTurn(transcript.file, root, input.session_id || 'no-session', env);
        return s ? { stdout: JSON.stringify({ systemMessage: formatServed(s) }) + '\n', stderr: '' } : none;
      }
      return { stdout: '', stderr: `the-vault: unknown hook event "${event}"\n` };
    };
    // Router rendering, catch-up dispatch and transcript discovery do not touch turn state.
    return event === 'session-start' || event === 'user-prompt-submit' ? dispatch() : serialized(dispatch);
  } catch (e) {
    // An unsafe setting turns everything off, so say so once, where it will be read.
    if (e instanceof ConfigError && event === 'session-start') return out('SessionStart', `the-vault is off until this is fixed. Tell the user: ${e.message}`);
    return { ...none, stderr: 'the-vault: hook failed open\n' };
  }
}

// Claude Code caps hook context at 10,000 characters; past it, the text is saved to a file and only a preview is shown.
const SESSION_START_MAX = 9500;

/** Parts in priority order, cut so the joined text stays under the host's 10,000-character cap. */
function fit(parts, max) {
  const out = [];
  let left = max;
  for (const p of parts) {
    if (left < 200) break;
    out.push(p.length > left ? p.slice(0, left - 1) + '…' : p);
    left -= Math.min(p.length, left) + 7;
  }
  return out;
}

/**
 * Run a compaction layer on this session's transcript, never throwing. Main sessions only: not a subagent's calls,
 * not a private session. A Claude transcript must be under the projects folder. A Codex rollout must be under its
 * sessions folder, and only with Codex capture opted in (hook installation alone grants no transcript reads; the
 * session itself already passed hookAllowed).
 */
function compactionFor(input, config, env, fn) {
  const codex = input.host === 'codex';
  if ((input.host !== 'claude' && !codex) || compactionOff(config, env) || !input.transcript_path || input.agent_id || input.agent_type) return null;
  if (codex && !captureReady(config)) return null;
  try {
    const ids = privateIds(env, config);
    if (!ids || privateId(ids, input.host, input.nativeSessionId || input.session_id || path.basename(input.transcript_path, '.jsonl'))) return null;
    const t = realFile(input.transcript_path, codex ? codexSessions(env) : projectsDir(env));
    return t ? fn(t.file) : null;
  } catch {
    return null;
  }
}

function out(hookEventName, additionalContext) {
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }) + '\n', stderr: '' };
}

function deny(text, lead = 'the-vault: stopped this edit once so you read the rule first. Apply it, then repeat the edit.') {
  const reason = `${lead}\n\n${text}`;
  return {
    stdout:
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
      }) + '\n',
    stderr: '',
  };
}
