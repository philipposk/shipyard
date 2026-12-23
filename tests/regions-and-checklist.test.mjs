import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_REGION, regionForCountry, setAppRegion, vercelRegionFor } from '../scripts/lib/regions.mjs';
import { publicationRows, publicationTable } from '../scripts/verify/publication.mjs';
import { isKnownPath, setPath, defaultProfile } from '../scripts/lib/profile.mjs';

test('a new database goes near the country in the profile', () => {
  assert.equal(regionForCountry('Greece'), DEFAULT_REGION);
  assert.equal(regionForCountry('uk'), DEFAULT_REGION);
  assert.equal(regionForCountry('Brazil'), 'sa-east-1');
  assert.equal(regionForCountry('AU'), 'ap-southeast-2');
  assert.equal(regionForCountry('United States'), 'us-east-1');
  assert.equal(regionForCountry(''), DEFAULT_REGION);
  assert.equal(regionForCountry('Atlantis'), DEFAULT_REGION);
  for (const c of ['US', 'CA', 'BR', 'IN', 'SG', 'AU', 'JP', 'KR', 'GR']) assert.ok(vercelRegionFor(regionForCountry(c)), c);
});

test('vercel.json follows the database, unless someone chose several regions', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shipyard-region-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vercel.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  assert.equal(await setAppRegion(dir, 'us-east-1'), null, 'no file: nothing is made');
  await writeFile(file, '{"crons":[],"regions":["fra1"]}');
  assert.equal(await setAppRegion(dir, 'us-east-1'), 'iad1');
  assert.deepEqual(await read(), { crons: [], regions: ['iad1'] });
  assert.equal(await setAppRegion(dir, 'us-east-1'), null, 'already right');
  assert.equal(await setAppRegion(dir, 'mars-north-1'), null);
  await writeFile(file, '{"regions":["iad1","fra1"]}');
  assert.equal(await setAppRegion(dir, 'us-east-1'), null);
  assert.deepEqual((await read()).regions, ['iad1', 'fra1']);
});

test('the publishing checklist only passes what was really checked', () => {
  const result = {
    app: 'tea', url: 'https://tea.example', ranAt: '2026-12-23T00:00:00Z',
    checks: [
      { name: 'routes', ok: true, summary: '9 pages open' },
      { name: 'secrets', ok: false, summary: 'a key | leaked' },
      { name: 'database', ok: true, summary: 'rules on' },
      { name: 'isolation', ok: true, skipped: true, reason: 'shared project' },
    ],
  };
  const row = (start) => publicationRows(result).find((r) => r.row.startsWith(start));
  assert.equal(row('Pages, robots').status, 'PASS');
  assert.equal(row('No leaked').status, 'FAIL');
  assert.deepEqual(row('People cannot'), { row: 'People cannot see each other\'s data', status: 'PENDING', evidence: 'shared project' });
  assert.equal(row('Sign-in works').status, 'PENDING');
  assert.equal(row('Legal').status, 'PENDING');
  assert.match(publicationTable(result), /\| No leaked keys \| FAIL \| a key \\\| leaked \|/);
});

test('languages are saved as a list, and made-up settings are refused', () => {
  assert.deepEqual(setPath(defaultProfile(), 'owner.languages', 'en,el').owner.languages, ['en', 'el']);
  assert.deepEqual(setPath(defaultProfile(), 'owner.languages', 'el').owner.languages, ['el']);
  assert.deepEqual(setPath(defaultProfile(), 'owner.languages', '["en"]').owner.languages, ['en']);
  const p = defaultProfile();
  for (const ok of ['owner.name', 'accounts.vercel.plan', 'domain.choice']) assert.equal(isKnownPath(p, ok), true, ok);
  for (const bad of ['apps[0].step', 'owner.langauges', 'layout', 'apps.0.step']) assert.equal(isKnownPath(p, bad), false, bad);
  assert.equal(isKnownPath({ ...p, futureThing: { a: 1 } }, 'futureThing.a'), true);
});

test('the public pages open on your own computer before there is a database, and only there', async () => {
  const proxy = await readFile(new URL('../template/src/proxy.ts', import.meta.url), 'utf8');
  const block = proxy.slice(proxy.indexOf('if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {')).slice(0, 700);
  assert.match(block, /process\.env\.NODE_ENV === "development" && isPublic\(pathname\) && !pathname\.startsWith\("\/api\/"\)/);
  assert.match(block, /status: 503/);
});

test('facts-age reads the "checked" dates in the skills', async () => {
  const { checkedDates } = await import('../scripts/facts-age.mjs');
  const now = Date.parse('2026-12-23T00:00:00Z');
  assert.deepEqual(checkedDates('Live-checked on 8 Nov 2026. Prices (checked on x.com, 16 Oct 2026; look again)', now).map((d) => d.days), [45, 68]);
  assert.deepEqual(checkedDates('Nothing dated here, 2026.', now), []);
});
