import { recent, render } from './recent.js';

// Narrow on purpose: a broad pattern would add the session list to ordinary prompts.
export const PATTERNS = [
  /\bwhat (did|were|have|was) (we|i) (just |last |recently )?(been )?(talk(ed|ing)?|discuss(ed|ing)?|chat(ted|ting)?|work(ed|ing)?) (about|on)\b/i,
  /\b(the |our )?last (thing|conversation|session|chat|topic) (we|i) (had|talked|discussed|worked)/i,
  /\bwhere (did )?we (left|leave) off\b/i,
  /\bwhat did we just (talk|discuss|do|cover|go over|chat)\b/i,
  /\bremind me what we (just )?(talked|discussed|were (doing|working on|talking about))\b/i,
  /\b(summari[sz]e|recap) (our|my|the) (last|previous|recent) (session|conversation|chat)s?\b/i,
];

/** True when the prompt asks what was just discussed. Pasted blocks are ignored. @param {string} prompt */
export function matches(prompt) {
  const text = String(prompt || '')
    .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, ' ')
    .slice(0, 600);
  if (/^\s*</.test(text)) return false; // task notifications, teammate messages, command output
  return PATTERNS.some((rx) => rx.test(text));
}

const HEADER =
  'the-vault recall: the user may be asking what was recently discussed. Below are their newest other sessions on this machine, read live from the transcripts. ' +
  'If they asked generally ("what did we just talk about"), lead with #1, the last thing discussed, then name the others briefly with repo and time. ' +
  'If they named a topic, ticket or repo, answer from the matching session; if none below matches, run `the-vault recent -k 20` or search the vault instead of answering from an unrelated session. ' +
  'This machine only.';

/**
 * Context for a UserPromptSubmit event, or null when the prompt is not a recall ask.
 * `VAULT_RECALL_SCOPE=repo` limits it to sessions from the current directory.
 * @param {{prompt?: string, session_id?: string, cwd?: string}} input @param {NodeJS.ProcessEnv} env
 */
export function recallContext(input, env = process.env, root, config) {
  if (env.VAULT_RECALL === 'off') return null;
  if (!matches(input.prompt)) return null;
  const scope = env.VAULT_RECALL_SCOPE === 'repo' ? 'repo' : 'all';
  const rows = recent({ k: 5, days: 3, exclude: input.nativeSessionId || input.session_id, excludeHost: input.host, root, config, scope, cwd: input.cwd, env });
  return `${HEADER}\n\n${render(rows)}`;
}
