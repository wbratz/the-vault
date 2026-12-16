import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireLock } from './lock.js';

export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function withDeliveryLock(file, fn) {
  const release = acquireLock(null, 'hook', { file: file + '.lock', waitSec: 5, pollSec: 0.015 });
  try {
    return fn();
  } finally {
    release();
  }
}

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/** Only bounded delivery descriptors are stored. Prompt and tool text never enter this ledger. */
export function recordDelivery(file, turn, labels) {
  if (!validTurn(turn) || !labels.length) return;
  const rows = read(file);
  const row = rows.find((r) => r.turn === turn);
  if (row) row.labels = [...new Set([...row.labels, ...labels])].slice(0, 32);
  else rows.push({ turn, labels: [...new Set(labels)].slice(0, 32) });
  writeAtomic(file, JSON.stringify(rows.slice(-12)));
}

const validTurn = (turn) => typeof turn === 'string' && /^[\w-]{1,128}$/.test(turn);

export function turnDelivery(file, turn) {
  if (!validTurn(turn)) return null;
  const rows = read(file);
  const row = rows.find((r) => r.turn === turn);
  if (!row) return null;
  writeAtomic(file, JSON.stringify(rows.filter((r) => r !== row)));
  return row.labels;
}
