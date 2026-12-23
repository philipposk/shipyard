// Does a private key reach the visitor's browser? Everything in the built browser files is public. This compares them
// with the real values in .env.local, so it needs no guess about what a key looks like, and it also looks at the shape
// of every NEXT_PUBLIC_ value, because that prefix publishes the value to everyone. Names are reported, never values.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PATTERNS } from '../../template/scripts/secret-scan.mjs';
import { request, joinUrl } from './util.mjs';

const PRIVATE_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|DATABASE_URL|DB_URL|_DSN|CREDENTIAL|WEBHOOK/;
const PUBLIC_NAME = /^NEXT_PUBLIC_|ANON|PUBLISHABLE|PUBLIC/;
// Made to be used in a browser, and limited to the owner's own address on Google's side.
const FINE_IN_BROWSER = new Set(['Google API key']);
const MAX_SCRIPTS = 60;

function isServiceRoleJwt(value) {
  try {
    return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'))?.role === 'service_role';
  } catch {
    return false;
  }
}

/** The kind of private key a value looks like, or null. */
export function secretShape(value) {
  const hit = PATTERNS.find(([kind, re]) => !FINE_IN_BROWSER.has(kind) && re.test(value));
  if (hit) return hit[0];
  return /^eyJ/.test(value) && isServiceRoleJwt(value) ? 'Supabase service_role key' : null;
}

/** [name, value] of the settings that must never be in a browser file. `env` is a Map. */
export function privateValues(env) {
  return [...env].filter(([name, value]) => typeof value === 'string' && value.length >= 12 && PRIVATE_NAME.test(name) && !PUBLIC_NAME.test(name));
}

/** NEXT_PUBLIC_ settings that hold a private key. Returns problem strings. */
export function publishedSecrets(env) {
  const hidden = new Map(privateValues(env).map(([name, value]) => [value, name]));
  const out = [];
  for (const [name, value] of env) {
    if (!name.startsWith('NEXT_PUBLIC_') || !value) continue;
    const kind = secretShape(value) ?? (hidden.has(value) ? `copy of ${hidden.get(value)}` : null);
    if (kind) out.push(`${name} holds a private key (${kind}). NEXT_PUBLIC_ publishes the value to every visitor. Rename it without that prefix, use it only on the server, and replace the key: count it as stolen`);
  }
  return out;
}

/** Names of the private settings (or kinds of key) found in one browser file. */
export function secretsInText(text, values) {
  const found = values.filter(([, value]) => text.includes(value)).map(([name]) => name);
  if (found.length === 0) {
    for (const [kind, re] of PATTERNS) if (!FINE_IN_BROWSER.has(kind) && kind !== 'Private key block' && re.test(text)) found.push(kind);
  }
  return found;
}

const problem = (where, names) => `${where} contains ${names.join(', ')}, so every visitor can read it. Move the code that uses it to the server and replace the key`;

async function walk(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (/\.(?:js|css|json|html|txt|map)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** The browser files of a build in this folder. Returns { files, problems }; files = 0 when there is no build. */
export async function scanBuild(appDir, env) {
  const values = privateValues(env);
  const files = await walk(path.join(appDir, '.next', 'static'));
  const problems = [];
  for (const file of files) {
    const names = secretsInText(await readFile(file, 'utf8').catch(() => ''), values);
    if (names.length) problems.push(problem(path.relative(appDir, file).split(path.sep).join('/'), names));
  }
  return { files: files.length, problems };
}

/** The pages and scripts the live site sends to a signed-out visitor. Returns { files, problems }. */
export async function scanLive(url, env, pages = ['/', '/sign-in']) {
  const values = privateValues(env);
  const origin = new URL(url).origin;
  const problems = [];
  const scripts = new Set();
  let files = 0;
  const read = async (address) => {
    const res = await request(address);
    if (res.status !== 200) return null;
    files++;
    const names = secretsInText(res.text, values);
    if (names.length) problems.push(problem(new URL(address).pathname, names));
    return res.text;
  };
  for (const page of pages) {
    const html = await read(joinUrl(url, page));
    for (const m of (html ?? '').matchAll(/["'\\](\/_next\/static\/[^"'\\\s?]+\.js)/g)) scripts.add(`${origin}${m[1]}`);
  }
  await Promise.all([...scripts].slice(0, MAX_SCRIPTS).map(read));
  return { files, problems };
}
