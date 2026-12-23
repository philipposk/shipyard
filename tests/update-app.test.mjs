// update-app.mjs: an app made with an old Shipyard gets the new files, and keeps what its owner changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appValues, renderFile } from '../scripts/modules/core.mjs';
import { closest, mergeValues, similarity, fasterPolicies, markDesignPart, updateApp, versionAtOrBefore, CONFLICT_DIR } from '../scripts/update/core.mjs';
import { currentFiles, loadHistory } from '../scripts/update/history.mjs';
import { tempDir } from './verify-helpers.mjs';

const history = await loadHistory();
const OLD = '0.8.0';
const sh = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

/** An app as version OLD made it. */
async function oldApp(t) {
  const dir = path.join(await tempDir('shipyard-update-test-'), 'tea-notes');
  t.after(() => rm(path.dirname(dir), { recursive: true, force: true }));
  const config = { slug: 'tea-notes', name: 'Tea Notes', description: 'Notes about "good" tea.', layout: 'bottom-nav', modules: [], env: ['NEXT_PUBLIC_SUPABASE_URL'], pluginVersion: OLD };
  const file = (rel) => path.join(dir, ...rel.split('/'));
  const app = {
    dir,
    read: (rel) => readFile(file(rel), 'utf8'),
    write: async (rel, text) => { await mkdir(path.dirname(file(rel)), { recursive: true }); await writeFile(file(rel), text); },
    has: (rel) => stat(file(rel)).then(() => true, () => false),
    remove: (rel) => rm(file(rel)),
    commit: () => { sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'x', '--no-verify', '--allow-empty'); },
  };
  for (const [source, i] of Object.entries(history.versions[OLD])) {
    if (!source.startsWith('template/')) continue;
    const rel = source.slice('template/'.length);
    await app.write(rel, renderFile(Buffer.from(history.texts[i]), rel, appValues(config)));
  }
  await app.write('.shipyard-app.json', JSON.stringify(config, null, 2));
  await chmod(file('.githooks/pre-push'), 0o755);
  sh(dir, 'init', '-q');
  return app;
}

test('an old app: untouched files are replaced, changed ones combined, deleted ones stay away, database files only added', async (t) => {
  const app = await oldApp(t);
  // The owner's own work.
  await app.write('src/lib/nav.ts', (await app.read('src/lib/nav.ts')).replace('label: "Items"', 'label: "Teas"'));
  await app.write('src/app/globals.css', `${await app.read('src/app/globals.css')}\n.my-own-class { color: var(--accent); }\n`);
  const migration = `${await app.read('supabase/migrations/0002_items.sql')}\n-- changed by the owner\n`;
  await app.write('supabase/migrations/0002_items.sql', migration);
  await app.write('supabase/migrations/0005_teas.sql', '-- mine\n');
  await app.remove('src/app/about/page.tsx');
  await app.write('src/app/items/page.tsx', 'export default function Mine() {\n  return null;\n}\n');
  await app.write('src/teas.ts', 'export const teas = [];\n');
  app.commit();

  const dry = await updateApp({ appDir: app.dir, dryRun: true });
  assert.equal(sh(app.dir, 'status', '--porcelain'), '', 'a dry run changes nothing');

  const r = await updateApp({ appDir: app.dir });
  assert.deepEqual({ ...r, dryRun: true, conflictDir: null }, dry, 'the dry run told the truth');
  assert.deepEqual([r.from, r.left, r.own], [OLD, ['src/app/about/page.tsx'], ['src/app/items/page.tsx']]);
  assert.ok(r.updated.includes('src/lib/validate.mjs') && r.created.includes('src/instrumentation.ts') === false);
  assert.ok(r.created.includes('src/components/SiteFooter.tsx') && r.removed.includes('src/app/sign-in/layout.tsx'));

  const now = await currentFiles();
  assert.equal(await app.read('src/lib/validate.mjs'), now.get('template/src/lib/validate.mjs'));
  const nav = await app.read('src/lib/nav.ts');
  assert.ok(nav.includes('label: "Teas"') && nav.includes('LEGAL_LINKS'), 'the owner\'s word and our new list');
  assert.match(await app.read('src/app/globals.css'), /@layer components[\s\S]*\.my-own-class/);
  assert.equal(await app.read('supabase/migrations/0002_items.sql'), migration);
  assert.deepEqual(r.migrations, ['supabase/migrations/0006_limits.sql', 'supabase/migrations/0007_faster_policies.sql']);
  const faster = await app.read('supabase/migrations/0007_faster_policies.sql');
  assert.equal(faster.match(/^create policy/gm).length, 7);
  assert.doesNotMatch(faster, /(?<!select )auth\.uid\(\)/);
  assert.match(await app.read('src/lib/constants.ts'), /Tea Notes[\s\S]*Notes about \\"good\\" tea/);
  assert.equal(await app.has('src/app/about/page.tsx'), false);
  assert.match(await app.read('src/app/items/page.tsx'), /Mine/);
  for (const rel of [...r.created, ...r.updated, ...r.combined]) assert.doesNotMatch(await app.read(rel), /^(?:<{7}|>{7}) |<APP_[A-Z_]+>/m, rel);
  const pkg = JSON.parse(await app.read('package.json'));
  assert.ok(pkg.dependencies.next);
  assert.equal(pkg.scripts.prebuild, 'node scripts/sync-brand.mjs', 'new scripts arrive');
  if (process.platform !== 'win32') assert.ok((await stat(path.join(app.dir, '.githooks', 'pre-push'))).mode & 0o100, 'the key-leak check still runs before a push');

  app.commit();
  const again = await updateApp({ appDir: app.dir });
  assert.deepEqual([again.created, again.updated, again.combined, again.migrations, again.conflicts], [[], [], [], [], []], 'the second run has nothing to do');
  assert.deepEqual(sh(app.dir, 'status', '--porcelain'), '');
});

test('both changed the same line: the app keeps its file, and the combination waits outside git', async (t) => {
  const app = await oldApp(t);
  const now = (await currentFiles()).get('template/src/lib/validate.mjs');
  const before = await app.read('src/lib/validate.mjs');
  const line = before.split('\n').find((l) => l.length > 40 && !now.includes(l));
  const mine = before.replace(line, '// my own line, which is long enough to be seen');
  await app.write('src/lib/validate.mjs', mine);
  app.commit();
  const r = await updateApp({ appDir: app.dir });
  assert.deepEqual([r.conflicts.includes('src/lib/validate.mjs'), r.conflictDir], [true, CONFLICT_DIR]);
  assert.equal(await app.read('src/lib/validate.mjs'), mine);
  assert.match(await app.read(`${CONFLICT_DIR}/src/lib/validate.mjs`), /<{7} your app[\s\S]*my own line[\s\S]*>{7} Shipyard/);
  assert.doesNotMatch(sh(app.dir, 'status', '--porcelain'), /\.shipyard\//);
  app.commit();
  await assert.rejects(updateApp({ appDir: app.dir }), /still has files to finish/);
  // Once finished by hand, the same lines do not come up again.
  await rm(path.join(app.dir, ...CONFLICT_DIR.split('/')), { recursive: true });
  assert.deepEqual((await updateApp({ appDir: app.dir })).conflicts, []);
});

test('it refuses when there is unsaved work, and without git', async (t) => {
  const app = await oldApp(t);
  await assert.rejects(updateApp({ appDir: app.dir }), /not committed/);
  await rm(path.join(app.dir, '.git'), { recursive: true });
  await assert.rejects(updateApp({ appDir: app.dir }), /not a git repository/);
});

test('packages and scripts: ours change only where the owner kept the old value', () => {
  const r = mergeValues({ next: '1', zod: '3', old: '1', mineToo: '1' }, { next: '1', zod: '4', old: '1', own: '9' }, { next: '2', zod: '5', added: '1', mineToo: '2' });
  assert.deepEqual(r, { value: { next: '2', zod: '4', own: '9', added: '1' }, changed: ['next', 'added', 'old'] });
});

test('finding the version a file came from', () => {
  assert.equal(similarity('a\nb', 'a\nb'), 1);
  assert.equal(similarity('a\nb', 'c\nd'), 0);
  assert.equal(closest('a\nb\nx', [{ version: '2', text: 'c\nd' }, { version: '1', text: 'a\nb' }]).version, '1');
  assert.equal(versionAtOrBefore({ versions: { '0.8.9': {}, '0.8.10': {}, '0.9.0': {} } }, '0.8.12'), '0.8.10');
});

test('DESIGN.md keeps the look of the app, and gets a place for its own rules', () => {
  const start = '<!-- shipyard:design:start (written by the design step) -->';
  const old = `# Tea design\n\n${start}\n\n| accent | \`#123456\` |\n\n## Source\n\nA ready-made look.\n`;
  const marked = markDesignPart(`${old}\n## My rules\n\nNo red.\n`);
  assert.match(marked, /#123456[\s\S]*A ready-made look\.\n<!-- shipyard:design:end -->\n\n## Notes for this app[\s\S]*## My rules\n\nNo red\.\n$/);
  assert.equal(markDesignPart(marked), marked, 'nothing more the second time');
  assert.equal(markDesignPart('# My own design file\n'), null);
});

test('faster rules: only for a rule that is still ours and still slow', () => {
  const rule = (name, test) => `drop policy if exists "${name}" on public.items;\ncreate policy "${name}" on public.items\n  for select to authenticated using (${test});\n`;
  const slow = rule('own', 'user_id = auth.uid()');
  const fast = rule('own', 'user_id = (select auth.uid())');
  assert.match(fasterPolicies([slow], [fast], [slow]), /\(select auth\.uid\(\)\)/);
  assert.equal(fasterPolicies([slow, fast], [fast], [slow]), null, 'done already');
  assert.equal(fasterPolicies([rule('own', 'user_id = auth.uid() or shared')], [fast], [slow]), null, 'the owner changed it');
  assert.equal(fasterPolicies([], [fast], [slow]), null, 'the app dropped that table');
});
