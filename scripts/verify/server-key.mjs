// Helper for the `secrets` check: find code that uses the secret server key (the one that skips every
// privacy rule) outside the few files that are allowed to.
//
// The most common leak in apps built with AI is not a missing privacy rule. It is a route or server action
// that uses createSupabaseAdmin() and runs `select *` without filtering by user: the database rules are
// never consulted, so the route hands out everyone's rows. The database test cannot see that, so this reads the code.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { stripComments } from './util.mjs';
import { readAllow } from './allow.mjs';

/**
 * Files (relative to src/, with forward slashes) that may use the server key in every Shipyard app. A trailing /
 * means the whole folder. One app's own exception goes in that app's .shipyard-verify.json, never here.
 */
export const SERVER_KEY_ALLOWED = [
  'lib/admin.ts',
  'lib/auth/',
  'app/api/auth/signup/',
  'app/api/auth/forgot-password/',
  // Added by the payments and email-list modules. Each is the only place that module touches the database with the secret key.
  'lib/billing/store.ts',
  'lib/newsletter/store.ts',
  // Added by the errors module: the only file that reads and writes the error log.
  'lib/errors/store.ts',
  // Public uptime probe. One head-only read of profiles, no row returned. See app/api/health/route.ts.
  'app/api/health/route.ts',
];

// Supabase calls the same key "service_role" (old) or "secret" (new), so any name like that counts.
const USES_SERVER_KEY = /@\/lib\/admin\b|\blib\/admin["'`]|\bSUPABASE_\w*(?:SERVICE|SECRET)\w*|\b\w*SERVICE_ROLE\w*\b|\bcreateSupabaseAdmin\b|\bsb_secret_/;
const PUBLIC_KEY = /ANON|PUBLISHABLE/i;
const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
// Test files name the key without using it, and scripts/ run on the owner's machine: neither is part of the website.
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|e2e|scripts)\/|\.(?:test|spec)\.[a-z]+$/;
const SKIP_DIRS = new Set(['node_modules', 'out', 'build', 'dist', 'coverage', 'desktop', 'mobile']);

async function walk(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) await walk(path.join(dir, e.name), out);
    } else if (CODE_FILE.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

export const isAllowedForServerKey = (relativeToSrc) =>
  SERVER_KEY_ALLOWED.some((a) => (a.endsWith('/') ? relativeToSrc.startsWith(a) : relativeToSrc === a));

/** The arguments of a call whose "(" is at `open`, split on top-level commas. */
function callArguments(code, open) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      depth--;
      if (depth === 0) {
        args.push(code.slice(start, i).trim());
        return args;
      }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

/**
 * Does this code open a Supabase client with something other than the public key? The key can be stored under any
 * name (SUPABASE_SECRET_KEY, DB_KEY), so the rule is the other way round: only a name that says "anon" or
 * "publishable" is safe. A variable is followed to where it is set in the same file. Pure: exported for tests.
 */
export function opensPrivilegedClient(source) {
  const code = stripComments(source);
  if (!/@supabase\//.test(code)) return false;
  for (const m of code.matchAll(/\bcreate(?:Server|Browser)?Client\s*(?:<[^()]*>)?\s*\(/g)) {
    if (/\bfunction\s+$/.test(code.slice(0, m.index))) continue;
    const key = callArguments(code, m.index + m[0].length - 1)[1];
    if (!key || PUBLIC_KEY.test(key)) continue;
    const name = /^([A-Za-z_$][\w$]*)!?$/.exec(key)?.[1];
    if (name) {
      const set = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*(?::[^=;]+)?=\\s*([^;\\n]+)`).exec(code);
      if (set && PUBLIC_KEY.test(set[1])) continue;
    }
    return true;
  }
  return false;
}

/**
 * Files in the app that use the server key but are not allowed to, as paths relative to the app.
 * Returns { checked, files, allowed: [{ file, reason }] }: `allowed` are the app's own written exceptions.
 */
export async function findServerKeyMisuse(appDir) {
  if (!(await stat(path.join(appDir, 'src')).then((s) => s.isDirectory(), () => false))) return { checked: false, files: [], allowed: [] };
  const { serverKeyFiles } = await readAllow(appDir);
  const files = [];
  const allowed = [];
  for (const file of await walk(appDir)) {
    const rel = path.relative(appDir, file).split(path.sep).join('/');
    if (TEST_FILE.test(rel)) continue;
    if (rel.startsWith('src/') && isAllowedForServerKey(rel.slice(4))) continue;
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (!USES_SERVER_KEY.test(stripComments(text)) && !opensPrivilegedClient(text)) continue;
    if (serverKeyFiles.has(rel)) allowed.push({ file: rel, reason: serverKeyFiles.get(rel) });
    else files.push(rel);
  }
  return { checked: true, files, allowed };
}
