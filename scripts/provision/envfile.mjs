// Edit a .env-style file without disturbing the lines we don't own.
import { readFile } from 'node:fs/promises';
import { atomicWrite } from './common.mjs';
import { withLock } from '../lib/lock.mjs';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Characters that never need quotes in a .env file.
const PLAIN_VALUE = /^[A-Za-z0-9_./:@+=,-]*$/;

/** Format a value for a .env line. Quotes it when it holds spaces, #, $ or similar. */
export function formatEnvValue(value) {
  const v = String(value);
  if (/[\r\n\0]/.test(v)) throw new Error('A value with a line break can not be stored in a .env file.');
  if (PLAIN_VALUE.test(v)) return v;
  if (v.includes("'")) throw new Error('A value with a single quote can not be stored in a .env file.');
  return `'${v}'`;
}

const START = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/**
 * The entries of a .env file: { name, from, to, value }, `from` and `to` being line numbers.
 * A quoted value may run over several lines (a private key), and the lines inside it are not entries.
 * A quote that is never closed belongs to its own line only, as dotenv reads it.
 */
export function envEntries(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = START.exec(lines[i]);
    if (!m) continue;
    const entry = { name: m[1], from: i, to: i, value: m[2].trim() };
    const q = /^["'`]/.exec(m[2])?.[0];
    const closes = (s) => {
      for (let k = 0; k < s.length; k++) {
        if (s[k] === '\\') k++;
        else if (s[k] === q) return true;
      }
      return false;
    };
    if (q && !closes(m[2].slice(1))) {
      const end = lines.findIndex((l, k) => k > i && closes(l));
      if (end !== -1) entry.to = end;
      else entry.open = true;
    }
    out.push(entry);
    i = entry.to;
  }
  return out;
}

/**
 * The names in a .env file and whether each has a value. Safe to print: a piece of a key that merely looks like
 * `name=` (base64 ends in =) is left out, also when the quotes around it are missing or never closed.
 */
export function envNames(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const found = new Map();
  let open = false;
  let pem = false;
  let at = 0;
  for (const e of envEntries(lines)) {
    for (; at < e.from; at++) {
      if (/-----BEGIN /.test(lines[at])) pem = true;
      if (/-----END /.test(lines[at])) pem = false;
    }
    at = e.to + 1;
    const plainName = /^[A-Z][A-Z0-9_]*$/.test(e.name) && e.name.length < 60;
    const piece = pem || (/^[A-Za-z0-9]+={1,2}$/.test(lines[e.from].trim()) && !plainName);
    if (piece || (open && !plainName)) continue;
    if (e.open) open = true;
    const block = lines.slice(e.from, e.to + 1).join('\n');
    if (/-----BEGIN /.test(block) && !/-----END /.test(block)) pem = true;
    found.set(e.name, e.value !== '' && e.value !== '""' && e.value !== "''");
  }
  return [...found].map(([name, set]) => ({ name, set }));
}

/**
 * Return `text` with these KEY=value pairs set. Existing lines for other keys,
 * comments and blank lines stay exactly as they were. A key that already exists
 * is changed in place (the last one wins, like dotenv); a new key is added at the end.
 */
export function mergeEnv(text, updates) {
  const source = String(text ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source === '' ? [] : source.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  for (const [key, value] of Object.entries(updates)) {
    if (!KEY_RE.test(key)) throw new Error(`"${key}" is not a valid variable name.`);
    const line = `${key}=${formatEnvValue(value)}`;
    const same = envEntries(lines).filter((e) => e.name === key);
    const last = same.pop();
    if (!last) lines.push(line);
    else {
      lines.splice(last.from, last.to - last.from + 1, line);
      // Older copies of the same name go, so no program reads the old value.
      for (const e of same.reverse()) lines.splice(e.from, e.to - e.from + 1);
    }
  }
  return lines.length === 0 ? '' : `${lines.join(eol)}${eol}`;
}

/** File text, or '' when it doesn't exist yet. */
export async function readEnvText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/** Set pairs in a .env file (created with mode 600 when new). Returns the names that were set. */
export async function updateEnvFile(file, updates) {
  await withLock(file, async () => atomicWrite(file, mergeEnv(await readEnvText(file), updates), 0o600));
  return Object.keys(updates);
}
