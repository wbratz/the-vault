import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walk, rel } from './config.js';

const TRIGGER_RE = /<!--\s*vault:trigger\s+([\s\S]*?)-->/g;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;

/** @param {string} s */
function parseAttrs(s) {
  const attrs = {};
  for (const m of s.matchAll(/(\w+)="([^"]*)"/g)) attrs[m[1]] = m[2];
  return attrs;
}

/**
 * Body of the section whose heading line equals `heading`, up to the next heading of the same
 * or higher level. Trigger comments are removed.
 * @param {string[]} lines @param {number} start index of the heading line
 */
function sectionFrom(lines, start) {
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
 * @typedef {{id: string, page: string, deliver: 'before'|'after', tools: RegExp, path: RegExp, text: string}} Trigger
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
      if (!attrs.path) {
        fail('trigger has no path="..."');
        continue;
      }
      let toolsRe;
      let pathRe;
      try {
        toolsRe = new RegExp(`^(?:${attrs.tools || 'Write|Edit|MultiEdit'})$`);
        pathRe = new RegExp(attrs.path);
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

/** @returns {string[]} trigger ids already delivered this session */
function readFired(sessionId, env) {
  return readState(sessionId, env).fired;
}

function writeFired(sessionId, chosen, env) {
  const st = readState(sessionId, env);
  const ts = new Date().toISOString();
  fs.mkdirSync(stateDir(env), { recursive: true });
  fs.writeFileSync(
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
  const filePath = input.tool_input && (input.tool_input.file_path || input.tool_input.path);
  if (!filePath || !input.tool_name) return null;
  const cwd = input.cwd || root;
  const abs = path.resolve(cwd, String(filePath));
  const relPath = path.relative(cwd, abs).split(path.sep).join('/');
  const { triggers } = loadTriggers(root, config);
  const sessionId = input.session_id || 'no-session';
  const fired = readFired(sessionId, env);
  const hits = triggers.filter(
    (t) => !fired.includes(t.id) && t.tools.test(input.tool_name) && (t.path.test(relPath) || t.path.test(abs.split(path.sep).join('/')))
  );
  if (!hits.length) return null;
  const max = Number(config.triggers.max_per_event) || 3;
  const before = hits.filter((t) => t.deliver === 'before');
  const chosen = (before.length ? before : hits).slice(0, max);
  writeFired(sessionId, chosen, env);
  const text = chosen.map((t) => `From ${t.page}:\n${t.text}`).join('\n\n---\n\n');
  return before.length ? { deny: text, context: null } : { deny: null, context: text };
}
