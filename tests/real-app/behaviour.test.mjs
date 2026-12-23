// The finished app, running, with a real Postgres behind it: does it really keep people out, take money once and
// delete what it says it deletes? Text checks cannot see an inverted condition; these can.
// Run: node tests/real-app/make.mjs <folder>, then SHIPYARD_REAL_APP=<folder>/real-app node --test tests/real-app/behaviour.test.mjs
// SHIPYARD_REAL_APP_DEV=1 runs the app with `next dev` (no build needed), for tests/real-app/mutations.mjs.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startOutside } from './outside.mjs';
import { APP_ENV, APP_PORT, OUTSIDE_PORT } from './make.mjs';

const DIR = process.env.SHIPYARD_REAL_APP;
const DEV = process.env.SHIPYARD_REAL_APP_DEV === '1';
const APP = `http://localhost:${APP_PORT}`;
const PASSWORD = 'Correct-horse-9';
let outside;
let app;
let log = '';

if (!DIR) throw new Error('Set SHIPYARD_REAL_APP to the app made by tests/real-app/make.mjs.');

before(async () => {
  const folder = path.join(DIR, 'supabase/migrations');
  outside = await startOutside({ port: OUTSIDE_PORT, migrations: readdirSync(folder).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(path.join(folder, f), 'utf8')) });
  app = spawn(process.execPath, ['--import', pathToFileURL(path.join(import.meta.dirname, 'preload.mjs')).href, path.join(DIR, 'node_modules/next/dist/bin/next'), DEV ? 'dev' : 'start', '-p', String(APP_PORT)], {
    cwd: DIR, env: { ...process.env, ...APP_ENV, OUTSIDE_PORT: String(OUTSIDE_PORT), NODE_ENV: DEV ? 'development' : 'production' },
  });
  for (const s of [app.stdout, app.stderr]) s.on('data', (d) => { log += d; });
  for (let i = 0; i < 120; i++) {
    if (app.exitCode !== null) throw new Error(`The app did not start:\n${log.slice(-2000)}`);
    if (await fetch(`${APP}/robots.txt`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`The app does not answer:\n${log.slice(-2000)}`);
});

after(async () => {
  app?.kill();
  await outside?.stop();
});

let ip = 0;
/** One request from a person (their login cookie), a new address each time unless `from` is given. */
async function call(method, url, { as, body, from, headers = {} } = {}) {
  const res = await fetch(`${APP}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      'x-forwarded-for': from ?? `10.0.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`,
      ...(method === 'GET' ? {} : { origin: APP, 'content-type': 'application/json' }),
      ...(as ? { cookie: as.cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* a page */ }
  return { status: res.status, data, text, to: res.headers.get('location') ?? '' };
}

/** Someone with an account and a login. */
async function person({ onboarded = true, admin = false } = {}) {
  const email = `p-${randomUUID().slice(0, 8)}@example.com`;
  const made = await call('POST', '/api/auth/signup', { body: { email, password: PASSWORD } });
  assert.equal(made.status, 200, made.text);
  const user = outside.state.users.get(made.data.userId);
  if (onboarded) outside.db.sql(`update public.profiles set display_name = 'P', onboarding_complete = true where id = '${user.id}'`);
  if (admin) outside.db.sql(`update public.profiles set is_admin = true where id = '${user.id}'`);
  const session = outside.session(user);
  const cookie = `sb-real-app-auth=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  return { id: user.id, email, cookie, token: session.access_token };
}
const rows = (sql) => outside.db.rows(sql);
const mailTo = (email) => outside.state.emails.filter((m) => m.to === email || m.to?.includes?.(email));
async function until(check, what) {
  for (let i = 0; i < 40; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`waited in vain for: ${what}`);
}

// ---- who gets in ----

test('signed out: public pages open, private pages ask for a login, API routes say 401', async () => {
  for (const p of ['/', '/about', '/privacy', '/pricing', '/sign-in']) assert.equal((await call('GET', p)).status, 200, p);
  for (const p of ['/items', '/settings', '/profile/edit', '/admin/health', '/sign-in-secret', '/aboutus']) {
    const r = await call('GET', p);
    assert.ok([307, 302].includes(r.status) && r.to.includes('/sign-in?next='), `${p}: ${r.status} ${r.to}`);
  }
  for (const p of ['/api/profile', '/api/anything', '/api/paid-sample']) assert.equal((await call('GET', p)).status, 401, p);
  // A made-up bearer header opens nothing.
  for (const p of ['/api/profile', '/api/paid-sample', '/api/newsletter']) {
    assert.equal((await call('GET', p, { headers: { authorization: 'Bearer made-up' } })).status, 401, p);
  }
});

test('a real access token works on the profile route, and only there', async () => {
  const a = await person();
  const headers = { authorization: `Bearer ${a.token}` };
  const mine = await call('GET', '/api/profile', { headers });
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.data.user.id, a.id);
  const other = await call('GET', '/api/paid-sample', { headers });
  assert.deepEqual([other.status, other.data], [401, { error: 'Unauthorized' }]);
});

test('someone who has not finished their profile is sent to it, on pages and on API routes', async () => {
  const a = await person({ onboarded: false });
  const page = await call('GET', '/items', { as: a });
  assert.match(page.to, /\/profile\/edit$/);
  const api = await call('GET', '/api/paid-sample', { as: a });
  assert.deepEqual([api.status, api.data], [403, { error: 'onboarding_required' }]);
  const saved = await call('PATCH', '/api/profile', { as: a, body: { display_name: 'Ann' } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await call('GET', '/items', { as: a })).status, 200);
});

test('admin pages: a member gets "not found", an admin gets in', async () => {
  const [member, boss] = [await person(), await person({ admin: true })];
  assert.equal((await call('GET', '/admin/health', { as: member })).status, 404);
  assert.equal((await call('GET', '/admin/health', { as: boss })).status, 200);
  assert.doesNotMatch((await call('GET', '/settings', { as: member })).text, /href="\/admin/);
  assert.match((await call('GET', '/settings', { as: boss })).text, /href="\/admin/);
});

// ---- sign-up and passwords ----

test('sign-up refuses the owner\'s address in any letter case, and never touches an existing account', async () => {
  for (const email of ['owner@example.com', 'Owner@Example.com']) {
    assert.equal((await call('POST', '/api/auth/signup', { body: { email, password: PASSWORD } })).status, 409, email);
  }
  const a = await person();
  assert.equal(outside.state.users.get(a.id).password, PASSWORD);
  const again = await call('POST', '/api/auth/signup', { body: { email: a.email, password: 'Another-pass-77' } });
  assert.equal(again.status, 409);
  assert.equal(outside.state.users.get(a.id).password, PASSWORD);
  assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'x@example.com', password: PASSWORD }, headers: { origin: 'https://evil.example' } })).status, 403);
});

test('sign-up from one address stops after ten tries', async () => {
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call('POST', '/api/auth/signup', { from: '10.9.9.9', body: { email: `many-${i}@example.com`, password: PASSWORD } })).status);
  assert.deepEqual(statuses, [...Array(10).fill(200), 429, 429]);
});

test('forgot password: a link to this site only, the same answer for everyone, and a limit', async () => {
  const a = await person();
  const known = await call('POST', '/api/auth/forgot-password', { body: { email: a.email }, headers: { 'x-forwarded-host': 'evil.example' } });
  const unknown = await call('POST', '/api/auth/forgot-password', { body: { email: 'nobody@example.com' } });
  assert.deepEqual([known.status, known.data], [unknown.status, unknown.data]);
  await until(() => mailTo(a.email).length === 1, 'the reset email');
  const link = /href="([^"]+)"/.exec(mailTo(a.email)[0].html)[1];
  assert.ok(link.startsWith(`${APP}/auth/confirm?token_hash=`), link);
  assert.equal(mailTo('nobody@example.com').length, 0);
  let last;
  for (let i = 0; i < 21; i++) last = await call('POST', '/api/auth/forgot-password', { from: '10.8.8.8', body: { email: 'nobody@example.com' } });
  assert.equal(last.status, 429);
});

// ---- whose data ----

test('people read and change only their own rows', async () => {
  const [a, b] = [await person(), await person()];
  await call('PATCH', '/api/profile', { as: a, body: { display_name: 'Only A' } });
  assert.equal(rows(`select display_name from public.profiles where id = '${b.id}'`)[0].display_name, 'P');
  const direct = (who, url, init = {}) => fetch(`http://127.0.0.1:${OUTSIDE_PORT}/rest/v1/${url}`, { ...init, headers: { apikey: APP_ENV.NEXT_PUBLIC_SUPABASE_ANON_KEY, authorization: `Bearer ${who.token}`, 'content-type': 'application/json', prefer: 'return=representation' } }).then((r) => r.json());
  assert.deepEqual((await direct(b, 'profiles?select=id')).map((p) => p.id), [b.id]);
  const [item] = await direct(a, 'items', { method: 'POST', body: JSON.stringify({ title: 'Mine' }) });
  assert.equal(item.title, 'Mine');
  assert.deepEqual(await direct(b, `items?id=eq.${item.id}`), []);
  assert.deepEqual(await direct(b, `items?id=eq.${item.id}`, { method: 'DELETE' }), []);
  assert.equal((await direct(b, `profiles?id=eq.${b.id}`, { method: 'PATCH', body: JSON.stringify({ is_admin: true }) })).code, '42501');
});

test('deleting an account needs the word, and then really removes everything', async () => {
  const a = await person();
  outside.db.sql(`insert into public.items (user_id, title) values ('${a.id}', 'x')`);
  for (const confirm of ['', 'delete it', undefined]) assert.equal((await call('POST', '/api/account/delete', { as: a, body: { confirm } })).status, 400);
  assert.ok(outside.state.users.has(a.id));
  assert.equal((await call('POST', '/api/account/delete', { as: a, body: { confirm: 'DELETE' }, headers: { origin: 'https://evil.example' } })).status, 403);
  const done = await call('POST', '/api/account/delete', { as: a, body: { confirm: 'DELETE' } });
  assert.equal(done.status, 200, done.text);
  assert.ok(!outside.state.users.has(a.id));
  assert.deepEqual(rows(`select id from public.items where user_id = '${a.id}'`), []);
});

// ---- money ----

const now = () => Math.floor(Date.now() / 1000);
function subscribe(who, { daysAgo = 1 } = {}) {
  const start = now() - daysAgo * 86400;
  const sub = {
    id: `sub_${randomUUID().slice(0, 8)}`, object: 'subscription', status: 'active', customer: `cus_${who.id.slice(0, 8)}`, start_date: start, currency: 'eur', cancel_at_period_end: false,
    metadata: { user_id: who.id, plan_id: 'pro', shipyard_app: 'real-app' },
    items: { data: [{ current_period_end: start + 30 * 86400, price: { id: 'price_pro', lookup_key: 'real-app_pro_monthly', metadata: {} } }] },
  };
  outside.state.customers.set(sub.customer, { id: sub.customer, object: 'customer' });
  outside.state.subscriptions.set(sub.id, sub);
  outside.state.invoices.push({ id: `in_${sub.id}`, object: 'invoice', customer: sub.customer, status: 'paid', amount_paid: 900, currency: 'eur', payments: { data: [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_1' } }] } });
  return sub;
}
async function tellApp(type, object, id = `evt_${randomUUID()}`) {
  const body = JSON.stringify({ id, object: 'event', type, created: now(), livemode: false, data: { object } });
  const t = now();
  const v1 = createHmac('sha256', APP_ENV.STRIPE_WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return call('POST', '/api/billing/webhook', { body, headers: { 'stripe-signature': `t=${t},v1=${v1}` } });
}
const paid = (who) => call('GET', '/api/paid-sample', { as: who }).then((r) => r.status);

test('one payment gives the plan to the person who paid and to nobody else', async () => {
  const [a, b, c] = [await person(), await person(), await person()];
  assert.equal(await paid(a), 402);
  assert.equal((await tellApp('customer.subscription.created', subscribe(b))).status, 200);
  const event = `evt_${randomUUID()}`;
  const sub = subscribe(a);
  const first = await tellApp('customer.subscription.created', sub, event);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([await paid(a), await paid(b), await paid(c)], [200, 200, 402]);
  // The same message again changes nothing, and is recognised.
  assert.equal(rows(`select count(*)::int as n from public.stripe_events where id = '${event}'`)[0].n, 1);
  const asked = outside.state.stripe.length;
  assert.equal((await tellApp('customer.subscription.created', sub, event)).status, 200);
  assert.equal(outside.state.stripe.length, asked, 'a repeated message asks Stripe nothing');
  // Cancelled: the plan ends for this person only.
  sub.status = 'canceled';
  await tellApp('customer.subscription.deleted', sub);
  assert.deepEqual([await paid(a), await paid(b)], [402, 200]);
  assert.equal((await call('POST', '/api/billing/webhook', { body: '{}', headers: { 'stripe-signature': 't=1,v1=00' } })).status, 400);
});

test('a message the database could not store is an error, so Stripe sends it again', async () => {
  const a = await person();
  outside.db.sql('alter table public.subscriptions rename to subscriptions_away');
  try {
    assert.equal((await tellApp('customer.subscription.created', subscribe(a))).status, 500);
  } finally {
    outside.db.sql('alter table public.subscriptions_away rename to subscriptions');
  }
});

test('checkout: only signed in, only from this site, never a second subscription', async () => {
  const a = await person();
  const body = { planId: 'pro' };
  assert.equal((await call('POST', '/api/billing/checkout', { body })).status, 401);
  assert.equal((await call('POST', '/api/billing/portal', { body: {} })).status, 401);
  assert.equal((await call('POST', '/api/billing/checkout', { as: a, body, headers: { origin: 'https://evil.example' } })).status, 403);
  const go = await call('POST', '/api/billing/checkout', { as: a, body });
  assert.deepEqual([go.status, go.data], [200, { url: 'https://checkout.stripe.test/pay' }], go.text);
  const sent = outside.state.stripe.findLast((c) => c.route === 'POST /v1/checkout/sessions').form;
  assert.equal(sent.client_reference_id, a.id);
  // Paid at Stripe, but the message to the app is still on its way: asked again, Stripe knows.
  const customer = rows(`select stripe_customer_id as c from public.billing_customers where user_id = '${a.id}'`)[0].c;
  const sub = subscribe(a);
  sub.customer = customer;
  outside.state.checkouts.length = 0;
  assert.equal((await call('POST', '/api/billing/checkout', { as: a, body })).status, 409);
  await tellApp('customer.subscription.created', sub);
  assert.equal((await call('POST', '/api/billing/checkout', { as: a, body })).status, 409);
  assert.equal((await call('POST', '/api/billing/portal', { as: a, body: {} })).status, 200);
});

test('withdrawing in the first 14 days ends the subscription at Stripe and pays back; later it does not', async () => {
  const [a, late] = [await person(), await person()];
  const [sub, old] = [subscribe(a), subscribe(late, { daysAgo: 20 })];
  for (const s of [sub, old]) await tellApp('customer.subscription.created', s);
  const post = (as, headers) => call('POST', '/api/billing/withdraw', { as, body: {}, headers });
  assert.equal((await post(undefined)).status, 401);
  assert.equal((await post(a, { origin: 'https://evil.example' })).status, 403);
  assert.equal(sub.status, 'active');
  assert.equal((await post(late)).status, 400);
  assert.equal(old.status, 'active');
  const done = await post(a);
  assert.equal(done.status, 200, done.text);
  assert.equal(sub.status, 'canceled');
  assert.ok(done.data.refunded && done.data.refundCents > 800, done.text);
  assert.equal(outside.state.stripe.findLast((c) => c.route === 'POST /v1/refunds').form.amount, String(done.data.refundCents));
});

test('deleting an account also ends its subscription', async () => {
  const a = await person();
  const sub = subscribe(a);
  await tellApp('customer.subscription.created', sub);
  assert.equal((await call('POST', '/api/account/delete', { as: a, body: { confirm: 'DELETE' } })).status, 200);
  assert.equal(sub.status, 'canceled');
});

// ---- the list and the error log ----

test('the newsletter list is for admins, and one click takes a person off it', async () => {
  const [boss, a] = [await person({ admin: true }), await person()];
  assert.equal((await call('GET', '/api/newsletter/admin', { as: a })).status, 404);
  assert.equal((await call('GET', '/api/newsletter/admin')).status, 401);
  assert.equal((await call('GET', '/api/newsletter/admin', { as: boss })).status, 200);
  // The app keeps only the hash of the token in a person's email.
  const core = await import(pathToFileURL(path.join(DIR, 'src/lib/newsletter/core.mjs')).href);
  const token = 'a1B2'.repeat(11).slice(0, 43);
  assert.ok(core.looksLikeToken(token));
  outside.db.sql(`insert into public.newsletter_subscribers (user_id, email, status, consent_at, consent_source, unsubscribe_token_hash) values ('${a.id}', '${a.email}', 'subscribed', now(), 'settings', '${core.hashToken(token)}')`);
  const status = () => rows(`select status from public.newsletter_subscribers where user_id = '${a.id}'`)[0].status;
  const mails = outside.state.emails.length;
  assert.equal((await call('POST', '/api/newsletter/admin', { as: a, body: { subject: 'News', bodyMd: 'Hello', test: false, sendId: randomUUID(), confirmCount: 1 } })).status, 404);
  assert.equal(outside.state.emails.length, mails);
  assert.equal((await call('POST', `/api/newsletter/unsubscribe?token=${'x'.repeat(43)}`)).status, 404);
  await call('GET', `/api/newsletter/unsubscribe?token=${token}`);
  assert.equal(status(), 'subscribed', 'a mail scanner that opens the link changes nothing');
  assert.equal((await call('POST', `/api/newsletter/unsubscribe?token=${token}`)).status, 200);
  assert.equal(status(), 'unsubscribed');
});

test('the scheduled check needs its secret', async () => {
  assert.equal((await call('GET', '/api/ops/summary')).status, 401);
  assert.equal((await call('GET', '/api/ops/summary', { headers: { 'x-cron-secret': 'wrong' } })).status, 401);
  assert.equal((await call('GET', '/api/ops/summary', { headers: { 'x-cron-secret': APP_ENV.CRON_SECRET } })).status, 200);
});

test('nothing was asked of the outside that the stand-in does not know', () => {
  assert.deepEqual(outside.state.unknown, []);
});
