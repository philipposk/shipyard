// One writer at a time for a file that is read, changed and written back. Agents do run scripts side by side,
// and without this the last one to write silently drops what the others saved.
import { open, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const STALE_MS = 15_000; // a script that died while holding the lock
const WAIT_MS = 20_000;

/** Run fn while holding the lock for `file`. The lock lives in the temp folder, so nothing extra shows up next to the file. */
export async function withLock(file, fn, { staleMs = STALE_MS, waitMs = WAIT_MS } = {}) {
  const id = createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 24);
  const lock = path.join(os.tmpdir(), `shipyard-${id}.lock`);
  const end = Date.now() + waitMs;
  let held = false;
  while (!held) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      held = true;
    } catch (err) {
      // EPERM, EACCES and EBUSY: Windows, while another script is just deleting its lock.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) break; // no usable temp folder: saving matters more
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > staleMs) await rm(lock, { force: true }).catch(() => {});
      if (Date.now() > end) break;
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
    }
  }
  try {
    return await fn();
  } finally {
    if (held) await rm(lock, { force: true }).catch(() => {});
  }
}
