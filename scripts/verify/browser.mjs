// Check: the home page opens in a real phone-sized browser, light and dark, with real content, no errors and no
// sideways scroll. Then a throwaway user signs in through the app's own form and opens every page in its menu.
// Uses the app's own Playwright (npm install in the app). Takes two screenshots into .shipyard/screens/.
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { joinUrl, resolveAppName, stripComments, pass, failed, skip } from './util.mjs';
import { createSupabase, supabaseFromEnv, randomPassword, randomTestEmail, withCleanup } from './supabase.mjs';
import { sharedProjectGate } from './shared-guard.mjs';

const VIEWPORT = { width: 390, height: 844 };
const NAV_TIMEOUT_MS = 30_000;
const SHOW_MAX = 5;
/** Longest one visit or one journey may take. A page stuck in an endless loop never answers on its own. */
const VISIT_LIMIT_MS = 90_000;
const MIN_TEXT = 20;
const MAX_MENU_PAGES = 8;

/** `promise`, or an error after `ms`. */
export function withLimit(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${Math.round(ms / 1000)} seconds (the page may be stuck in an endless loop)`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function loadPlaywright(appDir) {
  try {
    const req = createRequire(path.join(appDir, 'package.json'));
    // Only the app's own copy: one Node finds through NODE_PATH or a global folder is not part of the app.
    const rel = path.relative(realpathSync(appDir), realpathSync(req.resolve('playwright')));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const mod = req('playwright');
    return mod?.chromium ? mod : null;
  } catch {
    return null;
  }
}

const shortUrl = (u) => {
  try {
    const x = new URL(u);
    return x.pathname === '/' ? '/' : x.pathname;
  } catch {
    return 'a request';
  }
};

async function visit(browser, url, scheme, shotPath) {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: scheme });
  // The app keeps its own theme choice in localStorage ("theme": light | dark | system) and its
  // no-flash script reads it before paint. The OS colour scheme alone is ignored when that choice is
  // "light" (the default), so set the choice itself, or the "dark" pass would just be light again.
  await context.addInitScript((t) => {
    try { window.localStorage.setItem('theme', t); } catch {}
  }, scheme);
  const page = await context.newPage();
  const errors = [];
  const bad = [];
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // A failed download is reported by the response listener below, with the address.
    if (/^Failed to load resource/.test(text)) return;
    errors.push(text.replace(/\s+/g, ' ').slice(0, 140));
  });
  page.on('pageerror', (e) => errors.push(String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 140)));
  page.on('response', (r) => {
    const status = r.status();
    const pathname = shortUrl(r.url());
    if (status >= 400 && pathname !== '/favicon.ico') bad.push(`${status} ${pathname}`);
  });
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? '';
    if (/ERR_ABORTED/.test(why)) return; // the browser cancelled it on purpose (for example a prefetch)
    bad.push(`failed ${shortUrl(r.url())}`);
  });

  let navError = null;
  try {
    await page.goto(joinUrl(url, '/'), { waitUntil: 'networkidle', timeout: NAV_TIMEOUT_MS });
  } catch (err) {
    // networkidle never settling is not a bug in the app; an unreachable page is.
    try {
      await page.goto(joinUrl(url, '/'), { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    } catch {
      navError = String(err?.message ?? 'page did not load').split('\n')[0].slice(0, 140);
    }
  }

  let scroll = null;
  if (!navError) {
    scroll = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      theme: document.documentElement.getAttribute('data-theme'),
      text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 20000),
      title: document.title,
      headings: [...document.querySelectorAll('h1,h2')].filter((h) => h.offsetParent !== null && h.textContent.trim()).length,
    }));
    await page.screenshot({ path: shotPath });
  }
  await context.close();
  return { errors, bad, scroll, navError };
}

/** What is wrong with the content of a page that did load, or null. `appName` may be null. Pure: exported for tests. */
export function emptyPage(page, appName) {
  if ((page.text ?? '').length < MIN_TEXT) return 'the home page is empty: it loads, but shows no text';
  if (!page.headings) return 'the home page has no visible heading';
  const all = `${page.text} ${page.title ?? ''}`.toLowerCase();
  if (appName && !all.includes(appName.toLowerCase())) return `the home page does not mention the app's name ("${appName}")`;
  return null;
}

/** The pages in the app's menu (`NAV_ITEMS` in src/lib/nav.ts). Pure: exported for tests. */
export function menuPages(navSource) {
  const list = /\bNAV_ITEMS\b[^=]*=\s*\[([\s\S]*?)\]\s*;?/.exec(stripComments(navSource))?.[1] ?? '';
  return [...list.matchAll(/\bhref\s*:\s*["'`](\/[^"'`]*)["'`]/g)].map((m) => m[1]).slice(0, MAX_MENU_PAGES);
}

/** Sign in through the form as `user` and open every menu page. Returns { problems, details }. */
async function signedInJourney(browser, ctx, user) {
  const problems = [];
  const details = [];
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  let errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 140)));
  const onSignIn = () => /^\/sign-in\/?$/.test(new URL(page.url()).pathname);

  await page.goto(joinUrl(ctx.url, '/sign-in'), { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
  const email = page.locator('input[type="email"]').first();
  const password = page.locator('input[type="password"]').first();
  if ((await email.count()) === 0 || (await password.count()) === 0) {
    return { problems: ['the sign-in page has no form with an email and a password'], details };
  }
  // The form works only after the page's code has started, which on a slow phone is a moment after it shows.
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await email.fill(user.email);
  await password.fill(user.password);
  await password.press('Enter');
  await page.waitForURL((u) => !/^\/sign-in\/?$/.test(u.pathname), { timeout: NAV_TIMEOUT_MS }).catch(() => {});
  if (onSignIn()) return { problems: ['a person with the right password cannot sign in: the form stays on the sign-in page'], details };
  details.push('the sign-in form signs a test user in');

  const nav = await readFile(path.join(ctx.appDir, 'src', 'lib', 'nav.ts'), 'utf8').catch(() => '');
  const pages = menuPages(nav);
  let good = 0;
  for (const p of pages) {
    errors = [];
    const res = await page.goto(joinUrl(ctx.url, p), { waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch(() => null);
    await page.waitForTimeout(500);
    if (!res) problems.push(`${p}: the page did not load for a signed-in person`);
    else if (res.status() >= 400) problems.push(`${p}: answers ${res.status()} for a signed-in person`);
    else if (onSignIn()) problems.push(`${p}: sends a signed-in person back to the sign-in page`);
    else if (errors.length > 0) problems.push(`${p}: breaks for a signed-in person (${errors[0]})`);
    else good++;
  }
  if (pages.length > 0 && good === pages.length) details.push(`all ${good} menu pages open for a signed-in person`);
  await context.close();
  return { problems, details };
}

/** Make a throwaway user, run the journey, remove the user. Returns { problems, details, warnings }. */
async function trySignedIn(browser, ctx) {
  const env = supabaseFromEnv(ctx.secrets);
  if (!env.ok) return { problems: [], details: [], warnings: [`the sign-in form was not tried: ${env.reason}`] };
  const gate = await sharedProjectGate(ctx, env, 'browser');
  // A wrong schema is reported by the auth and isolation checks; here it only means the form can not be tried.
  if (gate.stop) return { problems: [], details: [], warnings: [`the sign-in form was not tried: ${gate.stop.reason ?? gate.stop.summary}`] };
  const sb = createSupabase(env);
  const user = { email: randomTestEmail(), password: randomPassword(), id: null };
  const problems = [];
  let result = { problems: [], details: [] };
  await withCleanup(async () => {
    try {
      const made = await sb.createUser(user.email, user.password);
      if (!made.ok) {
        problems.push(`could not create a test user (${sb.redact(made.error)})`);
        return;
      }
      user.id = made.id;
      // Skip the "finish your profile" step, so the menu pages open. The row may not exist yet in a shared project.
      const done = { onboarding_complete: true, display_name: 'Test user' };
      const as = { server: true };
      const patched = await sb.rest('profiles', { method: 'PATCH', query: `id=eq.${user.id}`, body: done, as, prefer: 'return=representation' });
      if (patched.ok && patched.rows.length === 0) await sb.rest('profiles', { method: 'POST', body: { id: user.id, ...done }, as, prefer: 'return=minimal' });
      result = await withLimit(signedInJourney(browser, ctx, user), VISIT_LIMIT_MS, 'signing in');
    } catch (err) {
      problems.push(`signing in stopped early: ${sb.redact(String(err?.message ?? '').split('\n')[0]).split(user.password).join('***').slice(0, 160)}`);
    }
  }, async () => {
    if (!user.id) return;
    const gone = await sb.deleteUser(user.id).catch(() => ({ ok: false }));
    if (!gone.ok) problems.push(`test user ${user.email} was NOT deleted. Remove it in Supabase > Authentication > Users`);
  });
  return { problems: [...problems, ...result.problems], details: result.details, warnings: gate.warnings };
}

export async function check(ctx) {
  const name = 'browser';
  if (!ctx.url) return skip(name, 'no web address given (pass --url, or deploy first)');
  const playwright = loadPlaywright(ctx.appDir);
  if (!playwright) return skip(name, 'Playwright is not installed in the app (run npm install in the app folder)');

  const screensDir = path.join(ctx.appDir, '.shipyard', 'screens');
  await mkdir(screensDir, { recursive: true });

  const missingBuild = (err) => /Executable doesn't exist|playwright install/i.test(String(err?.message));
  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (err) {
    if (!missingBuild(err) && !/browserType\.launch/i.test(String(err?.message))) {
      return failed(name, 'could not start the browser', [String(err?.message ?? '').split('\n')[0].slice(0, 160)]);
    }
    // The bundled Chromium is missing or too old for this Playwright: try the Google Chrome already installed.
    try {
      browser = await playwright.chromium.launch({ headless: true, channel: 'chrome' });
    } catch {
      return skip(name, 'no browser is available (run: npx playwright install chromium, or install Google Chrome)');
    }
  }

  const details = [];
  const problems = [];
  const screens = [];
  const warnings = [];
  const appName = await resolveAppName(ctx);
  const visitLimit = ctx.visitLimitMs ?? VISIT_LIMIT_MS;
  try {
    for (const scheme of ['light', 'dark']) {
      const file = path.join(screensDir, `home-${scheme}.png`);
      const r = await withLimit(visit(browser, ctx.url, scheme, file), visitLimit, `${scheme}: the home page`);
      if (r.navError) {
        problems.push(`${scheme}: the home page did not load (${r.navError})`);
        continue;
      }
      screens.push(path.relative(ctx.appDir, file).split(path.sep).join('/'));
      const empty = emptyPage(r.scroll, appName);
      if (empty) problems.push(`${scheme}: ${empty}`);
      if (r.scroll.theme && r.scroll.theme !== scheme) {
        problems.push(`${scheme}: the page stayed in ${r.scroll.theme} mode, so ${scheme} mode was not really shown (check the theme script in src/app/layout.tsx)`);
      }
      if (r.scroll.scrollWidth > r.scroll.innerWidth + 1) {
        problems.push(`${scheme}: the page scrolls sideways on a phone (content is ${r.scroll.scrollWidth}px wide, the screen is ${r.scroll.innerWidth}px)`);
      }
      for (const e of r.errors.slice(0, SHOW_MAX)) problems.push(`${scheme}: error in the browser console: ${e}`);
      for (const b of r.bad.slice(0, SHOW_MAX)) problems.push(`${scheme}: a request failed: ${b}`);
      const hidden = Math.max(0, r.errors.length - SHOW_MAX) + Math.max(0, r.bad.length - SHOW_MAX);
      if (hidden > 0) problems.push(`${scheme}: ${hidden} more errors not shown`);
      if (r.errors.length === 0 && r.bad.length === 0 && r.scroll.scrollWidth <= r.scroll.innerWidth + 1) {
        details.push(`${scheme}: loads cleanly, fits a 390px phone screen`);
      }
    }
    const inside = await trySignedIn(browser, ctx);
    problems.push(...inside.problems);
    details.push(...inside.details);
    warnings.push(...inside.warnings);
  } catch (err) {
    problems.push(`the browser stopped early: ${String(err?.message ?? '').split('\n')[0].slice(0, 140)}`);
  } finally {
    await withLimit(browser.close(), 10_000, 'closing the browser').catch(() => {});
  }
  if (screens.length > 0) details.push(`screenshots: ${screens.join(', ')}`);

  if (problems.length > 0) return failed(name, `${problems.length} problem${problems.length === 1 ? '' : 's'} in the browser`, problems, { details, screens, warnings });
  return pass(name, 'home page looks fine in light and dark on a phone', details, { screens, warnings });
}
