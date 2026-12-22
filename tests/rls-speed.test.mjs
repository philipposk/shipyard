import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { rlsSpeed, main } = await import('../scripts/rls-speed.mjs');
(await import('../scripts/lib/log.mjs')).setQuiet(true);

const REF = 'abcdefghijklmnopqrst';
const getSecret = async () => 'sbp_test_token';
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('lists per-row policies and advisor findings, fails on them, sends the token only in the header', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/database/query')) return json(200, [{ schemaname: 'public', tablename: 'notes', policyname: 'own', cmd: 'SELECT', condition: ' auth.uid() = user_id ' }]);
    return json(200, { lints: [{ name: 'auth_rls_initplan', detail: 'notes' }, { name: 'other', detail: 'x' }] });
  };
  const r = await rlsSpeed({ ref: REF }, { fetch, getSecret, sql: 'select 1' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.policies, [{ schema: 'public', table: 'notes', policy: 'own', cmd: 'SELECT', condition: 'auth.uid() = user_id' }]);
  assert.deepEqual(r.advisor, [{ name: 'auth_rls_initplan', detail: 'notes' }]);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sbp_test_token');
  assert.ok(calls.every((c) => !c.url.includes('sbp_')));
});

test('a missing index on a foreign key alone fails the check', async () => {
  const fetch = async (url) => (url.endsWith('/database/query') ? json(200, []) : json(200, { lints: [{ name: 'unindexed_foreign_keys', detail: 'notes.user_id' }] }));
  assert.equal((await rlsSpeed({ ref: REF }, { fetch, getSecret, sql: 'x' })).ok, false);
});

test('an advisor that does not answer is not a clean result', async () => {
  for (const advisor of [json(500, {}), { ok: true, status: 200, json: async () => { throw new Error('bad json'); } }]) {
    const fetch = async (url) => (url.endsWith('/database/query') ? json(200, []) : advisor);
    const r = await rlsSpeed({ ref: REF }, { fetch, getSecret, sql: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.advisorChecked, false);
  }
});

test('in a shared project only the app\'s own schema is listed, never another app\'s rules', async () => {
  const rows = ['app_other', 'app_mine'].map((schemaname) => ({ schemaname, tablename: 't', policyname: 'p', cmd: 'SELECT', condition: 'auth.uid() = user_id' }));
  const lints = ['app_other', 'app_mine'].map((schema) => ({ name: 'unindexed_foreign_keys', detail: 'x', metadata: { schema } }));
  const fetch = async (url) => json(200, url.endsWith('/query') ? rows : { lints });
  const r = await rlsSpeed({ ref: REF, schema: 'app_mine' }, { fetch, getSecret, sql: 'select 1' });
  assert.deepEqual(r.policies.map((p) => p.schema), ['app_mine']);
  assert.equal(r.advisor.length, 1);
  const clean = await rlsSpeed({ ref: REF, schema: 'app_clean' }, { fetch, getSecret, sql: 'select 1' });
  assert.equal(clean.ok, true);
});

test('clean project is ok', async () => {
  const fetch = async (url) => (url.endsWith('/database/query') ? json(200, []) : json(200, { lints: [] }));
  assert.equal((await rlsSpeed({ ref: REF }, { fetch, getSecret, sql: 'x' })).ok, true);
});

test('a refused token gives a plain message, not the server reply', async () => {
  const fetch = async () => json(401, { message: 'secret detail' });
  await assert.rejects(rlsSpeed({ ref: REF }, { fetch, getSecret, sql: 'x' }), (e) => /access token/.test(e.message) && !/secret detail/.test(e.message));
});

test('reads the project from the app folder and refuses a bad reference', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rls-speed-'));
  try {
    writeFileSync(path.join(dir, '.shipyard-app.json'), JSON.stringify({ slug: 'notes', supabaseRef: REF }));
    const seen = [];
    const fetch = async (url) => { seen.push(url); return url.endsWith('/database/query') ? json(200, []) : json(200, {}); };
    await main({ _: [dir] }, { fetch, getSecret, sql: 'x' });
    assert.ok(seen[0].includes(`/projects/${REF}/`));
    await assert.rejects(rlsSpeed({ ref: '../x' }, { fetch, getSecret }), /not a Supabase project reference/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help exits 0', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'rls-speed.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /slow row policies/);
});
