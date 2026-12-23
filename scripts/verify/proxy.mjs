// Check (no network): the sign-in gate (src/proxy.ts) is set up so sign-up and password reset work.
// Next 16 calls this file proxy.ts; the old name middleware.ts must not be used any more.
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { stripComments, readAppFile, pass, failed } from './util.mjs';
import { knownPublicApi, covers } from './api-routes.mjs';
import { readAllow, ALLOW_FILE } from './allow.mjs';

const exists = async (p) => stat(p).then(() => true, () => false);

async function firstExisting(candidates) {
  for (const p of candidates) if (await exists(p)) return p;
  return null;
}

/** Every route.* file below `dir`, as URL paths relative to the app's api/auth folder ("/signup", "/a/b"). */
async function routePaths(dir, prefix = '') {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      // (group) folders do not appear in the URL.
      const segment = /^\(.*\)$/.test(e.name) ? '' : `/${e.name}`;
      out.push(...(await routePaths(path.join(dir, e.name), prefix + segment)));
    } else if (/^route\.(?:ts|tsx|js|jsx|mjs)$/.test(e.name)) {
      out.push(prefix || '/');
    }
  }
  return out;
}

/** String literals inside `const NAME = [ ... ]`. Returns null if the list is not found. */
export function readStringList(code, listName) {
  const re = new RegExp(`\\b${listName}\\b\\s*(?::[^=]+)?=\\s*\\[([\\s\\S]*?)\\]`);
  const m = re.exec(code);
  if (!m) return null;
  return [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`$]*)`/g)].map((x) => x[1] ?? x[2] ?? x[3]);
}

// Pages that belong to one person or to admins. They must never be on the public list.
const PRIVATE_PAGES = ['/admin', '/settings', '/profile', '/items'];

/** Entries of PUBLIC_PREFIXES that open more than they should. Pure: exported for tests. */
export function tooPublic(prefixes, allowedApi) {
  const out = [];
  for (const raw of prefixes) {
    const p = raw.replace(/\/+$/, '');
    if (p === '') out.push(`"${raw}" is in PUBLIC_PREFIXES, which makes every page public. Remove it: the home page is already public`);
    else if (PRIVATE_PAGES.some((x) => covers(x, p) || covers(p, x))) out.push(`"${raw}" is in PUBLIC_PREFIXES, so people who are not signed in can open it. Remove it`);
    else if ((p === '/api' || p.startsWith('/api/')) && !allowedApi.some((a) => covers(a, p))) {
      out.push(`"${raw}" is in PUBLIC_PREFIXES, so anyone can call it without signing in. Remove it. If it really is public, write it with a reason under "publicApi" in ${ALLOW_FILE}`);
    }
  }
  return out;
}

/**
 * Private paths that the `matcher` in proxy.ts leaves out, so the login gate never runs for them. Only the
 * "everything except" pattern of the template can be read this way; other patterns return []. Pure: exported for tests.
 */
export function matcherGaps(code) {
  const at = code.search(/\bmatcher\s*:/);
  if (at === -1) return [];
  const patterns = [...code.slice(at).matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)]
    .map((m) => (m[1] ?? m[2]).replace(/\\\\/g, '\\')).filter((x) => x.startsWith('/'));
  if (!patterns.some((x) => x.includes('(?!'))) return [];
  const res = [];
  for (const x of patterns) {
    try { res.push(new RegExp(`^${x.replace(/\/:\w+\*/g, '(?:/.*)?').replace(/\/:\w+/g, '/[^/]+')}$`)); } catch { return []; }
  }
  return ['/api/profile', '/api/any-route', '/admin/health', '/settings'].filter((p) => !res.some((re) => re.test(p)));
}

export async function check(ctx) {
  const name = 'proxy';
  const details = [];
  const problems = [];
  const srcDir = (await exists(path.join(ctx.appDir, 'src'))) ? path.join(ctx.appDir, 'src') : ctx.appDir;

  // 1. The file exists under the right name.
  const proxyPath = await firstExisting([path.join(srcDir, 'proxy.ts'), path.join(srcDir, 'proxy.js')]);
  const oldPath = await firstExisting([path.join(srcDir, 'middleware.ts'), path.join(srcDir, 'middleware.js')]);
  if (oldPath) problems.push(`${path.basename(oldPath)} still exists. Next 16 uses proxy.ts; having both stops the app from building. Delete ${path.basename(oldPath)}`);
  if (!proxyPath) {
    problems.push('src/proxy.ts is missing, so nothing protects private pages or refreshes logins');
    return failed(name, 'sign-in gate is missing', problems);
  }
  const code = stripComments(await readFile(proxyPath, 'utf8'));

  // 2. It exports `proxy` (Next only runs a function with this name or a default export).
  const exportsProxy =
    /export\s+(?:async\s+)?function\s+proxy\b/.test(code) ||
    /export\s+(?:const|let|var)\s+proxy\b/.test(code) ||
    /export\s*\{[^}]*\bproxy\b[^}]*\}/.test(code) ||
    /export\s+default\b/.test(code);
  if (!exportsProxy) problems.push('proxy.ts does not export a function called proxy');
  else details.push('proxy.ts exports proxy');

  // 3. Every sign-in route is public.
  const authDir = (await exists(path.join(srcDir, 'app', 'api', 'auth')))
    ? path.join(srcDir, 'app', 'api', 'auth')
    : path.join(ctx.appDir, 'app', 'api', 'auth');
  const routes = (await routePaths(authDir)).map((r) => `/api/auth${r === '/' ? '' : r}`);
  const publicList = readStringList(code, 'PUBLIC_PREFIXES');
  if (routes.length > 0) {
    if (!publicList) {
      problems.push('proxy.ts has no PUBLIC_PREFIXES list, so signed-out visitors cannot reach the sign-up and password routes');
    } else {
      const uncovered = routes.filter((r) => !publicList.some((p) => covers(p, r)));
      for (const r of uncovered) problems.push(`${r} is not in PUBLIC_PREFIXES in proxy.ts, so signed-out visitors get a 401 or a redirect there`);
      if (uncovered.length === 0) details.push(`${routes.length} sign-in route${routes.length === 1 ? '' : 's'} (${routes.map((r) => r.replace('/api/auth/', '')).join(', ')}) are public`);
    }
  } else {
    details.push('no routes under api/auth to check');
  }

  // 3b. Nothing private is public, and the gate runs for every private path.
  const allow = await readAllow(ctx.appDir);
  const open = [...tooPublic(publicList ?? [], [...(await knownPublicApi()), ...allow.publicApi.keys()]), ...tooPublic(readStringList(code, 'BEARER_API_PREFIXES')?.filter((p) => !p.startsWith('/api/') || p === '/api/') ?? [], [])];
  problems.push(...open);
  const gaps = matcherGaps(code);
  for (const g of gaps) problems.push(`the matcher in proxy.ts leaves out ${g}, so nothing checks the login there. Only static files may be left out`);
  if (publicList && open.length === 0 && gaps.length === 0) details.push('no private page or API route is on the public list');

  // 4. The login cookie name is set in one place and used everywhere.
  const cookiesPath = await firstExisting([
    path.join(srcDir, 'lib', 'supabase', 'cookies.ts'),
    path.join(srcDir, 'lib', 'supabase', 'cookies.js'),
  ]);
  if (!cookiesPath) {
    problems.push('src/lib/supabase/cookies.ts is missing, so the login cookie is not defined');
  } else {
    const cookieCode = stripComments(await readFile(cookiesPath, 'utf8'));
    const nameMatch = /AUTH_COOKIE_NAME\s*=\s*["'`]([^"'`]+)["'`]/.exec(cookieCode);
    const cookieName = nameMatch?.[1];
    if (!cookieName) {
      problems.push('cookies.ts has no AUTH_COOKIE_NAME');
    } else {
      const slug = (await readAppFile(ctx.appDir))?.slug ?? ctx.app?.slug;
      const sharedLogin = allow.sharedLogin; // the owner chose one sign-in for several apps on one domain
      if (/[<>]/.test(cookieName)) problems.push(`the login cookie name "${cookieName}" still has a setup placeholder in it`);
      else if (!/^sb-.+-auth$/.test(cookieName)) problems.push(`the login cookie name "${cookieName}" should look like sb-<app>-auth`);
      else if (slug && !sharedLogin && cookieName !== `sb-${slug}-auth`) problems.push(`the login cookie name is "${cookieName}" but should be "sb-${slug}-auth" so apps do not share logins. If one sign-in for several apps is what you want, write the reason under "sharedLogin" in ${ALLOW_FILE}`);
      else details.push(`login cookie is ${cookieName}`);

      const hasDomain = /\bdomain\s*:/.test(cookieCode);
      if (hasDomain && !sharedLogin) problems.push(`cookies.ts sets a cookie domain, which shares the login with other apps on the same site. If that is what you want, write the reason under "sharedLogin" in ${ALLOW_FILE}`);
      if (!hasDomain && sharedLogin) problems.push(`${ALLOW_FILE} says this app shares its sign-in with other apps, but cookies.ts sets no cookie domain, so people have to sign in again in each app (see new-app references/shared-sign-in.md)`);
    }

    // Every Supabase client must use the shared cookie options, or sign-in "works" but the next page forgets you.
    const toCheck = [proxyPath];
    for (const f of ['client.ts', 'server.ts']) {
      const p = path.join(path.dirname(cookiesPath), f);
      if (await exists(p)) toCheck.push(p);
    }
    for (const file of toCheck) {
      const text = stripComments(await readFile(file, 'utf8'));
      const makesClient = /\bcreate(?:Server|Browser)Client\s*\(/.test(text);
      if (makesClient && !/\bauthCookieOptions\b/.test(text)) {
        problems.push(`${path.relative(ctx.appDir, file).split(path.sep).join('/')} creates a Supabase client without authCookieOptions (the cookie names would not match)`);
      }
      const literal = /["'`](sb-[^"'`\s]+-auth)["'`]/.exec(text);
      if (literal && cookieName && literal[1] !== cookieName) {
        problems.push(`${path.relative(ctx.appDir, file).split(path.sep).join('/')} uses its own cookie name "${literal[1]}" instead of the one in cookies.ts`);
      }
    }
    if (!problems.some((p) => p.includes('authCookieOptions') || p.includes('its own cookie name'))) {
      details.push('proxy and Supabase clients share one cookie setting');
    }
  }

  // 5. A stuck database must fail in a few seconds, and /api/health must be able to say so
  // without waiting on sign-in. See skills/ops/references/db-outage.md.
  const libDir = path.join(srcDir, 'lib', 'supabase');
  const authFetchPath = path.join(libDir, 'auth-fetch.mjs');
  if (!(await exists(authFetchPath))) {
    problems.push('src/lib/supabase/auth-fetch.mjs is missing, so a stuck database can leave sign-in spinning with no error');
  } else {
    const authFetch = stripComments(await readFile(authFetchPath, 'utf8'));
    if (!authFetch.includes('AUTH_TIMEOUT_MESSAGE') || !authFetch.includes('/storage/v1/')) {
      problems.push('auth-fetch.mjs must time out sign-in and must not time out storage uploads');
    }
    const clientPath = path.join(libDir, 'client.ts');
    const serverPath = path.join(libDir, 'server.ts');
    const clientCode = await exists(clientPath) ? stripComments(await readFile(clientPath, 'utf8')) : '';
    const serverCode = await exists(serverPath) ? stripComments(await readFile(serverPath, 'utf8')) : '';
    if (!clientCode.includes('authTimeoutFetch(')) problems.push('the browser Supabase client does not use authTimeoutFetch, so sign-in can wait forever');
    if (!serverCode.includes('authRequestFetch(')) problems.push('the server Supabase client does not use authRequestFetch, so a server sign-in check can wait forever');
    if (!code.includes('gateFetch(') || !code.includes('AUTH_DEADLINE_MS')) {
      problems.push('proxy.ts does not limit how long it waits for Supabase (gateFetch and AUTH_DEADLINE_MS)');
    }
    if (!/matchesPrefix\(\s*pathname\s*,\s*["'`]\/api\/health["'`]\s*,?\s*\)/.test(code)) {
      problems.push('proxy.ts calls Supabase before /api/health can answer, so a stuck database hides the outage');
    }
  }
  if (!publicList?.includes('/api/health')) {
    problems.push('/api/health is not in PUBLIC_PREFIXES, so the uptime check is asked to sign in');
  }
  const healthPath = path.join(srcDir, 'app', 'api', 'health', 'route.ts');
  if (!(await exists(healthPath))) {
    problems.push('src/app/api/health/route.ts is missing');
  } else {
    const health = stripComments(await readFile(healthPath, 'utf8'));
    if (/head:\s*true/.test(health)) {
      problems.push('/api/health asks the database with head: true, and that says ok even when the table is missing. Use .select("id").limit(1) without head');
    }
    if (!/\.limit\(\s*1\s*\)|head:\s*true/.test(health) || !/AbortSignal\.timeout/.test(health) || !/status:\s*503/.test(health)) {
      problems.push('/api/health must read one row with a 5 second limit and answer 503 when that fails. Answering 200 without asking the database hides an outage');
    }
  }
  const signInDir = path.join(srcDir, 'app', 'sign-in');
  if (await exists(path.join(signInDir, 'page.tsx'))) {
    // The form may sit next to the page (sign-in-form.tsx) or inside it (apps made before 0.12).
    const files = (await readdir(signInDir)).filter((f) => f.endsWith('.tsx'));
    const signIn = stripComments((await Promise.all(files.map((f) => readFile(path.join(signInDir, f), 'utf8')))).join('\n'));
    if (!signIn.includes('AUTH_TIMEOUT_MESSAGE')) {
      problems.push('the sign-in page does not show AUTH_TIMEOUT_MESSAGE, so a stuck sign-in keeps spinning');
    }
  }

  if (problems.length > 0) return failed(name, `${problems.length} problem${problems.length === 1 ? '' : 's'} in the sign-in gate`, problems, { details });
  return pass(name, 'sign-in gate looks right', details);
}
