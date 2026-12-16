import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasSecret } from '../privacy.js';

export const MAX_FILE_BYTES = 192 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 1536 * 1024;
const BACK_BYTES = 16 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const INTERACTIVE = new Set(['cli', 'vscode']);
const HEADLESS = new Set(['exec']);
export const codexHome = (env = process.env, home = os.homedir()) => env.CODEX_HOME || path.join(home, '.codex');
export const sessionsDir = (env = process.env) => env.VAULT_CODEX_SESSIONS_DIR || path.join(codexHome(env), 'sessions');
export const keyFor = (id) => 'codex-' + id;
export const sourceFor = (id) => 'codex://' + id;

function parse(line) {
  try {
    const e = JSON.parse(line);
    return e && typeof e === 'object' ? e : null;
  } catch {
    return null;
  }
}

export function discover(dir) {
  const files = [];
  function visit(folder, depth) {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const file = path.join(folder, e.name);
      if (e.isDirectory()) visit(file, depth + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) files.push(file);
    }
  }
  visit(dir, 0);
  return files.sort();
}

function windowLines(fd, offset, length, cutLast = false) {
  const bytes = Buffer.alloc(length);
  const count = fs.readSync(fd, bytes, 0, length, offset);
  const rows = bytes.subarray(0, count).toString('utf8').split('\n');
  if (offset) rows.shift();
  if (cutLast) rows.pop();
  return rows;
}

function firstRecord(fd) {
  const head = Buffer.alloc(HEAD_BYTES);
  for (let offset = 0; offset < head.length;) {
    const n = fs.readSync(fd, head, offset, Math.min(1024, head.length - offset), offset);
    if (!n) return parse(head.subarray(0, offset).toString('utf8'));
    const end = head.subarray(offset, offset + n).indexOf(10);
    if (end !== -1) return parse(head.subarray(0, offset + end).toString('utf8'));
    offset += n;
  }
  return null;
}

export function metadata(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const e = firstRecord(fd);
    const p = e?.payload;
    if (e?.type !== 'session_meta' || typeof p?.id !== 'string' || !ID.test(p.id) || typeof p.cwd !== 'string' || !path.isAbsolute(p.cwd) || !Number.isFinite(Date.parse(p.timestamp))) return null;
    const source = typeof p.source === 'string' ? p.source : p.source?.custom || '';
    const teammate = !!(p.source?.subagent || p.agent_role || p.agent_nickname || p.agent_path || p.subagent_history_start_ordinal != null);
    const origin = p.originator;
    const worker = origin === 'the-vault-extraction';
    const headless = HEADLESS.has(source) || (source === 'cli' && origin === 'codex_exec');
    // App-server sessions are only eligible when the client identifies a recognized interactive origin.
    const interactive = !headless && (INTERACTIVE.has(source) ||
      (source === 'appServer' && ['Codex Desktop', 'codex-desktop', 'codex_vscode'].includes(origin)));
    return {
      host: 'codex', sessionId: p.id, sessionKey: keyFor(p.id), cwd: p.cwd, repo: path.basename(p.cwd),
      branch: typeof p.git?.branch === 'string' ? p.git.branch : null, source, ts: p.timestamp,
      unknownOrigin: !interactive && !headless && !worker && !teammate
        ? (source === 'appServer' ? origin : source) || '(missing)' : null,
      interactive: interactive && !worker, headless: headless && !worker, teammate, forked: !!(p.forked_from_id || p.parent_thread_id || p.parent_session_id || p.forked_from_thread_id || p.attached_thread || p.history_base || p.forked_from_ordinal_exclusive != null),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function explicitTurn(event) {
  if (event?.type !== 'event_msg') return null;
  const p = event.payload;
  const item = p?.type === 'item_completed' ? p.item : null;
  const role = p?.type === 'user_message' || item?.type === 'UserMessage' ? 'user' :
    p?.type === 'agent_message' || item?.type === 'AgentMessage' ? 'assistant' : null;
  const text = (item && Array.isArray(item.content)
    ? item.content.filter((b) => ['text', 'Text', 'output_text'].includes(b?.type) && typeof b.text === 'string').map((b) => b.text).join('\n')
    : typeof p?.message === 'string' ? p.message : '').trim();
  if (!role || !text || hasSecret(text) || /^\s*<(?:system-reminder|developer|user-prompt-submit-hook|environment_context)\b/i.test(text)) return null;
  return { role, text, variant: item ? 'completion' : 'event', ts: typeof event.timestamp === 'string' ? event.timestamp : '' };
}

function assistantItem(event) {
  const p = event?.payload;
  if (event?.type !== 'response_item' || p?.type !== 'message' || p.role !== 'assistant' || !Array.isArray(p.content)) return null;
  const text = p.content.filter((b) => b?.type === 'output_text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
  return text && !hasSecret(text) ? { role: 'assistant', text, variant: 'response', ts: typeof event.timestamp === 'string' ? event.timestamp : '' } : null;
}

/** A user or assistant turn from one rollout record, or null (tool records, developer context, reasoning). */
export function turnOf(event) {
  return explicitTurn(event) || assistantItem(event);
}

function turnsIn(rows) {
  const turns = [];
  let assistants = new Map();
  let user = null;
  for (const [i, row] of rows.entries()) {
    const e = parse(row);
    if (e?.type === 'event_msg' && ['task_started', 'turn_started'].includes(e.payload?.type)) {
      assistants = new Map();
      user = null;
    }
    const item = explicitTurn(e) || assistantItem(e);
    if (!item) continue;
    const { variant, ...turn } = item;
    if (turn.role === 'user') {
      if (user?.text === turn.text && !user.variants.has(variant)) {
        user.variants.add(variant);
        continue;
      }
      assistants = new Map();
      user = { text: turn.text, variants: new Set([variant]) };
    } else {
      // Cross-record copies collapse onto the first physical line. A later append never moves old evidence.
      const same = assistants.get(turn.text) || [];
      const mirrored = same.find((seen) => !seen.has(variant));
      if (mirrored) {
        mirrored.add(variant);
        continue;
      }
      same.push(new Set([variant]));
      assistants.set(turn.text, same);
    }
    turns.push({ line: i + 1, ...turn });
  }
  return turns;
}

function records(file, size = fs.statSync(file).size) {
  if (size > MAX_FILE_BYTES) throw new Error('Codex transcript exceeds the size limit');
  const fd = fs.openSync(file, 'r');
  try { return windowLines(fd, 0, size); } finally { fs.closeSync(fd); }
}

export function readSession(file, meta = metadata(file), size) {
  if (!meta) return { turns: [], meta: null };
  const rows = records(file, size);
  const turns = turnsIn(rows);
  // A transcript without any supported real user events cannot establish evidence.
  return { ...meta, meta, turns: turns.some((t) => t.role === 'user') ? turns : [] };
}

export function summarize(file, meta) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > MAX_FILE_BYTES) return null;
    const short = size <= HEAD_BYTES + TAIL_BYTES;
    const head = windowLines(fd, 0, short ? size : HEAD_BYTES, !short);
    let offset = short ? 0 : size - TAIL_BYTES;
    const headTurns = turnsIn(head);
    const headPrompts = headTurns.filter((t) => t.role === 'user' && t.ts);
    const tail = short ? headTurns : turnsIn(windowLines(fd, offset, TAIL_BYTES));
    let prompts = tail.filter((t) => t.role === 'user' && t.ts);
    while (!prompts.length && offset > HEAD_BYTES && size - offset < BACK_BYTES) {
      const start = Math.max(HEAD_BYTES, offset - TAIL_BYTES);
      prompts = turnsIn(windowLines(fd, start, offset - start + 65536, true)).filter((t) => t.role === 'user' && t.ts);
      offset = start;
    }
    if (!prompts.length) prompts = headPrompts;
    if (!prompts.length) return null;
    return {
      ...meta, lastPromptAt: prompts.at(-1).ts, prompts: prompts.slice(-3).map((t) => t.text),
      firstPrompt: !short && headPrompts[0]?.text !== prompts[0].text ? headPrompts[0]?.text || null : null,
      lastReply: tail.findLast((t) => t.role === 'assistant')?.text || null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Parse structural headers only. Content is prefixed by +, - or a space. */
export function patchTargets(patch, cwd) {
  if (typeof patch !== 'string' || patch.length > 1024 * 1024) return [];
  const lines = patch.trimEnd().split(/\r?\n/);
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return [];
  const targets = [];
  let file;
  for (const line of lines.slice(1, -1)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      if (targets.length >= 256 || header[2].includes('\0')) return [];
      file = { tool: header[1] === 'Add' ? 'Write' : 'Edit', path: path.resolve(cwd, header[2]), content: '', kind: header[1] };
      targets.push(file);
      continue;
    }
    if (!file) return [];
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && file.kind === 'Update' && file === targets.at(-1) && !file.started && !move[1].includes('\0') && targets.length < 256) {
      const destination = { tool: 'Edit', path: path.resolve(cwd, move[1]), content: '', kind: 'Move', started: true };
      targets.push(destination);
      file = destination;
    } else if (file.kind === 'Add' ? line.startsWith('+') :
      file.kind !== 'Delete' && (/^[ +\-]/.test(line) || /^@@(?: |$)/.test(line) || line === '*** End of File')) {
      file.started = true;
      if (line.startsWith('+')) file.content += line.slice(1) + '\n';
    } else {
      return [];
    }
  }
  return targets.map(({ tool, path, content }) => ({ tool, path, content }));
}

export function toolUses(file, meta, size) {
  const out = [];
  const rows = records(file, size);
  const completed = new Set();
  for (const row of rows) {
    const event = parse(row);
    const p = event?.payload;
    if (event?.type === 'event_msg' && p?.type === 'patch_apply_end' && p.success === true && p.status !== 'failed' && p.status !== 'declined' && typeof p.call_id === 'string') completed.add(p.call_id);
  }
  let cwd = meta.cwd;
  for (const [i, row] of rows.entries()) {
    const e = parse(row);
    const p = e?.payload;
    if (e?.type === 'turn_context' && typeof p?.cwd === 'string' && path.isAbsolute(p.cwd)) cwd = p.cwd;
    if (e?.type !== 'response_item' || !p) continue;
    if (p.type === 'custom_tool_call' && p.name === 'apply_patch' && completed.has(p.call_id) && !hasSecret(p.input)) {
      for (const t of patchTargets(p.input, cwd)) out.push([i + 1, t.tool, { file_path: t.path, content: t.content }]);
    }
    if (p.type === 'function_call') {
      const args = typeof p.arguments === 'string' ? parse(p.arguments) : null;
      if (!args || hasSecret(args)) continue;
      if (['shell_command', 'exec_command', 'shell', 'Bash'].includes(p.name)) {
        const command = p.name === 'exec_command' ? args.cmd ?? args.command : args.command;
        if (typeof command === 'string') out.push([i + 1, 'Bash', { ...args, command }]);
      }
      if (typeof p.name === 'string' && p.name.startsWith('mcp__')) out.push([i + 1, p.name, args]);
      if (p.name === 'apply_patch' && completed.has(p.call_id)) {
        const wd = typeof args.workdir === 'string' ? path.resolve(cwd, args.workdir) : cwd;
        for (const t of patchTargets(args.command, wd)) out.push([i + 1, t.tool, { file_path: t.path, content: t.content }]);
      }
    }
  }
  return out;
}

export function normalizeHook(input) {
  if (typeof input.session_id !== 'string' || !ID.test(input.session_id) || typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd)) return null;
  const sessionKey = keyFor(input.session_id);
  const args = input.tool_input;
  const workdir = args?.workdir ?? args?.cwd;
  const cwd = typeof workdir === 'string' ? path.resolve(input.cwd, workdir) : input.cwd;
  const response = input.tool_response;
  const result = response?.result && typeof response.result === 'object' ? response.result : response;
  const mcpStatus = typeof result?.isError === 'boolean' ? (result.isError ? 'failure' : 'success') :
    Array.isArray(result?.content) && result.content.every((b) => typeof b?.type === 'string') ? 'success' : null;
  return {
    ...input, host: 'codex', nativeSessionId: input.session_id, sessionKey, session_id: sessionKey, toolCwd: cwd,
    fileTargets: input.tool_name === 'apply_patch' ? patchTargets(args?.command, cwd) : undefined,
    mcpStatus, is_error: mcpStatus === 'failure',
  };
}
