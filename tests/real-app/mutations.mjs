// Do the behaviour tests notice when the app is broken? Plants known mistakes in a throwaway sample app and checks that
// the named test fails for each. Slow (a few minutes), so it runs once a week and before big releases.
// Usage: node tests/real-app/mutations.mjs <folder>/real-app   (made with make.mjs --no-checks; its files are put back)
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = 'signed out: public pages open';
const TOKEN = 'a real access token works';
const SETUP = 'someone who has not finished';
const ADMIN = 'admin pages';
const SIGNUP = 'sign-up refuses the owner';
const SIGNUP_LIMIT = 'sign-up from one address';
const FORGOT = 'forgot password';
const ROWS = 'people read and change only';
const DELETE = 'deleting an account needs';
const PAY = 'one payment gives the plan';
const STORE = 'a message the database could not store';
const CHECKOUT = 'checkout: only signed in';
const WITHDRAW = 'withdrawing in the first 14 days';
const LETTER = 'the newsletter list is for admins';
const CRON = 'the scheduled check needs';

const B = 'src/lib/billing';
const API = 'src/app/api';
/** [test that must fail, file, right, wrong] */
export const MUTATIONS = [
  [SETUP, 'src/proxy.ts', 'if (!onboarded) {', 'if (false) {'],
  [TOKEN, 'src/proxy.ts', 'if (hasBearer && BEARER_API_PREFIXES.some((p) => matchesPrefix(pathname, p)))', 'if (hasBearer)'],
  [PUBLIC, 'src/proxy.ts', 'if (!user) {\n    // Never redirect', 'if (!user) return out.res;\n  if (!user) {\n    // Never redirect'],
  [PUBLIC, 'src/proxy.ts', 'pathname.startsWith(`${prefix}/`)', 'pathname.startsWith(prefix)'],
  [SIGNUP, 'src/lib/auth/server-signup.ts', 'const isOwner = trimmed ===', 'const isOwner = trimmed !=='],
  [SIGNUP, 'src/lib/auth/server-signup.ts', 'if (isOwner) return EXISTS;', ''],
  [SIGNUP, 'src/lib/auth/starter-signup.mjs', 'if (!found.pending) return EXISTS;', ''],
  [SIGNUP_LIMIT, `${API}/auth/signup/route.ts`, 'if (wait > 0) {', 'if (wait > 1e9) {'],
  [FORGOT, `${API}/auth/forgot-password/route.ts`, 'if (wait > 0) {', 'if (wait > 1e9) {'],
  [FORGOT, `${API}/auth/forgot-password/route.ts`, 'const link = `${SITE_URL}/', 'const link = `https://evil.example/'],
  [DELETE, `${API}/account/delete/route.ts`, 'if (!isDeleteConfirmation(body?.confirm)) {', 'if (isDeleteConfirmation(body?.confirm)) {'],
  [DELETE, `${API}/account/delete/route.ts`, 'if (!isSameOrigin(', 'if (isSameOrigin('],
  [ADMIN, 'src/lib/session.ts', 'return data?.is_admin === true;', 'return data?.is_admin !== null;'],
  [ROWS, 'supabase/migrations/0001_profiles.sql', 'for select to authenticated using ((select auth.uid()) = id);', 'for select to authenticated using (true);'],
  [ROWS, 'supabase/migrations/0002_items.sql', 'for select to authenticated using (user_id = (select auth.uid()));', 'for select to authenticated using (true);'],
  [PAY, `${B}/store.ts`, '.update(record)\n        .eq("user_id", row.userId)\n        .or(', '.update(record)\n        .or('],
  [PAY, `${B}/store.ts`, 'return Boolean(data);', 'return false;'],
  [PAY, `${B}/entitlement.ts`, 'if (!isPaidPlan(plan)) {', 'if (false) {'],
  [STORE, `${B}/store.ts`, 'if (readError) throw new Error(readError.message);', 'if (readError) return "stale";', 'if (error) throw new Error(error.message);\n      return data && rowIsForMode(data, live) ? data : null;', 'return data && rowIsForMode(data, live) ? data : null;'],
  [CHECKOUT, `${API}/billing/checkout/route.ts`, 'if (hasLiveSubscription(', 'if (false && hasLiveSubscription('],
  [CHECKOUT, `${API}/billing/checkout/route.ts`, 'if (isPaidPlan(current)) {', 'if (false) {', 'if (hasLiveSubscription(', 'if (false && hasLiveSubscription('],
  [CHECKOUT, `${API}/billing/checkout/route.ts`, 'if (!isSameOrigin(', 'if (isSameOrigin('],
  [WITHDRAW, `${API}/billing/withdraw/route.ts`, 'if (!withinWithdrawalWindow(', 'if (withinWithdrawalWindow('],
  [WITHDRAW, `${API}/billing/withdraw/route.ts`, 'await stripe.subscriptions.cancel(live.id, { prorate: false, invoice_now: false });', ''],
  [WITHDRAW, `${API}/billing/withdraw/route.ts`, 'if (!isSameOrigin(', 'if (isSameOrigin('],
  [LETTER, `${API}/newsletter/admin/route.ts`, 'if (!(await getNewsletterAdmin())) return notFound();', ''],
  [LETTER, `${API}/newsletter/unsubscribe/route.ts`, 'const result = await unsubscribeByToken(token);', 'const result: string = "ok";'],
  [CRON, `${API}/ops/summary/route.ts`, 'if (!access.ok)', 'if (access.status === 404)'],
];

/** Mistakes for different tests are planted together; two for the same test never are. */
export function groups(list) {
  const out = [];
  for (const m of list) {
    const free = out.find((g) => !g.some(([test, file]) => test === m[0] || file === m[1]));
    if (free) free.push(m);
    else out.push([m]);
  }
  return out;
}

function main([dir]) {
  if (!dir) {
    process.stderr.write('Usage: node tests/real-app/mutations.mjs <folder>/real-app\n');
    return 2;
  }
  for (const [, file, ...pairs] of MUTATIONS) {
    for (let i = 0; i < pairs.length; i += 2) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      if (!text.includes(pairs[i])) throw new Error(`${file} no longer has: ${pairs[i]}`);
    }
  }
  const run = () => spawnSync(process.execPath, ['--test', path.join(path.dirname(fileURLToPath(import.meta.url)), 'behaviour.test.mjs')], { encoding: 'utf8', env: { ...process.env, SHIPYARD_REAL_APP: path.resolve(dir), SHIPYARD_REAL_APP_DEV: '1' }, maxBuffer: 1 << 28 }).stdout;
  const healthy = run();
  if (/^not ok/m.test(healthy)) {
    process.stdout.write(`The healthy app already fails:\n${healthy.split('\n').filter((l) => l.startsWith('not ok')).join('\n')}\n`);
    return 1;
  }
  let missed = 0;
  for (const group of groups(MUTATIONS)) {
    const before = new Map();
    let out;
    try {
      for (const [, file, ...pairs] of group) {
        const full = path.join(dir, file);
        let text = readFileSync(full, 'utf8');
        before.set(full, text);
        for (let i = 0; i < pairs.length; i += 2) {
          const next = text.replace(pairs[i], () => pairs[i + 1]);
          if (next === text) throw new Error(`${file}: the mistake changes nothing`);
          text = next;
        }
        writeFileSync(full, text);
      }
      out = run();
    } finally {
      for (const [full, text] of before) writeFileSync(full, text);
    }
    for (const [test, file, right] of group) {
      const caught = new RegExp(`^not ok \\d+ - ${test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(out);
      if (!caught) missed += 1;
      process.stdout.write(`${caught ? 'caught' : 'MISSED'}  ${file}: ${String(right).split('\n')[0].slice(0, 80)}\n`);
    }
  }
  process.stdout.write(missed ? `${missed} planted mistakes were not noticed.\n` : `All ${MUTATIONS.length} planted mistakes were noticed.\n`);
  return missed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
