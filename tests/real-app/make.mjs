// Makes the app a student would get, with every add-on, and checks it the way a student's own app is checked:
// types, style, tests and a full build. Usage: node tests/real-app/make.mjs <new folder> [--no-checks]
// The folder then works for behaviour.test.mjs (SHIPYARD_REAL_APP=<folder>/real-app).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANON, SERVER } from './outside.mjs';

export const APP_PORT = 3977;
export const OUTSIDE_PORT = 54399;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** What the app's hosting would hold. */
export const APP_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${OUTSIDE_PORT}`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON,
  SUPABASE_SERVICE_ROLE_KEY: SERVER,
  NEXT_PUBLIC_SUPABASE_SCHEMA: 'public',
  NEXT_PUBLIC_SITE_URL: `http://localhost:${APP_PORT}`,
  NEXT_PUBLIC_SIGNUP_MODE: 'starter',
  ADMIN_EMAIL: 'owner@example.com',
  RESEND_API_KEY: 're_realapp_not_a_key',
  RESEND_FROM: 'App <hello@example.com>',
  STRIPE_SECRET_KEY: 'sk_test_realapp',
  STRIPE_WEBHOOK_SECRET: 'whsec_realapp',
  CRON_SECRET: 'real-app-cron-secret',
  NEXT_TELEMETRY_DISABLED: '1',
};

// requirePaid has no caller in the template: this is the route a student would write.
const PAID_ROUTE = `import { NextResponse } from "next/server";
import { requirePaid } from "@/lib/billing/entitlement";

export async function GET() {
  const gate = await requirePaid();
  if (!gate.ok) return gate.response;
  return NextResponse.json({ plan: gate.plan.id });
}
`;

function main([target, flag]) {
  if (!target) {
    process.stderr.write('Usage: node tests/real-app/make.mjs <new folder> [--no-checks]\n');
    return 2;
  }
  const parent = path.resolve(target);
  mkdirSync(parent, { recursive: true });
  const dir = path.join(parent, 'real-app');
  const home = mkdtempSync(path.join(os.tmpdir(), 'shipyard-real-home-'));
  const step = (label, cmd, args, cwd = dir) => {
    const started = Date.now();
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, SHIPYARD_HOME: home, ...APP_ENV }, maxBuffer: 1 << 28 });
    const took = `${Math.round((Date.now() - started) / 1000)} s`;
    if (r.status === 0) return void process.stdout.write(`ok    ${label} (${took})\n`);
    process.stdout.write(`FAIL  ${label} (${took})\n${`${r.stdout}\n${r.stderr}`.trim().slice(-6000)}\n`);
    process.exit(1);
  };
  const script = (n) => path.join(ROOT, 'scripts', n);
  step('make the app', process.execPath, [script('scaffold.mjs'), 'real-app', '--name', 'Real App', '--description', 'An app made by the tests', '--dir', parent, '--layout', 'bottom-nav'], ROOT);
  for (const m of ['billing', 'newsletter', 'errors']) step(`add ${m}`, process.execPath, [script('add-module.mjs'), dir, m], ROOT);
  mkdirSync(path.join(dir, 'src/app/api/paid-sample'), { recursive: true });
  writeFileSync(path.join(dir, 'src/app/api/paid-sample/route.ts'), PAID_ROUTE);
  step('npm install', 'npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts']);
  if (flag === '--no-checks') return 0;
  step('types', 'npm', ['run', 'typecheck']);
  step('style', 'npm', ['run', 'lint']);
  step('tests', 'npm', ['test']);
  step('build', 'npm', ['run', 'build']);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
