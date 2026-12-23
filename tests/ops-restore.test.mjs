// backup-export, then backup-restore into another, empty database, on a real Postgres with the app's real tables.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempHome } from './ops-helpers.mjs';
import { available, startPostgres } from './postgres-helpers.mjs';

const sandbox = await tempHome();
process.env.SHIPYARD_HOME = sandbox.home;
const log = await import('../scripts/lib/log.mjs');
log.setQuiet(true);
const { scaffold } = await import('../scripts/provision/scaffold-core.mjs');
const { updateAppConfig } = await import('../scripts/provision/common.mjs');
const { exportBackup } = await import('../scripts/ops/backup-core.mjs');
const { restoreBackup, orderTables, userMaker } = await import('../scripts/ops/restore-core.mjs');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let pg;
before(() => { if (available) pg = startPostgres(); });
after(async () => {
  pg?.stop();
  await sandbox.cleanup();
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
let n = 0;

async function appWithDatabase() {
  const slug = `rs-app-${++n}`;
  const parent = path.join(sandbox.dir, `p${n}`);
  await scaffold({ slug, name: 'Restore App', description: 'x', parent });
  const dir = path.join(parent, slug);
  await updateAppConfig(dir, { supabaseRef: 'abcdefghijklmnopqrst', modules: ['billing'] });
  await writeFile(path.join(dir, 'supabase', 'isolation.json'), JSON.stringify([{ table: 'items', ownerColumn: 'user_id' }, { table: 'big', ownerColumn: 'user_id' }]));
  return { dir, slug };
}

async function freshDatabase(name) {
  const db = pg.database(name);
  const files = [];
  for (const folder of ['template/supabase/migrations', 'modules/billing/migrations']) {
    for (const f of (await readdir(path.join(ROOT, folder))).sort()) files.push(path.join(ROOT, folder, f));
  }
  for (const f of files) db.sql(await readFile(f, 'utf8'));
  db.sql('create table public.big (id bigint generated always as identity primary key, user_id uuid references auth.users on delete cascade, outside bigint, amount numeric, parent bigint references public.big(id), doc json, twice numeric generated always as (amount * 2) stored)');
  return db;
}

const deps = (db) => ({
  homeDir: sandbox.home,
  getSecret: async () => 'token',
  api: { runSql: async (_a, _r, query) => db.rows(query), getApiKeys: async () => ({ serverKey: 'x' }) },
  createUser: async ({ id, email, confirmed }) => {
    db.sql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}', ${confirmed ? 'now()' : 'null'})`);
    return true;
  },
});

const everything = (db) => ['profiles', 'items', 'big', 'billing_customers', 'subscriptions'].map((t) => db.sql(`select coalesce(json_agg(x order by x::text), '[]') from (select replace(row_to_json(r)::text, chr(10), ' ') as x from public.${t} r) s`));

test('a full backup goes into an empty database again, row for row: big numbers, admin rights, links and numbered ids', { skip: !available }, async () => {
  const app = await appWithDatabase();
  const db = await freshDatabase('a');
  db.sql(`insert into auth.users (id, email, email_confirmed_at) values ('${A}', 'a@example.com', now()), ('${B}', 'b@example.com', null);
    update public.profiles set bio = E'It''s "me"\\nsecond line ☃', is_admin = true where id = '${A}';
    insert into public.items (user_id, title) select '${A}', 'Item ' || g from generate_series(1, 1500) g;
    insert into public.billing_customers (user_id, stripe_customer_id, livemode) values ('${A}', 'cus_1', true);
    insert into public.big (user_id, outside, amount, doc) values ('${B}', 9007199254740993, 12345678901234567.89, E'{\\n "a": 1.10}');
    insert into public.big (user_id, outside, parent) values ('${A}', 1, 1);
    update public.big set parent = 2 where id = 1;
    insert into storage.buckets values ('photos'); insert into storage.objects (bucket_id, name) values ('photos', 'x.png')`);
  const before = everything(db);
  const saved = await exportBackup({ appDir: app.dir }, deps(db));
  assert.equal(saved.includesSignInList, true);
  assert.deepEqual(saved.storage, [{ bucket: 'photos', files: 1 }]);
  assert.match(await readFile(path.join(saved.folder, 'big.json'), 'utf8'), /9007199254740993.*12345678901234567\.89/);

  const target = await freshDatabase('b');
  const dry = await restoreBackup({ appDir: app.dir, dryRun: true }, deps(target));
  assert.equal(dry.tables.find((t) => t.name === 'items').rows, 1500);
  assert.equal(target.sql('select count(*) from auth.users').trim(), '0', 'a dry run changes nothing');

  const r = await restoreBackup({ appDir: app.dir }, deps(target));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.people, { made: 2, alreadyThere: 0, linkedByEmail: 0 });
  const back = everything(target);
  back.forEach((text, i) => assert.ok(text === before[i], `table ${i} is not the same as before`));
  assert.equal(target.sql(`insert into public.big (user_id) values ('${A}') returning id`).trim(), '3', 'new rows get the next number');
  assert.ok(!JSON.stringify(r).includes('example.com'), 'no email address in the result');
});

test('a database in use is not touched without --overwrite; with it old rows come back and newer rows stay', { skip: !available }, async () => {
  const app = await appWithDatabase();
  const db = await freshDatabase('c');
  db.sql(`insert into auth.users (id, email) values ('${A}', 'a@example.com'); insert into public.items (user_id, title) values ('${A}', 'Old')`);
  await exportBackup({ appDir: app.dir }, deps(db));
  db.sql(`update public.items set title = 'Changed'; insert into public.items (user_id, title) values ('${A}', 'New')`);
  await assert.rejects(restoreBackup({ appDir: app.dir }, deps(db)), (e) => e.data.reason === 'in-use' && /items: 2/.test(e.message));
  assert.equal(db.sql('select title from public.items order by title').trim(), 'Changed\nNew');
  const r = await restoreBackup({ appDir: app.dir, overwrite: true }, deps(db));
  assert.equal(r.ok, true);
  assert.equal(db.sql('select title from public.items order by title').trim(), 'New\nOld');
});

test('someone who signed up again since the backup: stop and ask, then give the old data to the new account', { skip: !available }, async () => {
  const app = await appWithDatabase();
  const db = await freshDatabase('d');
  db.sql(`insert into auth.users (id, email) values ('${A}', 'a@example.com'); insert into public.items (user_id, title) values ('${A}', 'Mine')`);
  await exportBackup({ appDir: app.dir }, deps(db));
  const target = await freshDatabase('e');
  target.sql(`insert into auth.users (id, email) values ('${B}', 'A@example.com')`);
  await assert.rejects(restoreBackup({ appDir: app.dir }, deps(target)), (e) => e.data.reason === 'signed-up-again' && !/example/.test(e.message));
  const r = await restoreBackup({ appDir: app.dir, linkByEmail: true }, deps(target));
  assert.equal(r.ok, true, r.error);
  assert.equal(target.sql('select user_id from public.items').trim(), B);
});

test('a backup without the sign-in list says so, and a restore that misses rows is not called a success', { skip: !available }, async () => {
  const app = await appWithDatabase();
  const db = await freshDatabase('f');
  db.sql(`insert into auth.users (id, email) values ('${A}', 'a@example.com'); insert into public.items (user_id, title) values ('${A}', 'Mine')`);
  const saved = await exportBackup({ appDir: app.dir, includeAuth: false }, deps(db));
  assert.match(saved.restore.join('\n'), /NOT a full backup/);
  const r = await restoreBackup({ appDir: app.dir }, deps(await freshDatabase('g')));
  assert.equal(r.ok, false);
  assert.match(r.error, /items misses 1/);
  assert.ok(!r.error.includes(A), 'no ids in the message');
});

test('tables that others point to come first, and a circle does not hang', () => {
  assert.deepEqual(orderTables(['c', 'b', 'a'], [{ child: 'c', parent: 'b' }, { child: 'b', parent: 'a' }, { child: 'a', parent: 'a' }]), ['a', 'b', 'c']);
  assert.deepEqual(orderTables(['x', 'y'], [{ child: 'x', parent: 'y' }, { child: 'y', parent: 'x' }]).sort(), ['x', 'y']);
});

test('an account is made with its old id and no password; a refusal is false and never shows the answer', async () => {
  const calls = [];
  const make = userMaker({ url: 'https://p.supabase.co', serverKey: 'sb_secret_x', fetch: async (url, o) => { calls.push([url, o]); return { ok: true, status: 200, json: async () => ({ id: A }) }; } });
  assert.equal(await make({ id: A, email: 'a@example.com', confirmed: true }), true);
  assert.equal(calls[0][0], 'https://p.supabase.co/auth/v1/admin/users');
  assert.deepEqual(JSON.parse(calls[0][1].body), { id: A, email: 'a@example.com', email_confirm: true });
  assert.equal(calls[0][1].headers.authorization, undefined);
  const refuse = userMaker({ url: 'x', serverKey: 'k', fetch: async () => ({ ok: false, status: 422 }) });
  assert.equal(await refuse({ id: A, email: 'a@example.com' }), false);
});
