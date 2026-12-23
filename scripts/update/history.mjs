// The files every earlier Shipyard version put into an app, so an update can tell the owner's changes from ours.
// They are kept in history.br: { versions: { "0.5.0": { "template/src/proxy.ts": 12, ... } }, texts: ["...", ...] },
// one text per different file, packed. make-history.mjs writes it.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ROOT } from '../lib/paths.mjs';

export const HISTORY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'history.br');
const BINARY = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|woff2?|ttf|otf|eot|pdf|zip|mp3|mp4)$/i;
const SKIP = new Set(['node_modules', '.next', '.git', '.vercel', '.shipyard', '.DS_Store', 'Thumbs.db']);

/** Only files that end up in an app: the template, and each module's files and database files. */
export const isTracked = (rel) => !BINARY.test(rel) && (rel.startsWith('template/') || /^modules\/[^/]+\/(?:files|migrations)\//.test(rel));

export async function loadHistory(file = HISTORY_FILE) {
  return JSON.parse(brotliDecompressSync(await readFile(file)).toString('utf8'));
}

export async function saveHistory(history, file = HISTORY_FILE) {
  const text = Buffer.from(JSON.stringify(history));
  await writeFile(file, brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: text.length } }));
}

/** Adds one version to the history. files: Map of path -> text. A version that is there already is replaced. */
export function addVersion(history, version, files) {
  const at = new Map(history.texts.map((t, i) => [t, i]));
  const list = {};
  for (const rel of [...files.keys()].sort()) {
    const text = files.get(rel);
    if (!at.has(text)) at.set(text, history.texts.push(text) - 1);
    list[rel] = at.get(text);
  }
  history.versions[version] = list;
  return history;
}

/** The files of this Shipyard, as they are on disk. */
export async function currentFiles(root = PLUGIN_ROOT) {
  const out = new Map();
  const walk = async (rel) => {
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile() && isTracked(child)) out.set(child, (await readFile(path.join(root, ...child.split('/')), 'utf8')).replace(/\r\n/g, '\n'));
    }
  };
  await walk('template');
  await walk('modules');
  return out;
}

/** Every different text a file has had, newest version first: [{ version, text }]. */
export function versionsOf(history, rel) {
  const out = [];
  let last;
  for (const [version, files] of Object.entries(history.versions).reverse()) {
    const i = files[rel];
    if (i !== undefined && i !== last) out.push({ version, text: history.texts[i] });
    last = i;
  }
  return out;
}
