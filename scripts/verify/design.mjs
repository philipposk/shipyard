// Check (no network): the app's own design rules. Runs the app's scripts/design-check.mjs, which looks in src/
// for hard-coded colours, gradients, em dashes, emoji, placeholder text, fake numbers, native pop-ups,
// small inputs and "Tip:" boxes. The same script runs in the app's CI.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/run.mjs';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { pass, failed, skip } from './util.mjs';

const MAX_SHOWN = 15;

/** Plain-English name for each rule, so a beginner reads "a colour typed in directly", not "hard-coded-colour". */
const PLAIN = {
  'hard-coded-colour': 'a colour typed in directly',
  gradient: 'a gradient',
  'em-dash': 'a long dash in text',
  'emoji-in-ui': 'an emoji in text',
  'placeholder-text': 'placeholder text',
  'fake-proof': 'an invented number or logo claim',
  'ai-badge': 'an "AI" badge',
  'native-alert': 'a browser pop-up',
  'small-input-text': 'input text under 16px',
  'tip-box': 'a "Tip:" box',
  'hard-coded-brand': 'the app\'s name or slogan typed in',
  'brand-name-typed': 'a word that is also the app\'s name',
};

/** Is the share picture still the template's? It carries the app's name once design-icons.mjs has drawn it. */
async function hasStarterIcons(appDir) {
  const picture = path.join('public', 'og-image.png');
  const [own, starter] = await Promise.all([path.join(appDir, picture), path.join(PLUGIN_ROOT, 'template', picture)]
    .map((file) => readFile(file).catch(() => null)));
  return Boolean(own && starter?.equals(own));
}

export async function check(ctx) {
  const name = 'design';
  // Relative path on purpose: see the secrets check (a symlinked folder would otherwise make the script do nothing).
  const script = path.join('scripts', 'design-check.mjs');
  const hasScript = await stat(path.join(ctx.appDir, script)).then(() => true, () => false);
  if (!hasScript) return skip(name, 'this app has no scripts/design-check.mjs (it was made with an older Shipyard; bring it up to date with update-app.mjs)');

  if (await hasStarterIcons(ctx.appDir)) {
    return failed(name, 'the app still has the starter icon and share picture', [
      'the letter "A" is the logo, the phone icon and the picture shown when the link is shared; draw this app\'s own with: node <plugin>/scripts/design-icons.mjs <app folder>',
    ]);
  }

  const res = await run(process.execPath, [script, '--json'], { cwd: ctx.appDir, timeoutMs: 60_000 });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }

  // Rules about wording can be wrong about a good sentence, so they are shown and never fail the check.
  const warnings = (parsed?.warnings ?? []).slice(0, MAX_SHOWN).map((f) => `${f.file}:${f.line} ${PLAIN[f.rule] ?? f.rule}: ${f.hint}`);
  if (res.code === 0 && parsed?.ok) {
    return pass(name, 'no design-rule problems', [`checked ${parsed.scanned} source files`], { warnings });
  }
  if (res.code === 1 && Array.isArray(parsed?.findings)) {
    const lines = parsed.findings.map((f) => `${f.file}:${f.line} ${PLAIN[f.rule] ?? f.rule}: ${f.hint}`);
    const shown = lines.slice(0, MAX_SHOWN);
    if (lines.length > shown.length) shown.push(`...and ${lines.length - shown.length} more (run npm run check:design in the app for the full list)`);
    const n = parsed.findings.length;
    return failed(name, `${n} design-rule problem${n === 1 ? '' : 's'}`, shown, { warnings });
  }
  return failed(name, 'the design check could not run', [parsed?.error ?? 'it needs Node and the app\'s src folder']);
}
