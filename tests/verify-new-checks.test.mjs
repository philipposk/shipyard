// The parts of verify that keep it honest: the offline checks on a fresh app with every look, keys in browser files,
// server keys under other names, the public list, the live version, and types and tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { check as hygiene, darkAccentText, unlabeledControls, openRedirects, rawHtml } from '../scripts/verify/hygiene.mjs';
import { check as design } from '../scripts/verify/design.mjs';
import { check as proxy, tooPublic, matcherGaps } from '../scripts/verify/proxy.mjs';
import { check as database } from '../scripts/verify/database.mjs';
import { check as version } from '../scripts/verify/version.mjs';
import { check as code, usefulLines } from '../scripts/verify/code.mjs';
import { check as lighthouse, judge } from '../scripts/verify/lighthouse.mjs';
import { publishedSecrets, scanBuild, scanLive } from '../scripts/verify/bundle.mjs';
import { opensPrivilegedClient, findServerKeyMisuse } from '../scripts/verify/server-key.mjs';
import { startFake, tempDir, removeDir, makeAppFromTemplate, TEMPLATE } from './verify-helpers.mjs';

const KEY = `${'sk-proj-'}${'Ab1'.repeat(14)}`;
const put = async (dir, rel, text) => {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await writeFile(path.join(dir, rel), text);
};
const temp = async (t) => {
  const dir = await tempDir();
  t.after(() => removeDir(dir));
  return dir;
};

// ---- a new app is green, whatever look it has ----
let home;
let applyDesign;
let presets;
before(async () => {
  home = await tempDir('shipyard-new-checks-home-');
  process.env.SHIPYARD_HOME = home;
  ({ applyDesign } = await import('../scripts/apply-design.mjs'));
  presets = await (await import('../scripts/design/presets.mjs')).listPresetIds();
});
after(() => removeDir(home));

test('a new app passes every offline check with every preset look, without a single warning about its design', async (t) => {
  const dir = await temp(t);
  await cp(TEMPLATE, dir, { recursive: true, filter: (f) => !/node_modules|\.next/.test(f) });
  await writeFile(path.join(dir, '.shipyard-app.json'), JSON.stringify({ slug: 'tea', name: 'Tea', layout: 'bottom-nav', modules: [] }));
  for (const rel of ['src/lib/supabase/cookies.ts', 'src/lib/constants.ts']) {
    const text = await readFile(path.join(dir, rel), 'utf8');
    await put(dir, rel, text.replaceAll('<APP_SLUG>', 'tea').replaceAll('<APP_NAME>', 'Tea Shop').replaceAll('<APP_LAYOUT>', 'bottom-nav'));
  }
  await writeFile(path.join(dir, 'public', 'og-image.png'), 'this app has its own share picture');
  const ctx = { appDir: dir, url: null, app: null, secrets: new Map() };
  for (const check of [proxy, database]) {
    const r = await check(ctx);
    assert.equal(r.ok && !r.skipped, true, JSON.stringify(r));
  }
  assert.ok(presets.length >= 8);
  for (const id of presets) {
    await applyDesign({ appDir: dir, preset: id, icons: false });
    for (const check of [hygiene, design]) {
      const r = await check(ctx);
      assert.equal(r.ok, true, `${id}: ${JSON.stringify(r.problems)}`);
      assert.deepEqual((r.warnings ?? []).filter((w) => !/script-src|package-lock\.json/.test(w)), [], id);
    }
  }
});

test('accent text is compared with the page only when it is on the page', () => {
  const css = (rule) => `:root { --accent: #123456; --accent-contrast: #ffffff; }\n.dark { --background: #0e1116; --accent: #223344; --accent-contrast: #0a0f1a; }\n${rule}`;
  assert.deepEqual(darkAccentText(css('.btn { background: var(--accent); color: var(--accent-contrast); }')), []);
  assert.deepEqual(darkAccentText(css('.x { color: var(--accent-contrast); }')), []);
  assert.deepEqual(darkAccentText(css('.link { color: var(--accent); }')).map((d) => d.token), ['accent']);
});

test('icon buttons are found behind an arrow function, a choice between icons and an apostrophe', () => {
  for (const src of [
    '<button onClick={() => setOpen(true)}><XIcon /></button>',
    '<p>Don\'t</p><button className="a" onClick={(e) => { if (a > b) go(e); }}><XIcon size={2} /></button>',
    '<button onClick={() => t()}>{open ? <Up /> : <Down />}</button>',
  ]) assert.equal(unlabeledControls(src).length, 1, src);
  for (const src of [
    '<button onClick={() => setOpen(true)}>Close</button>',
    '<button onClick={() => f()}>{busy ? <Spinner /> : "Save"}</button>',
    '<button onClick={() => f()}>{busy ? <Spinner /> : label}</button>',
    '<Link href="/x"><Icon /> {item.name}</Link>',
    '<button aria-label={open ? "Close" : "Open"} onClick={() => f()}><X /></button>',
  ]) assert.deepEqual(unlabeledControls(src), [], src);
});

test('redirects to an address from the link and raw HTML are found; safe ones are not', () => {
  assert.deepEqual(openRedirects('const to = req.nextUrl.searchParams.get("to");\nreturn NextResponse.redirect(to);'), [2]);
  assert.deepEqual(openRedirects('redirect(url.searchParams.get("next") ?? "/");'), [1]);
  assert.deepEqual(openRedirects('const n = safeNext(url.searchParams.get("next"), "/");\nredirect(n);\nredirect(new URL("/x", url));'), []);
  assert.deepEqual(rawHtml('<p dangerouslySetInnerHTML={{ __html: note.body }} />'), [1]);
  assert.deepEqual(rawHtml('<script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} /><script dangerouslySetInnerHTML={{ __html: JSON.stringify(data) }} />'), []);
});

// ---- keys ----

test('a private key under a NEXT_PUBLIC_ name is found, and only named', () => {
  const found = publishedSecrets(new Map([['NEXT_PUBLIC_OPENAI_API_KEY', KEY], ['NEXT_PUBLIC_SITE_URL', 'https://tea.example'], ['NEXT_PUBLIC_MAPS_KEY', `${'AIza'}${'x'.repeat(35)}`]]));
  assert.equal(found.length, 1);
  assert.match(found[0], /NEXT_PUBLIC_OPENAI_API_KEY holds a private key \(OpenAI API key\)/);
  assert.ok(!found[0].includes(KEY));
  assert.match(publishedSecrets(new Map([['MAIL_TOKEN', 'abcdefabcdef-1'], ['NEXT_PUBLIC_MAIL', 'abcdefabcdef-1']]))[0], /copy of MAIL_TOKEN/);
});

test('a private value in the built browser files, or in what the live site sends, is found', async (t) => {
  const dir = await temp(t);
  const env = new Map([['ODD_TOKEN', 'zz-very-odd-value-77'], ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-anon-anon-anon']]);
  assert.deepEqual(await scanBuild(dir, env), { files: 0, problems: [] });
  await put(dir, '.next/static/chunks/a.js', 'x="anon-anon-anon-anon"');
  assert.deepEqual((await scanBuild(dir, env)).problems, []);
  await put(dir, '.next/static/chunks/b.js', 'x="zz-very-odd-value-77"');
  assert.match((await scanBuild(dir, env)).problems.join(), /^\.next\/static\/chunks\/b\.js contains ODD_TOKEN/);
  const fake = await startFake({ scripts: { '/_next/static/chunks/c.js': `const k="${KEY}"` } });
  t.after(() => fake.close());
  const live = await scanLive(fake.url, env);
  assert.match(live.problems.join(), /^\/_next\/static\/chunks\/c\.js contains OpenAI API key/);
  assert.ok(!live.problems.join().includes(KEY));
});

test('the server key is found under any name, and one app can allow a file with a reason', async (t) => {
  const make = (key) => `import { createClient } from "@supabase/supabase-js";\n${key}`;
  assert.equal(opensPrivilegedClient(make('createClient(url, process.env.DB_ADMIN_KEY!, { db: { schema: "a" } });')), true);
  assert.equal(opensPrivilegedClient(make('const k = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;\ncreateClient(url, k);')), false);
  assert.equal(opensPrivilegedClient(make('createClient<Database>(url(1, 2), PUBLISHABLE_KEY);')), false);
  const dir = await temp(t);
  await makeAppFromTemplate(dir);
  await put(dir, 'src/app/api/all/route.ts', make('export const GET = () => createClient(u, process.env.SUPABASE_SECRET_KEY!).from("items");'));
  await put(dir, 'lib/digest.ts', 'export const k = process.env.SUPABASE_SERVICE_ROLE_KEY;');
  await put(dir, 'tests/x.test.ts', 'process.env.SUPABASE_SERVICE_ROLE_KEY = "x";');
  assert.deepEqual((await findServerKeyMisuse(dir)).files.sort(), ['lib/digest.ts', 'src/app/api/all/route.ts']);
  await put(dir, '.shipyard-verify.json', JSON.stringify({ serverKeyFiles: { 'lib/digest.ts': 'the nightly digest needs it', 'src/app/api/all/route.ts': 'x' } }));
  const r = await findServerKeyMisuse(dir);
  assert.deepEqual(r.files, ['src/app/api/all/route.ts'], 'an exception without a reason does not count');
  assert.deepEqual(r.allowed.map((a) => a.file), ['lib/digest.ts']);
});

// ---- the login gate ----

test('private pages and API routes on the public list are found', () => {
  const bad = tooPublic(['/api', '/admin', '/', '/api/all-items', '/settings/x', '/blog', '/api/auth/signup', '/api/health'], ['/api/health', '/api/auth']);
  assert.deepEqual(bad.map((b) => /^"([^"]*)"/.exec(b)[1]), ['/api', '/admin', '/', '/api/all-items', '/settings/x']);
});

test('a matcher that leaves out the API is found; the one in the template is fine', async () => {
  const src = await readFile(path.join(TEMPLATE, 'src/proxy.ts'), 'utf8');
  assert.deepEqual(matcherGaps(src), []);
  assert.deepEqual(matcherGaps(src.replace('"/api/:path*",', '').replace('/((?!_next/static', '/((?!api|_next/static')), ['/api/profile', '/api/any-route']);
  assert.deepEqual(matcherGaps('export const config = { matcher: ["/dashboard/:path*"] };'), []);
});

test('proxy: single quotes are read, and a shared login is allowed only when the app says so', async (t) => {
  const dir = await temp(t);
  await makeAppFromTemplate(dir);
  const ctx = { appDir: dir, app: null, secrets: new Map() };
  const file = path.join(dir, 'src/proxy.ts');
  await writeFile(file, (await readFile(file, 'utf8')).replace('matchesPrefix(pathname, "/api/health")', "matchesPrefix(pathname, '/api/health')"));
  assert.equal((await proxy(ctx)).ok, true, JSON.stringify(await proxy(ctx)));
  await put(dir, '.shipyard-verify.json', JSON.stringify({ sharedLogin: 'one sign-in for every app on example.com' }));
  assert.match((await proxy(ctx)).problems.join(), /cookies\.ts sets no cookie domain/);
  const cookies = path.join(dir, 'src/lib/supabase/cookies.ts');
  await writeFile(cookies, (await readFile(cookies, 'utf8')).replace('  path: "/",', '  path: "/",\n  domain: ".example.com",').replace('sb-fake-planner-auth', 'sb-family-auth'));
  const shared = await proxy(ctx);
  assert.equal(shared.ok, true, JSON.stringify(shared));
});

// ---- the version online, types and tests ----

test('version: the same commit passes; another commit, another app and unsaved changes fail', async (t) => {
  const dir = await temp(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal((await version({ appDir: dir, url: 'https://tea.example' })).skipped, true);
  git('init', '-q');
  await put(dir, 'a.txt', 'a');
  git('add', '-A');
  git('commit', '-qm', 'a');
  const head = git('rev-parse', 'HEAD');
  const at = (body, url = 'https://tea.example') => version({ appDir: dir, url, app: { slug: 'tea' }, fetch: async () => new Response(JSON.stringify({ ok: true, app: 'tea', ...body })) });
  assert.equal((await at({ commit: head })).skipped, undefined);
  assert.equal((await at({ commit: head })).ok, true);
  assert.match((await at({ commit: 'f'.repeat(40) })).problems[0], /The last deploy failed or has not run/);
  assert.match((await at({ app: 'other', commit: head })).problems[0], /belongs to "other"/);
  assert.match((await at({})).reason, /does not say which version/);
  assert.match((await at({}, 'http://localhost:3000')).reason, /your own computer/);
  await put(dir, 'b.txt', 'b');
  assert.match((await at({ commit: head })).problems[0], /1 changed file not saved to git \(b\.txt\)/);
});

test('code: a type error or a failing test fails; without the packages it is skipped', async (t) => {
  const dir = await temp(t);
  await put(dir, 'package.json', JSON.stringify({ scripts: { typecheck: 'x', test: 'y' } }));
  const ctx = (run) => ({ appDir: dir, secrets: new Map([['K', 'very-secret-value']]), run });
  assert.equal((await code(ctx())).skipped, true);
  await mkdir(path.join(dir, 'node_modules'));
  assert.equal((await code(ctx(async () => ({ code: 0, stdout: '', stderr: '' })))).ok, true);
  const bad = await code(ctx(async (cmd, args) => (args.at(-1) === 'typecheck' ? { code: 2, stdout: 'src/a.ts(1,2): error TS2322: Type very-secret-value\n', stderr: '' } : { code: 0, stdout: '', stderr: '' })));
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /^type check: src\/a\.ts\(1,2\): error TS2322/);
  assert.ok(!bad.problems[0].includes('very-secret-value'));
  assert.deepEqual(usefulLines('one\ntwo\n', 1), ['two']);
});

test('lighthouse: a page without scores, an error and a redirect are failures', async () => {
  assert.match(judge({ categories: {} }, { label: '/' }).problems.join(), /gave no performance score/);
  assert.match(judge({ runtimeError: { code: 'ERRORED_DOCUMENT_REQUEST', message: 'Status code: 500' }, categories: {} }, { label: '/' }).problems.join(), /could not be measured \(Status code: 500\)/);
  assert.match(judge({ finalDisplayedUrl: 'https://a.example/sign-in', categories: {} }, { label: '/x', page: 'https://a.example/x' }).problems.join(), /ended up on \/sign-in/);
  const r = await lighthouse({ url: 'https://a.example', run: async () => ({ code: 127, stdout: '', stderr: 'Command not found: npx' }) });
  assert.equal(r.skipped, true);
});
