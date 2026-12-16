import fs from 'node:fs';
import path from 'node:path';

const HOOKS = [
  { event: 'SessionStart', matcher: '', arg: 'session-start' },
  { event: 'PreToolUse', matcher: 'Write|Edit|MultiEdit|Bash|mcp__.*', arg: 'pre-tool-use' },
  { event: 'PostToolUse', matcher: 'mcp__.*', arg: 'post-tool-use' },
  { event: 'PostToolUseFailure', matcher: 'mcp__.*', arg: 'post-tool-use-failure' },
  { event: 'UserPromptSubmit', matcher: '', arg: 'user-prompt-submit' },
  { event: 'Stop', matcher: '', arg: 'stop' },
  { event: 'PreCompact', matcher: '', arg: 'pre-compact' },
  { event: 'PostCompact', matcher: '', arg: 'post-compact' },
];

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message}). Nothing was changed; fix or remove it and run again.`);
  }
}

// Ours: a command that runs the-vault (the bare command or its bin script) with exactly `hook <arg>`.
const isOurs = (h) => (x) => typeof x.command === 'string' && new RegExp(`the-vault(\\.js)?["']?\\s+hook\\s+${h.arg}(\\s|$)`).test(x.command);

// Remove only our own entry; a group that also holds someone else's hook keeps it.
function without(settings, h) {
  const ours = isOurs(h);
  return ((settings.hooks || {})[h.event] || [])
    .map((g) => ({ ...g, hooks: (g.hooks || []).filter((x) => !ours(x)) }))
    .filter((g) => g.hooks.length > 0);
}

function write(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Merge the-vault's hooks into `<root>/.claude/settings.json`. Idempotent: an existing the-vault
 * entry for an event is replaced, other hooks are left alone.
 * @param {string} root vault root
 * @param {string} bin command that runs the CLI, e.g. `node "/abs/bin/the-vault.js"` or `the-vault`
 * @returns {string} the settings file written
 */
export function installHooks(root, bin) {
  return mergeInto(path.join(root, '.claude', 'settings.json'), bin);
}

function mergeInto(file, bin) {
  const settings = readSettings(file);
  settings.hooks = settings.hooks || {};
  for (const h of HOOKS) {
    const groups = without(settings, h);
    groups.push({ matcher: h.matcher, hooks: [{ type: 'command', command: `${bin} hook ${h.arg}`, timeout: 10 }] });
    settings.hooks[h.event] = groups;
  }
  write(file, settings);
  return file;
}

/** Drop the-vault's hooks from one settings file; other hooks stay. Returns true if the file changed. */
function stripFrom(file) {
  if (!fs.existsSync(file)) return false;
  const settings = readSettings(file);
  if (!settings.hooks) return false;
  let changed = false;
  for (const h of HOOKS) {
    const before = JSON.stringify(settings.hooks[h.event] || []);
    const groups = without(settings, h);
    if (JSON.stringify(groups) !== before) changed = true;
    if (groups.length) settings.hooks[h.event] = groups;
    else delete settings.hooks[h.event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (changed) write(file, settings);
  return changed;
}

/**
 * Put the hooks in `<home>/.claude/settings.json` so every project's sessions get them, not only
 * sessions started inside the vault. The hooks find the vault through the recorded pointer. Our entries
 * are taken out of the vault's own settings so a session inside it does not run each hook twice.
 * @param {string} root vault root
 * @param {string} bin command that runs the CLI
 * @param {string} home the user's home folder
 * @returns {{file: string, removedLocal: boolean}}
 */
export function installGlobalHooks(root, bin, home) {
  const file = mergeInto(path.join(home, '.claude', 'settings.json'), bin);
  return { file, removedLocal: stripFrom(path.join(root, '.claude', 'settings.json')) };
}

/**
 * Remove the-vault's hooks from `<home>/.claude/settings.json` (and nothing else in it).
 * @param {string} home
 * @returns {{file: string, removed: boolean}}
 */
export function removeGlobalHooks(home) {
  const file = path.join(home, '.claude', 'settings.json');
  return { file, removed: stripFrom(file) };
}
