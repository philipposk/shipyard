// Check (no network): problems found across real 6x7 apps in Oct 2026 that the other checks miss.
//   1. Links and buttons with no accessible name (icon-only, or text hidden at phone size). Lighthouse "link-name"/"button-name".
//   2. The app is still marked private (noindex) although it has public pages. Reported as a warning, not a failure:
//      private can be on purpose, but the owner must say so.
//   3. CI that cannot pass: `uses: ./local-action` that does not exist, `npm ci` with no package-lock.json,
//      a package-lock.json out of step with package.json, or workspace packages tests import from dist/ without a build step first.
//   4. Sign-in API routes that crash when Supabase env vars are missing (`process.env.X!`) instead of answering cleanly.
//   5. Pages that lock zoom, an SPA rewrite that serves index.html as /robots.txt, no meta description,
//      and an accent colour used as text that is unreadable on the dark background.
//   6. Search and launch (warnings): no robots or sitemap, no canonical/metadataBase, a hard-coded noindex on the root layout or
//      home page outside the private switch, a shared Supabase app whose auth cookie has no domain, images in public/ without a source log.
//   7. Builds that need secrets or break on Vercel (warnings): SDK clients (Stripe, OpenAI, Resend...) built at module top level,
//      more than 12 functions in a root api/ folder (Vercel Hobby limit), and extensionless relative imports there in an ESM package.
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { openingTags } from '../../template/scripts/design-check.mjs';
import { stripComments, stripCssComments, pass, failed } from './util.mjs';

// A path in a message, written with / on every system (Windows' path.relative gives backslashes).
const shown = (from, to) => path.relative(from, to).split(path.sep).join('/');

const exists = async (p) => stat(p).then(() => true, () => false);
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'out', '.vercel']);

async function walk(dir, test, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, test, out);
    else if (test(e.name)) out.push(p);
  }
  return out;
}

const isHidden = (attrs) => /\bclassName\s*=/.test(attrs) && /(?:^|[\s"'`:{])hidden(?=$|[\s"'`}])/.test(attrs.slice(attrs.search(/\bclassName\s*=/)));

/**
 * What is left of the content of a link or button for someone who cannot see it: text and `{expressions}`. Icons,
 * and elements hidden at some screen size, name nothing. "labelled" when a child brings its own name.
 */
function spokenContent(inner) {
  const tags = openingTags(inner, ['[A-Za-z][\\w.]*']);
  if (tags.some((t) => /aria-label\s*=|\balt\s*=\s*["'{][^"'}]/.test(t.attrs))) return 'labelled';
  let out = '';
  let at = 0;
  for (const t of tags) {
    if (t.index < at) continue;
    out += inner.slice(at, t.index);
    at = t.end;
    if (!t.selfClosing && isHidden(t.attrs)) {
      const close = inner.indexOf(`</${t.name}>`, t.end);
      if (close >= 0) at = close + t.name.length + 3;
    }
  }
  out += inner.slice(at);
  return out.replace(/<\/[A-Za-z][\w.]*\s*>/g, '\u0000')
    // `{open ? <Up /> : <Down />}` leaves only a condition: that is a choice between icons, not a name.
    .replace(/\{[^{}]*?(?:\?|&&)([^{}]*)\}/g, (all, rest) => (/["'`][^"'`]*\w|\b(?!null\b|undefined\b|false\b|true\b)[A-Za-z_$]/.test(rest) ? all : ''))
    .replace(/\u0000|\{\s*["'`]\s*["'`]\s*\}|[<>/]/g, '').trim();
}

/** Links/buttons in JSX source with no accessible name. Returns [{ line, snippet }]. Pure: exported for tests. */
export function unlabeledControls(source) {
  const code = stripComments(source);
  const out = [];
  for (const t of openingTags(code, ['Link', 'a', 'button'])) {
    if (/\baria-label(?:ledby)?\s*=|\btitle\s*=|\{\s*\.\.\./.test(t.attrs)) continue;
    const end = t.selfClosing ? t.end : code.indexOf(`</${t.name}>`, t.end);
    if (end < 0) continue;
    if (t.selfClosing || !spokenContent(code.slice(t.end, end))) out.push({ index: t.index, snippet: code.slice(t.index, t.end) });
  }
  return out.map((o) => ({ line: code.slice(0, o.index).split('\n').length, snippet: o.snippet.replace(/\s+/g, ' ').slice(0, 90) }));
}

/** package-lock.json root deps must equal package.json deps. Returns problem strings. Pure: exported for tests. */
export function lockDrift(pkg, lock) {
  const root = lock?.packages?.[''];
  if (!root) return [];
  const problems = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const want = pkg[field] ?? {};
    const have = root[field] ?? {};
    for (const [name, spec] of Object.entries(want)) {
      if (have[name] !== spec) problems.push(`${name} ${spec} is in package.json ${field} but the lock file has ${have[name] ?? 'nothing'}`);
    }
    for (const name of Object.keys(have)) if (!(name in want)) problems.push(`${name} is in the lock file but not in package.json ${field}`);
  }
  return problems;
}

/** package.json scripts that run `next lint`, which Next 16 removed. Pure: exported for tests. */
export function nextLintScripts(pkg) {
  const spec = String(pkg?.dependencies?.next ?? pkg?.devDependencies?.next ?? '');
  const major = Number(/(\d+)/.exec(spec)?.[1]);
  if (!(major >= 16) && spec !== 'latest') return [];
  return Object.entries(pkg?.scripts ?? {}).filter(([, cmd]) => /\bnext\s+lint\b/.test(String(cmd))).map(([name]) => name);
}

/**
 * Does CI type-check? `next build` type-checks every .ts file, tests included, but `node --test` only strips the
 * types, so CI that runs the tests and neither a type check nor a build lets a typo through to the deploy build.
 * `texts`: the workflow files; `pkg`: package.json, whose test or pretest script may type-check already.
 * Returns { tests, typed }. Pure: exported for tests.
 */
export function ciTypeCheck(texts, pkg = null) {
  // Only the commands CI runs count: a step named "Typecheck (tsc)" that runs `npm test` type-checks nothing.
  const all = texts.flatMap((t) => runCommands(t)).join('\n');
  const typeCheck = /\btsc\b|\bnpm run (?:typecheck|type-check|check-types|types)\b|\bnpm run build\b|\bnext build\b/;
  // Exactly `npm test` / `npm run test`: npm runs `pretest` for that script only, not for `test:unit`.
  const npmTest = /(?:^|[\s;&|(])npm (?:run )?test(?=$|[\s;&|)])/m.test(all);
  const viaNpmTest = npmTest && [pkg?.scripts?.test, pkg?.scripts?.pretest].some((cmd) => typeCheck.test(String(cmd ?? '')));
  return {
    tests: /\bnpm (?:run )?test\b|\bnode\s+--test\b|\bnpx\s+(?:vitest|jest)\b|\bnpm run test:/.test(all),
    typed: typeCheck.test(all) || viaNpmTest,
  };
}

/** The shell commands of a workflow's `run:` steps (one line, or a `|` / `>` block), comments removed. Pure. */
export function runCommands(yaml) {
  const lines = String(yaml).split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const value = m[3].trim();
    if (/^[|>][+-]?\d*\s*(#.*)?$/.test(value)) {
      const keyIndent = m[1].length + (m[2] ? m[2].length : 0);
      const block = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() && l.length - l.trimStart().length <= keyIndent) break;
        block.push(l);
        i = j;
      }
      out.push(stripYamlComments(block.join('\n')));
    } else {
      out.push(stripYamlComments(value.replace(/^(['"])(.*)\1$/, '$2')));
    }
  }
  return out;
}
const stripYamlComments = (text) => String(text).split('\n').map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n');

/** Viewport settings that stop pinch-zoom (WCAG 1.4.4, Lighthouse meta-viewport). Pure: exported for tests. */
export function zoomLock(source) {
  const code = stripComments(source);
  return /maximumScale\s*:\s*1(?:\.0)?\b|userScalable\s*:\s*false|user-scalable\s*=\s*(?:no|0)\b|maximum-scale\s*=\s*1(?:\.0)?\b/.test(code);
}

const hexLum = (h) => {
  let x = h.replace('#', '');
  if (x.length === 3) x = [...x].map((c) => c + c).join('');
  const c = [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
export const contrast = (a, b) => { const [x, y] = [hexLum(a), hexLum(b)].sort((p, q) => p - q); return (y + 0.05) / (x + 0.05); };

const DARK_BLOCK = /(?:\.dark|\[data-theme=["']?dark["']?\]|@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[^{]*)\s*\{([^}]*)\}/g;
const varsIn = (body) => Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

/** `color: var(--accent)` where the dark theme's accent (often unchanged from light) fails 4.5:1 on the dark background.
 *  Returns [{ token, ratio, fg, bg }]. Pure: exported for tests. */
export function darkAccentText(css) {
  const code = stripCssComments(css);
  const root = Object.assign({}, ...[...code.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => varsIn(m[1])));
  const dark = Object.assign({}, ...[...code.matchAll(DARK_BLOCK)].map((m) => varsIn(m[1])));
  if (!Object.keys(dark).length) return [];
  const bgName = ['background', 'bg', 'surface', 'card'].find((n) => /^#[0-9a-f]{3,6}$/i.test(dark[n] ?? ''));
  if (!bgName) return [];
  const used = new Set();
  for (const rule of code.matchAll(/\{([^{}]*)\}/g)) {
    // A rule that sets its own background (an accent button) does not show this text on the page background.
    if (/(?:^|[;\s])background(?:-color)?\s*:\s*(?!transparent|none|inherit)/.test(rule[1])) continue;
    for (const m of rule[1].matchAll(/(?:^|[;\s])color\s*:\s*var\(--(accent[\w-]*|primary[\w-]*|brand[\w-]*)\)/g)) used.add(m[1]);
  }
  const out = [];
  for (const token of used) {
    // The text colour for on top of the accent, whatever it is called: never meant for the page background.
    if (/(?:^|-)(?:contrast|foreground|fg|on|ink)(?:-|$)/.test(token)) continue;
    const fg = dark[token] ?? root[token];
    if (!/^#[0-9a-f]{3,6}$/i.test(fg ?? '')) continue;
    const ratio = contrast(fg, dark[bgName]);
    if (ratio < 4.5) out.push({ token, ratio: Math.round(ratio * 100) / 100, fg, bg: dark[bgName] });
  }
  return out;
}

const SDK_CTOR = /\bnew\s+(Stripe|OpenAI|Anthropic|Groq|Resend|Replicate)\s*\(|\b(createClient)\s*\(\s*process\.env\.(?!NEXT_PUBLIC_)/g;

/** SDK clients built at module top level. `next build` loads every route, so a preview or CI build without that key fails.
 *  Returns [{ line, what }]. Pure: exported for tests. */
export function eagerClients(source) {
  const code = stripComments(source);
  const out = [];
  for (const m of code.matchAll(SDK_CTOR)) {
    const before = code.slice(0, m.index);
    const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
    if (depth <= 0) out.push({ line: before.split('\n').length, what: m[1] ?? m[2] });
  }
  return out;
}

/** Redirects to an address taken straight from the link: a stranger's link then leads through this app to a trap.
 *  Returns line numbers. Pure: exported for tests. */
export function openRedirects(source) {
  const code = stripComments(source);
  const lineAt = (i) => code.slice(0, i).split('\n').length;
  const fromLink = String.raw`(?:searchParams\.get|url\.searchParams\.get|nextUrl\.searchParams\.get)\(`;
  const names = [...code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(\\w+)\\s*=(?!\\s*safeNext)\\s*[\\w.()\\s]*?${fromLink}`, 'g'))].map((m) => m[1]);
  const out = [];
  for (const m of code.matchAll(/\b(?:redirect|permanentRedirect)\s*\(([^;\n]*)/g)) {
    if (/safeNext\(/.test(m[1])) continue;
    if (new RegExp(fromLink).test(m[1]) || names.some((n) => new RegExp(`^\\s*(?:new URL\\(\\s*)?${n}\\b`).test(m[1]))) out.push(lineAt(m.index));
  }
  return out;
}

/** HTML put on the page as it is, from something other than a fixed text. Returns line numbers. Pure: exported for tests. */
export function rawHtml(source) {
  const code = stripComments(source);
  // A name given to a piece of text in this same file, or imported in capitals, is the developer's own.
  const ownText = (name) => /^[A-Z][A-Z0-9_]*$/.test(name) || (/^\w+$/.test(name) && new RegExp(`\\bconst\\s+${name}\\s*=\\s*(?:["'\`]|JSON\\.stringify)`).test(code));
  return [...code.matchAll(/dangerouslySetInnerHTML\s*=\s*\{\{\s*__html\s*:\s*([^}]*)/g)]
    .filter((m) => !/^\s*(?:["'`][^$]*$|JSON\.stringify\(|sanitize\w*\(|DOMPurify\.)/.test(m[1]) && !ownText(m[1].trim())).map((m) => code.slice(0, m.index).split('\n').length);
}

/** Paths (relative to api/, forward slashes) that Vercel deploys as separate functions. Files or folders starting with _ are not. Pure. */
export function vercelApiFunctions(relPaths) {
  return relPaths.filter((p) => /\.(m?js|cjs|ts|mts)$/.test(p) && !/\.(test|spec|d)\.[^.]+$/.test(p) && !p.split('/').some((seg) => seg.startsWith('_')));
}

/** Relative imports with no file extension. Node's ESM loader (Vercel functions in a "type": "module" package) cannot resolve them. Pure. */
export function extensionlessImports(source) {
  // Type-only imports are erased by the compiler, so they never reach Node.
  const code = stripComments(source).replace(/^\s*(?:import|export)\s+type\b[^;]*?from\s*['"][^'"]+['"];?/gm, '');
  const re = /\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
  return [...code.matchAll(re)].map((m) => m[1] ?? m[2]).filter((spec) => !/\.(m?js|cjs|json|node)$/.test(spec));
}

async function readJson(p) {
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; }
}

export async function check(ctx) {
  const name = 'hygiene';
  const problems = [];
  const details = [];
  const warnings = [];
  const dir = ctx.appDir;
  const srcDir = (await exists(path.join(dir, 'src'))) ? path.join(dir, 'src') : dir;

  // 1. Accessible names.
  const files = await walk(srcDir, (n) => /\.(tsx|jsx)$/.test(n) && !/\.test\./.test(n));
  let bad = 0;
  for (const f of files) {
    for (const u of unlabeledControls(await readFile(f, 'utf8'))) {
      bad++;
      if (bad <= 10) problems.push(`${shown(dir, f)}:${u.line} ${u.snippet} has no name a screen reader can read (text hidden at some sizes counts as none). Add aria-label`);
    }
  }
  // 1b. ARIA roles that promise a widget the markup does not deliver (Lighthouse aria-required-children).
  for (const f of files) {
    const code = stripComments(await readFile(f, 'utf8'));
    const lists = (code.match(/role\s*=\s*["']tablist["']/g) ?? []).length;
    const tabs = (code.match(/role\s*=\s*["']tab["']/g) ?? []).length;
    if (lists && !tabs) problems.push(`${shown(dir, f)} has role="tablist" but no role="tab" children. Use real tabs (tab, tabpanel, aria-selected, arrow keys) or drop the role and use plain buttons with aria-pressed`);
    const menus = (code.match(/role\s*=\s*["']menu["']/g) ?? []).length;
    if (menus && !/role\s*=\s*["']menuitem/.test(code)) problems.push(`${shown(dir, f)} has role="menu" but no role="menuitem" children. Drop the role or add the items`);
  }
  if (bad > 10) problems.push(`...and ${bad - 10} more links or buttons without a name`);
  if (!bad) details.push(`${files.length} component files: every link and button has a name`);

  // 1c. Animations of properties the browser cannot hand to the GPU (Lighthouse non-composited-animations). Warning.
  const styles = await walk(srcDir, (n) => /\.(css|scss)$/.test(n));
  const SLOW = /\b(border(?:-[a-z]+)*|width|height|top|left|right|bottom|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|box-shadow|background-color|color|filter)\b/;
  for (const f of styles) {
    const css = stripCssComments(await readFile(f, 'utf8'));
    for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?\})\s*\}/g)) {
      const props = [...m[2].matchAll(/([a-z-]+)\s*:/g)].map((x) => x[1]).filter((p) => SLOW.test(p) && p !== 'transform' && p !== 'opacity');
      if (props.length) warnings.push(`${shown(dir, f)} @keyframes ${m[1]} animates ${[...new Set(props)].join(', ')}. Animate transform and opacity only (e.g. a scaled pseudo-element instead of border)`);
    }
  }

  // 1d. Content-Security-Policy with script-src (Lighthouse csp-xss). Warning.
  const nextConfig = await readFile(path.join(dir, 'next.config.ts'), 'utf8').catch(() => readFile(path.join(dir, 'next.config.mjs'), 'utf8').catch(() => ''));
  const proxyCode = await readFile(path.join(srcDir, 'proxy.ts'), 'utf8').catch(() => '');
  if (nextConfig && !/script-src/.test(nextConfig + proxyCode)) warnings.push('No Content-Security-Policy with script-src (Lighthouse csp-xss). Add one with a per-request nonce in src/proxy.ts');

  // 2. Private marker.
  const env = await readFile(path.join(dir, '.env.local'), 'utf8').catch(() => '');
  for (const marker of ['.6x7-private', '.shipyard-private']) {
    if (await exists(path.join(dir, marker))) warnings.push(`${marker} is present, so every page is noindex and the sitemap is empty. Keep it only if the owner said the app is private; delete it to go public`);
  }
  if (/^NEXT_PUBLIC_SITE_PRIVATE\s*=\s*"?true/m.test(env)) warnings.push('NEXT_PUBLIC_SITE_PRIVATE=true: search engines skip every page. Confirm with the owner that this is wanted');

  // 3. CI.
  const wfDir = path.join(dir, '.github', 'workflows');
  const workflows = await walk(wfDir, (n) => /\.ya?ml$/.test(n));
  const pkg = await readJson(path.join(dir, 'package.json'));
  const hasLock = await exists(path.join(dir, 'package-lock.json'));
  for (const wf of workflows) {
    const text = await readFile(wf, 'utf8');
    const rel = shown(dir, wf);
    for (const [, local] of text.matchAll(/uses:\s*['"]?(\.\/[^\s'"#]+)/g)) {
      if (!(await exists(path.join(dir, local)))) problems.push(`${rel} uses ${local}, which does not exist in the repo, so the job fails before it starts`);
    }
    if (/\bnpm ci\b/.test(text) && !hasLock && pkg) warnings.push(`${rel} runs npm ci but there is no package-lock.json. Run npm install and commit the lock file`);
    const ws = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages;
    if (ws?.length && /\bnpm (?:run )?test\b/.test(text)) {
      const testAt = text.search(/\bnpm (?:run )?test\b/);
      const buildBefore = /\bnpm run build\b|turbo (?:run )?build|--workspaces|-ws\b/.test(text.slice(0, testAt));
      const needsBuild = [];
      for (const pattern of ws) {
        const base = path.join(dir, pattern.replace(/\/\*.*$/, ''));
        const dirs = pattern.includes('*') ? (await readdir(base, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => path.join(base, e.name)) : [base];
        for (const d of dirs) {
          const p = await readJson(path.join(d, 'package.json'));
          if (p?.scripts?.build && /dist\//.test(JSON.stringify([p.main, p.module, p.exports, p.types]))) needsBuild.push(p.name ?? path.basename(d));
        }
      }
      if (needsBuild.length && !buildBefore) problems.push(`${rel} runs the tests before building the workspace packages ${needsBuild.join(', ')}, whose code lives in dist/. Add "npm run build --workspaces --if-present" before the tests`);
    }
  }
  if (hasLock && pkg) {
    const drift = lockDrift(pkg, await readJson(path.join(dir, 'package-lock.json')));
    if (drift.length) problems.push(`package-lock.json is out of step with package.json, so npm ci fails in CI: ${drift.slice(0, 3).join('; ')}. Run npm install and commit the lock file`);
  }
  for (const name of nextLintScripts(pkg)) problems.push(`package.json script "${name}" runs next lint, which Next 16 removed, so it fails. Run ESLint directly ("${name}": "eslint .")`);
  if (workflows.length && (await exists(path.join(dir, 'tsconfig.json')))) {
    const ci = ciTypeCheck(await Promise.all(workflows.map((wf) => readFile(wf, 'utf8'))), pkg);
    if (ci.tests && !ci.typed) problems.push('CI runs the tests but never type-checks. next build type-checks every .ts file, tests included, while the test runner only strips the types, so a typo passes CI and breaks the production build. Add a "npm run typecheck" step (tsc --noEmit) before the tests');
  }
  // The template comes with a workflow that runs the tests. Without one, nothing stops a broken change.
  if (!workflows.length && (await exists(path.join(dir, '.shipyard-app.json')))) warnings.push('There is no .github/workflows folder, so nobody runs the tests when the code changes. Copy test.yml back from the Shipyard template');
  else if (workflows.length && !(await Promise.all(workflows.map((wf) => readFile(wf, 'utf8')))).some((t) => ciTypeCheck([t], pkg).tests)) warnings.push('No workflow in .github/workflows runs the tests, so a broken change can go online');
  if (workflows.length) details.push(`${workflows.length} workflow file(s) checked`);

  // 4. Sign-in routes and missing env.
  const authRoutes = await walk(path.join(srcDir, 'app', 'api', 'auth'), (n) => /^route\.(ts|js|mjs)$/.test(n));
  for (const f of authRoutes) {
    const code = stripComments(await readFile(f, 'utf8'));
    if (/process\.env\.\w+!/.test(code)) problems.push(`${shown(dir, f)} reads env vars with "!", so it throws a 500 when they are not set (preview, CI). Check them and answer cleanly (no user, or 503 with a message)`);
  }

  // 5. Zoom, robots.txt, description, accent text in dark mode.
  const pageFiles = [
    ...(await walk(path.join(srcDir, 'app'), (n) => /^layout\.(tsx|jsx|ts|js)$/.test(n))),
    ...(await walk(dir, (n) => n === 'index.html')).filter((f) => !f.includes(`${path.sep}public${path.sep}`)),
  ];
  for (const f of pageFiles) {
    const code = await readFile(f, 'utf8');
    if (zoomLock(code)) problems.push(`${shown(dir, f)} stops pinch-zoom (maximumScale 1 / user-scalable=no). Remove it: people with low vision must be able to zoom (Lighthouse meta-viewport)`);
  }
  const rootLayout = pageFiles.find((f) => path.relative(srcDir, f) === path.join('app', 'layout.tsx'));
  if (rootLayout) {
    const code = stripComments(await readFile(rootLayout, 'utf8'));
    if (/export\s+const\s+metadata/.test(code) && !/\bdescription\s*:/.test(code) && !/generateMetadata/.test(code)) problems.push(`${shown(dir, rootLayout)} metadata has no description, so search results show random page text (Lighthouse meta-description)`);
  }
  for (const f of pageFiles.filter((p) => p.endsWith('index.html'))) {
    const html = await readFile(f, 'utf8');
    if (/<head/i.test(html) && !/<meta\s+[^>]*name=["']description["']/i.test(html)) problems.push(`${shown(dir, f)} has no <meta name="description">, so search results show random page text (Lighthouse meta-description)`);
  }
  const vercel = await readJson(path.join(dir, 'vercel.json'));
  const catchAll = (vercel?.rewrites ?? []).some((r) => /index\.html$/.test(r.destination ?? '') && /^\/\(\.\*\)$|^\/:path\*$|^\/\(\(\?!/.test(r.source ?? ''));
  if (catchAll) {
    const publics = [path.join(dir, 'public'), ...(await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name)).map((e) => path.join(dir, e.name, 'public'))];
    let found = false;
    for (const p of publics) if (await exists(path.join(p, 'robots.txt'))) found = true;
    if (!found) problems.push('vercel.json rewrites every path to index.html and there is no public/robots.txt, so /robots.txt returns the app page and search engines read it as invalid (Lighthouse robots-txt). Add public/robots.txt');
  }
  for (const f of styles) {
    for (const d of darkAccentText(await readFile(f, 'utf8'))) problems.push(`${shown(dir, f)} uses color: var(--${d.token}) as text but in dark mode ${d.fg} on ${d.bg} is only ${d.ratio}:1. Add a lighter --${d.token}-text for dark (e.g. color-mix toward the text colour) and use it for text`);
  }

  // 6. Search and launch.
  const appDir = path.join(srcDir, 'app');
  const isPrivate = (await exists(path.join(dir, '.shipyard-private'))) || (await exists(path.join(dir, '.6x7-private'))) || /^NEXT_PUBLIC_SITE_PRIVATE\s*=\s*"?true/m.test(env);
  const anyOf = async (list) => { for (const p of list) if (await exists(p)) return true; return false; };
  if (await exists(appDir)) {
    const pub = path.join(dir, 'public');
    if (!(await anyOf(['robots.ts', 'robots.js', 'robots.txt'].map((n) => path.join(appDir, n)).concat(path.join(pub, 'robots.txt'))))) warnings.push('No robots (src/app/robots.ts or public/robots.txt). Allow public pages, disallow /api, /admin, /settings, and point to the sitemap');
    if (!isPrivate && !(await anyOf(['sitemap.ts', 'sitemap.js', 'sitemap.xml'].map((n) => path.join(appDir, n)).concat(path.join(pub, 'sitemap.xml'))))) warnings.push('No sitemap (src/app/sitemap.ts). List the real public pages so search engines find them');
    if (rootLayout) {
      const code = stripComments(await readFile(rootLayout, 'utf8'));
      if (!/metadataBase|canonical/.test(code)) warnings.push(`${shown(dir, rootLayout)} sets no metadataBase or canonical, so share images get relative URLs and duplicate addresses compete. Set metadataBase from the lowercase site URL and alternates.canonical per page`);
    }
    if (!isPrivate) {
      // Only the root layout and home page: admin, auth, reset-password and preview pages are noindex on purpose.
      const roots = (await readdir(appDir).catch(() => [])).filter((n) => /^(layout|page)\.(tsx|jsx|ts|js)$/.test(n)).map((n) => path.join(appDir, n));
      for (const f of roots) {
        const code = stripComments(await readFile(f, 'utf8'));
        if (/\bindex\s*:\s*false|["']noindex/.test(code) && !/SITE_PRIVATE|isPrivate/.test(code)) warnings.push(`${shown(dir, f)} hard-codes noindex for the whole site or home page although the app is not marked private. Remove it at launch, or use the private switch (a noindex left on from beta keeps it out of Google)`);
      }
    }
  }
  const IMG = /\.(jpe?g|png|webp|gif|avif)$/i;
  const images = (await walk(path.join(dir, 'public'), (n) => IMG.test(n))).filter((f) => !/(^|[\\/])(icon|apple-touch|favicon|og-image|logo)[^\\/]*$/i.test(f));
  if (images.length && !(await anyOf(['IMAGE-SOURCES.md', 'docs/image-sources.md', 'image-sources.md'].map((n) => path.join(dir, n))))) warnings.push(`${images.length} image(s) in public/ but no IMAGE-SOURCES.md licence log. List each image's source and licence; replace unknown ones, especially real people's faces (see launch references/image-rights.md)`);

  // 6b. Two holes that no other check looks for.
  for (const f of await walk(srcDir, (n) => /\.(ts|tsx|js|jsx)$/.test(n) && !/\.test\./.test(n))) {
    const text = await readFile(f, 'utf8');
    for (const line of openRedirects(text)) problems.push(`${shown(dir, f)}:${line} sends people to an address taken from the link, so a stranger can use your site to lead them to a fake one. Wrap it in safeNext() from src/lib/safe-next.mjs`);
    for (const line of rawHtml(text)) warnings.push(`${shown(dir, f)}:${line} puts HTML on the page as it is (dangerouslySetInnerHTML). If any of it comes from a person, they can run code in other people's browsers. Show it as text, or clean it first`);
  }

  // 7. Builds that need secrets, and Vercel's root api/ folder.
  const serverFiles = [
    ...(await walk(path.join(srcDir, 'app'), (n) => /^route\.(ts|js|mjs)$/.test(n))),
    ...(await walk(path.join(srcDir, 'lib'), (n) => /\.(ts|js|mjs)$/.test(n) && !/\.test\./.test(n))),
  ];
  for (const f of serverFiles) {
    for (const e of eagerClients(await readFile(f, 'utf8'))) warnings.push(`${shown(dir, f)}:${e.line} builds a ${e.what} client at the top of the file, so \`next build\` fails wherever that key is missing (previews, CI). Create it inside a function on first use`);
  }
  const apiDir = path.join(dir, 'api');
  if (await exists(apiDir)) {
    const apiFiles = await walk(apiDir, () => true);
    const fns = vercelApiFunctions(apiFiles.map((f) => path.relative(apiDir, f).split(path.sep).join('/')));
    if (fns.length > 12) warnings.push(`api/ has ${fns.length} files Vercel deploys as functions; the Hobby plan allows 12, so the deploy fails. Move helpers into api/_lib/ (folders and files starting with _ are not functions)`);
    if (pkg?.type === 'module') {
      const hits = [];
      for (const f of apiFiles.filter((p) => /\.(m?js|ts|mts)$/.test(p))) {
        const bare = extensionlessImports(await readFile(f, 'utf8'));
        if (bare.length) hits.push(`${shown(dir, f)} (${bare.slice(0, 2).join(', ')})`);
      }
      if (hits.length) warnings.push(`${hits.length} file(s) in api/ import relative paths with no extension: ${hits.slice(0, 3).join('; ')}${hits.length > 3 ? '; ...' : ''}. In an ESM package the deployed function fails with ERR_MODULE_NOT_FOUND; write the .js extension (also for .ts sources)`);
    }
  }

  const extra = warnings.length ? { warnings } : {};
  if (problems.length) return failed(name, `${problems.length} problem(s) that break accessibility, search or CI`, problems, { details, ...extra });
  return pass(name, 'names, search settings, CI and sign-in routes look right', details, extra);
}
