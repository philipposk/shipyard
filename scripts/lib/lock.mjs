// One writer at a time for a file that is read, changed and written back. Agents do run scripts side by side,
// and without this the last one to write silently drops what the others saved.
import { mkdir, open, readFile, rm, stat, utimes } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const STALE_MS = 15_000; // a script that died while holding the lock
const WAIT_MS = 20_000;

const ageOf = (f) => stat(f).then((s) => Date.now() - s.mtimeMs, () => 0);

/** Make the lock file with our mark in it. True = ours, false = someone has it. Throws when the folder cannot hold a lock. */
async function take(lock, mark) {
  let h;
  try {
    h = await open(lock, 'wx', 0o600);
  } catch (err) {
    // EPERM, EACCES and EBUSY: Windows, while another script is just deleting its lock.
    if (err.code === 'EEXIST' || (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code))) return false;
    throw err;
  }
  try {
    await h.writeFile(mark);
  } catch (err) {
    await h.close();
    await rm(lock, { force: true }).catch(() => {});
    throw err;
  }
  await h.close();
  return true;
}

/** Remove a lock whose owner died. One script at a time does this and looks again first, so a fresh lock is never removed. */
async function clearStale(lock, staleMs) {
  const broom = `${lock}.stale`;
  if (!(await take(broom, '').catch(() => false))) {
    if ((await ageOf(broom)) > staleMs) await rm(broom, { force: true }).catch(() => {});
    return;
  }
  try {
    if ((await ageOf(lock)) > staleMs) await rm(lock, { force: true }).catch(() => {});
  } finally {
    await rm(broom, { force: true }).catch(() => {});
  }
}

/**
 * Run fn while holding the lock for `file`. The lock lives in the temp folder, so nothing extra shows up next to the file
 * (it does go there when the temp folder cannot be used). Without the lock fn does not run: this throws instead.
 */
export async function withLock(file, fn, { staleMs = STALE_MS, waitMs = WAIT_MS, tmp = os.tmpdir() } = {}) {
  const id = createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 24);
  const mark = randomBytes(16).toString('hex');
  let lock = path.join(tmp, `shipyard-${id}.lock`);
  const beside = `${path.resolve(file)}.lock`;
  const end = Date.now() + waitMs;
  for (;;) {
    let ours;
    try {
      ours = await take(lock, mark);
    } catch (err) {
      if (lock === beside) throw err;
      lock = beside;
      await mkdir(path.dirname(beside), { recursive: true });
      continue;
    }
    if (ours) break;
    if ((await ageOf(lock)) > staleMs) await clearStale(lock, staleMs);
    if (Date.now() > end) throw new Error(`Another script is still saving ${path.basename(file)}. Nothing was changed. Try again in a minute.`);
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
  }
  // A slow save stays fresh, so nobody takes it for a dead one.
  const beat = setInterval(() => utimes(lock, new Date(), new Date()).catch(() => {}), Math.max(20, staleMs / 3));
  beat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    if ((await readFile(lock, 'utf8').catch(() => '')) === mark) await rm(lock, { force: true }).catch(() => {});
  }
}
