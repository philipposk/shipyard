// Rename a finished temp file over the real one. On Windows a rename fails for a moment (EPERM, EBUSY, EACCES)
// while another write to the same file, a virus scanner or the search indexer has it open, so try again briefly.
import { rename as fsRename } from 'node:fs/promises';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

export async function replaceFile(tmp, target, { rename = fsRename, tries = 10, platform = process.platform } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await rename(tmp, target);
    } catch (err) {
      if (platform !== 'win32' || !BUSY.has(err?.code) || i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 10 * i));
    }
  }
}
