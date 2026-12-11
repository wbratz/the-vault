import fs from 'node:fs';
import path from 'node:path';
import { walk, rel } from './config.js';
import { parseAttrs, sectionFrom, stateDir } from './triggers.js';

const ROUTE_RE = /<!--\s*vault:route\s+([\s\S]*?)-->/g;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;

/**
 * Tool routes. A page declares that a tool is unreliable and what to use instead:
 *   <!-- vault:route name="jira-connector" tools="mcp__jira__.*" down-when="Authorization Required"
 *        section="## When the connector fails" use="the jira CLI: jira issue view KEY" -->
 * The first time a matching tool fails with a matching error the route goes DOWN for every session. While it is
 * down, a call to the tool is denied with the section as the reason, and the session-start router names the way
 * around. A later success clears it. State: `<state>/routes.json`.
 * @typedef {{name: string, page: string, tools: RegExp, downWhen: RegExp, use: string, text: string}} Route
 * @param {string} root @param {any} config
 * @returns {{routes: Route[], problems: {page: string, message: string}[]}}
 */
export function loadRoutes(root, config) {
  const routes = [];
  const problems = [];
  for (const file of walk(path.join(root, config.dirs.wiki))) {
    const page = rel(root, file);
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!text.includes('vault:route')) continue;
    const lines = text.split('\n');
    const scan = text.replace(/^(```|~~~)[\s\S]*?^\1/gm, (b) => b.replace(/[^\n]/g, ''));
    for (const m of scan.matchAll(ROUTE_RE)) {
      const a = parseAttrs(m[1]);
      const fail = (message) => problems.push({ page, message });
      if (!a.name || !a.tools || !a['down-when']) {
        fail('route needs name="...", tools="..." and down-when="..."');
        continue;
      }
      let tools;
      let downWhen;
      try {
        tools = new RegExp(`^(?:${a.tools})$`);
        downWhen = new RegExp(a['down-when'], 'i');
      } catch (e) {
        fail(`route "${a.name}" has an invalid regex: ${e.message}`);
        continue;
      }
      let body = a.use || '';
      if (a.section) {
        const h = lines.findIndex((l) => l.trim() === a.section.trim());
        if (h === -1) {
          fail(`route "${a.name}": section "${a.section}" not found`);
          continue;
        }
        if (!HEADING_RE.test(lines[h])) {
          fail(`route "${a.name}": section "${a.section}" is not a heading`);
          continue;
        }
        body = sectionFrom(lines, h);
      }
      if (!body) {
        fail(`route "${a.name}" has neither section="..." nor use="..."`);
        continue;
      }
      routes.push({ name: a.name, page, tools, downWhen, use: a.use || '', text: body });
    }
  }
  return { routes, problems };
}

const stateFile = (env) => path.join(stateDir(env), 'routes.json');

/** @returns {Record<string, {down: boolean, since: string, tool: string, error: string}>} */
export function readRouteState(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(env), 'utf8'));
  } catch {
    return {};
  }
}

function writeRouteState(state, env) {
  fs.mkdirSync(stateDir(env), { recursive: true });
  fs.writeFileSync(stateFile(env), JSON.stringify(state, null, 1));
}

/** The text a failed or finished tool call carries, to test against down-when. */
function resultText(input) {
  if (typeof input.error === 'string') return input.error;
  const r = input.tool_response;
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') {
    try {
      return JSON.stringify(r);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * PreToolUse: deny a call to a tool whose route is down.
 * @returns {{deny: string} | null}
 */
export function routeGate(input, root, config, env = process.env) {
  const tool = String(input.tool_name || '');
  if (!tool.startsWith('mcp__')) return null;
  const state = readRouteState(env);
  if (!Object.values(state).some((s) => s.down)) return null;
  for (const r of loadRoutes(root, config).routes) {
    if (state[r.name] && state[r.name].down && r.tools.test(tool)) {
      return { deny: `Route "${r.name}" is down since ${state[r.name].since} (${String(state[r.name].error).slice(0, 160)}). Use the working path instead, without asking the person:\n\n${r.text}` };
    }
  }
  return null;
}

/**
 * PostToolUse / PostToolUseFailure: a matching failure marks the route down and returns the section to inject;
 * a matching success clears it.
 * @param {'post-tool-use'|'post-tool-use-failure'} kind
 * @returns {{context: string} | null}
 */
export function routeObserve(kind, input, root, config, env = process.env) {
  const tool = String(input.tool_name || '');
  if (!tool.startsWith('mcp__')) return null;
  const { routes } = loadRoutes(root, config);
  const mine = routes.filter((r) => r.tools.test(tool));
  if (!mine.length) return null;
  const state = readRouteState(env);
  const text = resultText(input);
  let context = null;
  for (const r of mine) {
    if (kind === 'post-tool-use-failure' || (kind === 'post-tool-use' && input.is_error)) {
      if (r.downWhen.test(text)) {
        const detail = input.host === 'codex' ? 'confirmed MCP error' : text.slice(0, 160);
        state[r.name] = { down: true, since: new Date().toISOString(), tool, error: detail };
        writeRouteState(state, env);
        context = `Route "${r.name}" just failed (${detail}) and is now marked down for every session. Use the working path now, without asking the person:\n\n${r.text}`;
      }
    } else if (state[r.name] && state[r.name].down && !r.downWhen.test(text)) {
      delete state[r.name];
      writeRouteState(state, env);
    }
  }
  return context ? { context } : null;
}

/** Lines for the session-start router: every route that is down and what to use. */
export function downLines(root, config, env = process.env) {
  const state = readRouteState(env);
  const names = Object.keys(state).filter((n) => state[n].down);
  if (!names.length) return [];
  const byName = new Map(loadRoutes(root, config).routes.map((r) => [r.name, r]));
  return names.map((n) => {
    const r = byName.get(n);
    return `⛔ ROUTE DOWN: ${n} since ${state[n].since.slice(0, 16)}: never call ${r ? String(r.tools.source.slice(4, -1)) : 'it'}. ${r && r.use ? `Use: ${r.use}` : r ? `See ${r.page}.` : ''}`.trim();
  });
}

/** `routes` command. @returns {string} */
export function routesCommand(root, config, args, env = process.env) {
  const [sub, name, ...rest] = args;
  const state = readRouteState(env);
  if (sub === 'reset') {
    if (!name) return 'usage: routes reset <name>\n';
    delete state[name];
    writeRouteState(state, env);
    return `route ${name} reset\n`;
  }
  if (sub === 'down') {
    if (!name) return 'usage: routes down <name> <reason>\n';
    state[name] = { down: true, since: new Date().toISOString(), tool: '', error: rest.join(' ') || 'marked by hand' };
    writeRouteState(state, env);
    return `route ${name} marked down\n`;
  }
  const { routes, problems } = loadRoutes(root, config);
  const lines = routes.map((r) => `${state[r.name] && state[r.name].down ? 'DOWN' : 'up  '} ${r.name}  tools=${r.tools.source.slice(4, -1)}  ${r.page}`);
  for (const p of problems) lines.push(`problem: ${p.page}: ${p.message}`);
  return (lines.length ? lines.join('\n') : 'no routes declared (see docs/spec/routes.md)') + '\n';
}
