import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walk, rel } from './config.js';
import { withDeliveryLock, writeAtomic } from './delivery.js';

const TRIGGER_RE = /<!--\s*vault:trigger\s+([\s\S]*?)-->/g;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;

/** @param {string} s */
export function parseAttrs(s) {
  const attrs = {};
  for (const m of s.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[m[1]] = m[2];
  return attrs;
}

/**
 * A shell command with the text that is not a command removed: heredoc bodies and quoted strings that hold a
 * space (commit messages, PR bodies, echo text). A command that only mentions a word then does not match it.
 * @param {string} cmd
 */
export function stripQuoted(cmd) {
  let s = String(cmd || '');
  s = s.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\b/g, ' ');
  s = s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => (/\s/.test(q) ? ' ' : q));
  return s;
}

/**
 * Body of the section whose heading line equals `heading`, up to the next heading of the same
 * or higher level. Trigger comments are removed.
 * @param {string[]} lines @param {number} start index of the heading line
 */
export function sectionFrom(lines, start) {
  const level = lines[start].match(HEADING_RE)[1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(HEADING_RE);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start, end)
    .join('\n')
    .replace(TRIGGER_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Read every trigger declared in wiki pages.
 * @param {string} root @param {any} config
 * @returns {{triggers: Trigger[], problems: {page: string, message: string}[]}}
 * @typedef {{id: string, page: string, deliver: 'before'|'after', tools: RegExp, path: RegExp | null, command: RegExp | null, text: string}} Trigger
 */
export function loadTriggers(root, config) {
  const triggers = [];
  const problems = [];
  const wikiDir = path.join(root, config.dirs.wiki);
  for (const file of walk(wikiDir)) {
    const page = rel(root, file);
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    // Trigger comments shown inside code fences are documentation, not triggers: blank them, keep line numbers.
    const scan = text.replace(/^(```|~~~)[\s\S]*?^\1/gm, (block) => block.replace(/[^\n]/g, ''));
    for (const m of scan.matchAll(TRIGGER_RE)) {
      const attrs = parseAttrs(m[1]);
      const fail = (message) => problems.push({ page, message });
      if (!attrs.path && !attrs.command) {
        fail('trigger has no path="..." or command="..."');
        continue;
      }
      let toolsRe;
      let pathRe = null;
      let commandRe = null;
      try {
        toolsRe = new RegExp(`^(?:${attrs.tools || (attrs.command ? 'Bash' : 'Write|Edit|MultiEdit')})$`);
        if (attrs.path) pathRe = new RegExp(attrs.path);
        if (attrs.command) commandRe = new RegExp(attrs.command);
      } catch (e) {
        fail(`trigger has an invalid regex: ${e.message}`);
        continue;
      }
      const commentLine = text.slice(0, m.index).split('\n').length - 1;
      let heading = -1;
      if (attrs.section) {
        heading = lines.findIndex((l) => l.trim() === attrs.section.trim());
        if (heading === -1) {
          fail(`trigger section "${attrs.section}" not found`);
          continue;
        }
      } else {
        heading = lines.findIndex((l, i) => i >= commentLine && HEADING_RE.test(l));
        if (heading === -1) {
          fail('trigger has no heading after it');
          continue;
        }
      }
      const deliver = attrs.deliver || 'after';
      if (deliver !== 'before' && deliver !== 'after') {
        fail(`trigger deliver="${deliver}" must be "before" or "after"`);
        continue;
      }
      const sectionText = sectionFrom(lines, heading);
      triggers.push({
        deliver,
        id: attrs.id || `${page}#${lines[heading].trim()}`,
        page,
        tools: toolsRe,
        path: pathRe,
        command: commandRe,
        text: sectionText,
      });
    }
  }
  return { triggers, problems };
}

/** @param {NodeJS.ProcessEnv} env */
export function stateDir(env = process.env) {
  return env.VAULT_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'the-vault');
}

/** @param {string} sessionId @param {NodeJS.ProcessEnv} env */
function stateFile(sessionId, env) {
  return path.join(stateDir(env), `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

/** Where a session's fired triggers are kept (also read by the served line). */
export function stateFileFor(sessionId, env = process.env) {
  return stateFile(sessionId, env);
}

function readState(sessionId, env) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(sessionId, env), 'utf8'));
    return { fired: s.fired || [], log: s.log || [] };
  } catch {
    return { fired: [], log: [] };
  }
}

function writeFired(sessionId, st, chosen, env) {
  const ts = new Date().toISOString();
  writeAtomic(
    stateFile(sessionId, env),
    JSON.stringify({ fired: [...st.fired, ...chosen.map((t) => t.id)], log: [...st.log, ...chosen.map((t) => ({ id: t.id, page: t.page, ts }))] })
  );
}

/**
 * Decide what one pre-tool-use event should do. Each trigger fires once per session.
 * `deliver="before"` triggers deny the first matching edit with the rule as the reason (the retry
 * then passes); the rest add context that arrives with the edit's result.
 * @param {{session_id?: string, cwd?: string, tool_name?: string, tool_input?: any}} input
 * @param {string} root @param {any} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{deny: string | null, context: string | null} | null}
 */
export function evaluateTriggers(input, root, config, env = process.env) {
  if (!input.tool_name) return null;
  const sessionId = input.session_id || 'no-session';
  const cwd = input.toolCwd || input.cwd || root;
  const isBash = input.tool_name === 'Bash';
  const cmd = isBash ? stripQuoted(input.tool_input?.command) : '';
  const filePath = input.tool_input?.file_path || input.tool_input?.path;
  const targets = (input.fileTargets ?? (filePath ? [{ path: filePath, tool: input.tool_name }] : [])).map((t) => {
    const abs = path.resolve(cwd, String(t.path));
    return { tool: t.tool, abs: abs.split(path.sep).join('/'), rel: path.relative(cwd, abs).split(path.sep).join('/') };
  });
  if (isBash ? !cmd.trim() : !targets.length) return null;
  const { triggers } = loadTriggers(root, config);
  const hits = triggers.filter((t) => {
    const native = t.tools.test(input.tool_name);
    if (t.command && isBash && native && t.command.test(cmd)) return true;
    return !!t.path && targets.some((f) => (native || t.tools.test(f.tool)) && (t.path.test(f.rel) || t.path.test(f.abs)));
  });
  if (!hits.length) return null;
  return withDeliveryLock(stateFile(sessionId, env), () => {
    const st = readState(sessionId, env);
    const seen = new Set(st.fired);
    const fresh = hits.filter((t) => !seen.has(t.id) && seen.add(t.id));
    if (!fresh.length) return null;
    const max = Math.max(1, Number(config.triggers.max_per_event) || 3);
    const before = fresh.filter((t) => t.deliver === 'before');
    const chosen = (before.length ? before : fresh).slice(0, max);
    writeFired(sessionId, st, chosen, env);
    const text = chosen.map((t) => 'From ' + t.page + ':\n' + t.text).join('\n\n---\n\n');
    const pages = [...new Set(chosen.map((t) => t.page))];
    return before.length ? { deny: text, context: null, pages } : { deny: null, context: text, pages };
  });
}
