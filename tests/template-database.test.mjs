// The template's migrations on a real Postgres: what one signed-in person can and cannot do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COUNT_UNPROVEN, RESET_UNPROVEN } from '../scripts/launch/unproven-accounts.mjs';
import { available, startPostgres } from './postgres-helpers.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'template', 'supabase', 'migrations');
const migrations = readdirSync(dir).sort().map((f) => readFileSync(path.join(dir, f), 'utf8'));
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const skip = available ? false : 'no Postgres on this computer';

let server;
let db;
/** Runs SQL as one signed-in person, the way Supabase does. */
const as = (id, sql) => db.sql(`set role authenticated; set request.jwt.claim.sub = '${id}'; ${sql}`).trim();
before(() => {
  if (!available) return;
  server = startPostgres();
  db = server.database('app');
  // Twice: every migration must be safe to run again.
  for (const sql of [...migrations, ...migrations]) db.sql(sql);
  db.sql(`insert into auth.users (id, email, raw_user_meta_data) values ('${A}', 'a@example.com', '{}'), ('${B}', 'b@example.com', jsonb_build_object('full_name', repeat('x', 5000)))`);
  as(A, `insert into public.items (title) values ('mine')`);
});
after(() => server?.stop());

const refused = (id, sql, why) => assert.throws(() => as(id, sql), why);

test('one person cannot read, change, forge or delete what belongs to another', { skip }, () => {
  assert.equal(as(B, 'select count(*) from public.items'), '0');
  assert.equal(as(B, `update public.items set title = 'x' returning 1`), '');
  assert.equal(as(B, 'delete from public.items returning 1'), '');
  refused(B, `insert into public.items (user_id, title) values ('${A}', 'forged')`, /row-level security/);
  refused(B, 'truncate public.items', /permission denied/);
  assert.equal(as(A, 'select count(*) from public.items'), '1');
});

test('nobody can make themselves admin', { skip }, () => {
  refused(B, 'update public.profiles set is_admin = true', /permission denied/);
});

test('text has a limit in the database, and a very long name does not stop a sign-up', { skip }, () => {
  refused(B, `insert into public.items (title) values (repeat('x', 5000))`, /items_text_limits/);
  refused(B, `update public.profiles set display_name = repeat('x', 5000) where id = '${B}'`, /profiles_text_limits/);
  assert.equal(as(B, 'select char_length(display_name) from public.profiles'), '100');
});

test('a profile without a name cannot be called finished', { skip }, () => {
  refused(B, `update public.profiles set display_name = ' ', onboarding_complete = true where id = '${B}'`, /profiles_finished_has_name/);
  as(B, `update public.profiles set display_name = 'Bo', onboarding_complete = true where id = '${B}'`);
});

test('the shared limit counts, says how long to wait, starts again after the window, and is for the server only', { skip }, () => {
  const take = (key) => Number(db.sql(`set role service_role; select public.take_rate_limit('${key}', 2, 60)`).trim());
  assert.deepEqual([take('a'), take('a')], [0, 0]);
  assert.ok(take('a') > 0 && take('a') <= 60);
  assert.equal(take('b'), 0);
  db.sql(`update public.rate_limits set window_start = now() - interval '61 seconds' where key = 'a'`);
  assert.equal(take('a'), 0);
  db.sql(`update public.rate_limits set window_start = now() - interval '3 days' where key = 'b'`);
  take('a');
  assert.equal(db.sql(`select count(*) from public.rate_limits where key = 'b'`).trim(), '0');
  refused(B, `select public.take_rate_limit('a', 2, 60)`, /permission denied/);
  refused(B, 'select * from public.rate_limits', /permission denied/);
});

test('switching to checked sign-ups: only accounts nobody proved lose their password and sessions', { skip }, () => {
  const id = (n) => `00000000-0000-4000-8000-0000000001${n}`;
  const T = `now() - interval '9 days'`;
  db.sql(`alter table auth.users add column if not exists encrypted_password text;
    create table auth.sessions (id int, user_id uuid); create table auth.identities (user_id uuid, provider text);
    insert into auth.users (id, email, created_at, email_confirmed_at, encrypted_password) values
      ('${id('01')}', 'starter@example.com', ${T}, ${T}, 'x'), ('${id('02')}', 'link@example.com', ${T}, ${T} + interval '5 minutes', 'x'),
      ('${id('03')}', 'owner@example.com', ${T}, ${T}, 'x'), ('${id('04')}', 'google@example.com', ${T}, ${T}, null),
      ('${id('05')}', 'both@example.com', ${T}, ${T}, 'x'), ('${id('06')}', 'waiting@example.com', ${T}, null, 'x');
    update public.profiles set is_admin = true where id = '${id('03')}';
    insert into auth.identities values ('${id('01')}', 'email'), ('${id('04')}', 'google'), ('${id('05')}', 'email'), ('${id('05')}', 'google');
    insert into auth.sessions values (1, '${id('01')}'), (2, '${id('02')}'), (3, '${id('05')}');`);
  const number = (sql) => Number(db.sql(sql).trim());
  assert.equal(number(COUNT_UNPROVEN), 2);
  assert.equal(number(RESET_UNPROVEN), 2);
  assert.equal(number(COUNT_UNPROVEN), 0);
  const left = db.sql(`select split_part(email, '@', 1), encrypted_password is not null, email_confirmed_at is not null from auth.users where email like '%@example.com' and id::text like '%0000001%' order by 1`).trim().split('\n');
  assert.deepEqual(left, ['both|f|t', 'google|f|t', 'link|t|t', 'owner|t|t', 'starter|f|f', 'waiting|t|f']);
  assert.equal(db.sql('select string_agg(id::text, $$,$$) from auth.sessions').trim(), '2');
});

test('deleting the sign-in user takes everything with it', { skip }, () => {
  db.sql(`delete from auth.users where id = '${A}'`);
  assert.equal(db.sql('select count(*) from public.items').trim(), '0');
});

test('the add-ons: their migrations run twice, in the order they are added, and signed-in people cannot touch their server tables', { skip }, () => {
  const root = path.join(dir, '..', '..', '..', 'modules');
  const app = server.database('addons');
  const read = (mod) => JSON.parse(readFileSync(path.join(root, mod, 'module.json'), 'utf8')).migrations.map((m) => readFileSync(path.join(root, mod, 'migrations', path.basename(m.file ?? m)), 'utf8'));
  const all = [...migrations, ...['billing', 'errors', 'newsletter'].flatMap(read)];
  for (const sql of [...all, ...all]) app.sql(sql);
  for (const table of ['newsletter_deliveries', 'error_log', 'stripe_events']) {
    assert.throws(() => app.sql(`set role authenticated; insert into public.${table} default values`), /permission denied/, table);
    assert.throws(() => app.sql(`set role anon; select * from public.${table}`), /permission denied/, table);
  }
});
