// The pages and shared styles every new app starts with (findings of the 0.11.0 review, part 06).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPresets } from '../scripts/design/presets.mjs';
import { mixedColours, validateTokens } from '../scripts/design/validate.mjs';
import { contrast } from '../scripts/design/color.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(root, 'template', rel), 'utf8');

test('globals.css: every class sits in the components layer, so a Tailwind class on an element can override it', async () => {
  const css = (await read('src/app/globals.css')).replace(/\/\*[\s\S]*?\*\//g, '');
  const at = css.indexOf('@layer components {');
  assert.ok(at > 0);
  let depth = 0;
  let end = -1;
  for (let i = css.indexOf('{', at); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  assert.equal(css.slice(end + 1).trim(), '', 'nothing comes after the layer');
  const before = css.slice(0, at);
  for (const name of ['.btn', '.card', '.input', '.link', '.page-title']) assert.ok(!before.includes(`${name} {`), name);
  // An unlayered "a" or ":focus-visible" rule would beat .link and .btn.
  assert.doesNotMatch(before, /^(a|:focus-visible) \{/m);
});

test('every ready-made look: links and field outlines can be seen, in light and dark', async () => {
  for (const look of await listPresets()) {
    for (const theme of ['light', 'dark']) {
      const c = look[theme];
      const m = mixedColours(c, theme);
      for (const bg of [c.background, c.card, m.accentSoft]) assert.ok(contrast(m.accentText, bg) >= 4.5, `${look.id} ${theme} links`);
      for (const bg of [c.background, c.card]) assert.ok(contrast(m.inputLine, bg) >= 3, `${look.id} ${theme} field outline`);
    }
  }
});

test('the look check measures the same mixes as globals.css', async () => {
  const css = await read('src/app/globals.css');
  assert.match(css, /--accent-text: color-mix\(in srgb, var\(--accent\) 72%, var\(--foreground\)\)/);
  assert.match(css, /--input-line: color-mix\(in srgb, var\(--foreground\) 56%, var\(--card\)\)/);
  assert.match(css, /--accent-soft: color-mix\(in srgb, var\(--accent\) 9%, var\(--card\)\)/);
  assert.match(css, /--accent-soft: color-mix\(in srgb, var\(--accent\) 7%, var\(--card\)\)/);
  const [look] = await listPresets();
  const pale = structuredClone(look);
  pale.light.accent = '#ffd400';
  assert.equal(validateTokens(pale).ok, false);
});

test('privacy and terms can be reached: menu in every layout, public footer, sign-up form', async () => {
  const nav = await read('src/lib/nav.ts');
  assert.match(nav, /LEGAL_LINKS[\s\S]*"\/privacy"[\s\S]*"\/terms"/);
  for (const file of ['MobileMenu', 'SidebarShell', 'TopNavShell', 'SiteFooter']) assert.match(await read(`src/components/${file}.tsx`), /LEGAL_LINKS/, file);
  assert.match(await read('src/components/AppShell.tsx'), /<SiteFooter \/>/);
  const form = await read('src/app/sign-in/sign-in-form.tsx');
  assert.match(form, /mode === "signup" && \([\s\S]*?href="\/terms"[\s\S]*?href="\/privacy"/);
});

test('"Get started" opens the sign-up form', async () => {
  assert.match(await read('src/lib/home-content.ts'), /ctaPrimary: \{ label: "Get started", href: "\/sign-in\?mode=signup" \}/);
  assert.match(await read('src/app/sign-in/page.tsx'), /query\.mode === "signup"/);
});

test('a failed read never shows an empty form or an empty list', async () => {
  const profile = await read('src/app/profile/edit/page.tsx');
  assert.ok(profile.indexOf('if (error)') < profile.indexOf('<ProfileForm'));
  const items = await read('src/app/items/items-client.tsx');
  assert.ok(items.indexOf('loadFailed ?') < items.indexOf('items.length === 0 ?'));
});
