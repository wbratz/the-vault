import fs from 'node:fs';
import path from 'node:path';

const HOOKS = [
  { event: 'SessionStart', matcher: '', arg: 'session-start' },
  { event: 'PreToolUse', matcher: 'Write|Edit|MultiEdit|Bash|mcp__.*', arg: 'pre-tool-use' },
  { event: 'PostToolUse', matcher: 'mcp__.*', arg: 'post-tool-use' },
  { event: 'PostToolUseFailure', matcher: 'mcp__.*', arg: 'post-tool-use-failure' },
  { event: 'UserPromptSubmit', matcher: '', arg: 'user-prompt-submit' },
  { event: 'Stop', matcher: '', arg: 'stop' },
];

/**
 * Merge the-vault's hooks into `<root>/.claude/settings.json`. Idempotent: an existing the-vault
 * entry for an event is replaced, other hooks are left alone.
 * @param {string} root vault root
 * @param {string} bin command that runs the CLI, e.g. `node "/abs/bin/the-vault.js"` or `the-vault`
 * @returns {string} the settings file written
 */
export function installHooks(root, bin) {
  const dir = path.join(root, '.claude');
  const file = path.join(dir, 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`${file} is not valid JSON (${e.message}). Nothing was changed; fix or remove it and run again.`);
    }
  }
  settings.hooks = settings.hooks || {};
  for (const h of HOOKS) {
    // Ours: a command that runs the-vault (the bare command or its bin script) with exactly `hook <arg>`.
    const ours = (x) => typeof x.command === 'string' && new RegExp(`the-vault(\\.js)?["']?\\s+hook\\s+${h.arg}(\\s|$)`).test(x.command);
    // Remove only our own entry; a group that also holds someone else's hook keeps it.
    const groups = (settings.hooks[h.event] || [])
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((x) => !ours(x)) }))
      .filter((g) => g.hooks.length > 0);
    groups.push({ matcher: h.matcher, hooks: [{ type: 'command', command: `${bin} hook ${h.arg}`, timeout: 10 }] });
    settings.hooks[h.event] = groups;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return file;
}
