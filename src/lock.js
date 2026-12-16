import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const LOCK_FILE = 'cadence.lock';
const STALE_MS = 6 * 3600 * 1000;

/** Another cadence run holds the lock. The holder (pid, label, start) is in the message. A caller that sees this should exit 0. */
export class CadenceBusy extends Error {
  /** @param {string} holder */
  constructor(holder) {
    super(holder || 'another cadence run is in progress');
    this.name = 'CadenceBusy';
    this.holder = holder;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, but not ours to signal
  }
}

// Link a complete record atomically where possible. Exclusive creation is portable but
// leaves a short window in which another process can see an empty or partial record.
function publish(candidate, file, text) {
  try {
    fs.linkSync(candidate, file);
  } catch (e) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(e.code)) throw e;
    fs.writeFileSync(file, text, { flag: 'wx' });
  }
}

/**
 * Take the vault-wide cadence lock. Two runs at once (a scheduled fire and an in-session catch-up) would
 * interleave the log and double the model spend, so a second entry stops. Node has no flock, so the lock is a
 * file created with O_EXCL. A crashed holder must not wedge the schedule: a lock whose process is gone, or that
 * is older than six hours, is stolen.
 * @param {string} root
 * @param {string} label
 * @param {{waitSec?: number, pollSec?: number, now?: number | (() => number)}} [opts]
 * @returns {() => void} release
 */
export function acquireLock(root, label, { waitSec = 0, pollSec = 5, now, file: lockFile } = {}) {
  const file = lockFile || path.join(root, '.the-vault', LOCK_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clock = () => (typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now());
  const deadline = Date.now() + waitSec * 1000;
  const mine = `pid=${process.pid} label=${label} since=${new Date(clock()).toISOString()}\n`;

  for (;;) {
    const candidate = file + '.' + randomUUID();
    try {
      fs.writeFileSync(candidate, mine, { flag: 'wx' });
      publish(candidate, file, mine);
      return () => {
        try {
          if (fs.readFileSync(file, 'utf8') === mine) fs.unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(candidate, { force: true });
    }
    let text = '';
    let mtime = clock();
    try {
      text = fs.readFileSync(file, 'utf8').trim();
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between our attempt and the read: try again
    }
    const pid = Number((/pid=(\d+)/.exec(text) || [])[1]);
    const old = clock() - mtime > STALE_MS;
    const incomplete = (!Number.isInteger(pid) || !text.includes(' since=')) && clock() - mtime < 5000;
    if (old || (!incomplete && !alive(pid))) {
      // Steal by renaming to a name only we use, then check what we took. unlink() would let two waiters both
      // judge the same stale lock, and the second delete a lock the first had just created.
      const taken = `${file}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
      try {
        fs.renameSync(file, taken);
        let got = '';
        try {
          got = fs.readFileSync(taken, 'utf8').trim();
        } catch {
          /* gone */
        }
        if (got === text) {
          fs.unlinkSync(taken);
        } else {
          // We took a live lock someone else had just made: put it back if the slot is still free.
          try {
            publish(taken, file, got + '\n');
          } catch {
            /* slot reused: the other holder keeps going; the lock file is advisory */
          }
          fs.rmSync(taken, { force: true });
        }
      } catch {
        /* someone else stole it first */
      }
      continue;
    }
    if (Date.now() >= deadline) throw new CadenceBusy(text);
    sleepSync(Math.min(pollSec * 1000, Math.max(1, deadline - Date.now())));
  }
}
