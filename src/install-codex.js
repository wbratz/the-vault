import fs from 'node:fs';
import path from 'node:path';
import { codexHome } from './hosts/codex.js';
import { writeAtomic } from './delivery.js';

export const CODEX_HOOKS = {
  SessionStart: ['session-start', '^(startup|resume|clear|compact)$'],
  UserPromptSubmit: ['user-prompt-submit'],
  PreToolUse: ['pre-tool-use', '^(Bash|apply_patch|mcp__.+__.+)$'],
  PostToolUse: ['post-tool-use', '^mcp__.+__.+$'],
  Stop: ['stop'],
  PreCompact: ['pre-compact', '^(manual|auto)$'],
  PostCompact: ['post-compact', '^(manual|auto)$'],
};

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function read(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!object(settings) || ('hooks' in settings && (!object(settings.hooks) || !Object.values(settings.hooks).every((groups) =>
      Array.isArray(groups) && groups.every((g) => object(g) && Array.isArray(g.hooks) && g.hooks.every(object)))))) throw new Error();
    return settings;
  } catch {
    throw new Error('Invalid Codex hook configuration at ' + file);
  }
}

const STATUS = 'Running the-vault hook';
// SessionStart is bounded in the lookup path, which can include 4,500 characters
// of transcript plus the lookup rule, restore and router in a single response.
const SESSION_START_CONTEXT_LIMIT = 9500;
function ours(handler) {
  if (typeof handler?.command !== 'string') return false;
  const match = /\s+hook\s+[\w-]+\s+--host(?:\s+|=)codex\s*$/.exec(handler.command);
  if (!match) return false;
  return handler.statusMessage === STATUS || /(?:^|[\s"'\\/])the-vault(?:\.js)?["']?$/.test(handler.command.slice(0, match.index));
}

function handlerFor(bin, arg, existing = { type: 'command', timeout: 10 }) {
  const handler = { ...existing, command: bin + ' hook ' + arg + ' --host codex' };
  if (arg === 'session-start') handler.additionalContextLimit ??= SESSION_START_CONTEXT_LIMIT;
  // Custom launchers can have any name. Keep them identifiable on reinstall and removal.
  if (!ours(handler)) handler.statusMessage = STATUS;
  return handler;
}

export function codexHookFile(project, { global = false, env = process.env, home } = {}) {
  return path.join(global ? codexHome(env, home) : path.join(project, '.codex'), 'hooks.json');
}

export function configureCodexHooks(project, bin, opts = {}) {
  const file = codexHookFile(project, opts);
  const settings = read(file);
  const before = JSON.stringify(settings);
  if (opts.remove && !settings.hooks) return { file, changed: false };
  settings.hooks ||= {};
  for (const [event, [arg, matcher]] of Object.entries(CODEX_HOOKS)) {
    const groups = [];
    let installed = false;
    for (const g of settings.hooks[event] || []) {
      const keep = [];
      for (const h of g.hooks) {
        if (!ours(h)) keep.push(h);
        else if (!opts.remove && !installed) {
          keep.push(handlerFor(bin, arg, h));
          installed = true;
        }
      }
      if (keep.length || !g.hooks.length) groups.push({ ...g, hooks: keep });
    }
    if (!opts.remove && !installed) groups.push({
      ...(matcher ? { matcher } : {}),
      hooks: [handlerFor(bin, arg)],
    });
    if (groups.length) settings.hooks[event] = groups;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  const changed = JSON.stringify(settings) !== before;
  if (changed) writeAtomic(file, JSON.stringify(settings, null, 2) + '\n');
  return { file, changed };
}

function pluginFiles(root, depth = 0) {
  if (depth > 5) return [];
  try {
    return fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
      const f = path.join(root, e.name);
      if (e.isDirectory()) return pluginFiles(f, depth + 1);
      return e.isFile() && e.name === 'hooks.json' ? [f] : [];
    });
  } catch {
    return [];
  }
}

export function inspectCodexHooks(project, env = process.env, home) {
  const global = codexHookFile(project, { global: true, env, home });
  const local = codexHookFile(project);
  const sources = new Set([global, local]);
  const system = env.ProgramData ? path.join(env.ProgramData, 'OpenAI', 'Codex', 'hooks.json') : '/etc/codex/hooks.json';
  sources.add(system);
  const events = {};
  let inline = 0;
  let plugins = 0;
  let malformed = 0;
  for (const source of sources) {
    try {
      for (const [event, groups] of Object.entries(read(source).hooks || {})) {
        events[event] = (events[event] || 0) + groups.flatMap((g) => g.hooks).filter(ours).length;
      }
    } catch {
      malformed++;
    }
    try {
      const config = fs.readFileSync(path.join(path.dirname(source), 'config.toml'), 'utf8');
      if (/^\s*\[{1,2}hooks(?:[.\]])/m.test(config)) inline += (config.match(/the-vault(?:\.js)?[^#\r\n]*\bhook\s+[\w-]+\s+--host\s+codex\b/g) || []).length;
    } catch {
      // No readable inline config.
    }
  }
  for (const source of pluginFiles(path.join(codexHome(env, home), 'plugins'))) {
    try {
      if (Object.values(read(source).hooks || {}).some((groups) => groups.some((g) => g.hooks.some(ours)))) plugins++;
    } catch {
      // Installed plugin configuration may be managed separately.
    }
  }
  return { events, duplicate: Object.keys(events).filter((e) => events[e] > 1), inline, plugins, malformed };
}
