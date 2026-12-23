#!/usr/bin/env node
// Lists slow (per-row) row policies and the Supabase performance advisor's findings for an app's live project.
// Reads SUPABASE_ACCESS_TOKEN from the keys file itself (never printed, never on a command line) and the
// project from the app's .shipyard-app.json. Exit code 1 when a per-row policy is found, so flows can gate on it.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, isMain, resolveAppDir, readAppConfig, ProvisionError } from './provision/common.mjs';
import { getSecret as realGetSecret } from './lib/secrets.mjs';
import * as log from './lib/log.mjs';

const HELP = `
Find slow row policies in an app's live Supabase project.

Usage:
  node rls-speed.mjs <app folder> [--json]
  node rls-speed.mjs --ref <project-ref> [--json]

Lists policies that run a function or a sign-in lookup once per row, and the Supabase performance
advisor's per-row and missing-index findings. Exit code 1 when a per-row policy is found.
For an app in a shared project only the app's own schema is listed.
Uses SUPABASE_ACCESS_TOKEN from the Shipyard keys file.
`;

const TIMEOUT_MS = 30_000;
const SQL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'review', 'references', 'rls-speed.sql');
const LINTS = ['auth_rls_initplan', 'unindexed_foreign_keys', 'multiple_permissive_policies'];

/** Plain words for a refused API call, without echoing what the server sent back. */
function apiProblem(status) {
  if (status === 401 || status === 403) return 'Supabase refused the access token. Make a new one at supabase.com/dashboard/account/tokens and put it in the keys file.';
  if (status === 404) return 'Supabase has no project with that reference. Check supabaseRef in .shipyard-app.json.';
  return `Supabase answered with an error (HTTP ${status}). Try again in a minute.`;
}

export async function rlsSpeed({ ref, schema }, { fetch = globalThis.fetch, getSecret = realGetSecret, sql } = {}) {
  if (!/^[a-z0-9]{10,40}$/.test(String(ref))) throw new ProvisionError(`"${ref}" is not a Supabase project reference (the short code in the dashboard address).`);
  const token = await getSecret('SUPABASE_ACCESS_TOKEN');
  const api = `https://api.supabase.com/v1/projects/${ref}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const query = sql ?? (await readFile(SQL_FILE, 'utf8'));
  const call = async (url, init = {}) => {
    try {
      return await fetch(url, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new ProvisionError('Supabase did not answer in time. Check the internet connection and try again.');
    }
  };
  const res = await call(`${api}/database/query`, { method: 'POST', body: JSON.stringify({ query }) });
  if (!res.ok) throw new ProvisionError(apiProblem(res.status));
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) throw new ProvisionError('Supabase sent back something other than a list of policies. Try again in a minute.');
  // The advisor is the second half of the check: if it does not answer, say so rather than report a clean result.
  let lints = [];
  let advisorChecked = false;
  const adv = await call(`${api}/advisors/performance`).catch(() => null);
  const advBody = adv?.ok ? await adv.json().catch(() => null) : null;
  if (advBody && typeof advBody === 'object') {
    advisorChecked = true;
    lints = (Array.isArray(advBody.lints) ? advBody.lints : []).filter((l) => LINTS.includes(l.name));
  }
  // In a shared project the lists cover every app in it. Only this app's own schema is its business: "fixing" the others
  // would rewrite the privacy rules of someone else's live app.
  const mine = (name) => !schema || name === schema;
  lints = lints.filter((l) => mine(l.metadata?.schema ?? (schema && String(l.detail ?? '').includes(`\`${schema}.`) ? schema : undefined)));
  const policies = rows.filter((r) => mine(r.schemaname)).map((r) => ({ schema: r.schemaname, table: r.tablename, policy: r.policyname, cmd: r.cmd, condition: String(r.condition ?? '').trim() }));
  const advisor = lints.map((l) => ({ name: l.name, detail: l.detail ?? l.title ?? '' }));
  // Per-row policies and missing indexes on foreign keys fail the check; overlapping policies are only listed.
  const failing = policies.length + advisor.filter((l) => l.name === 'auth_rls_initplan' || l.name === 'unindexed_foreign_keys').length;
  return { ok: failing === 0 && advisorChecked, policies, advisor, advisorChecked };
}

export async function main(args, deps = {}) {
  let ref = args.ref;
  let schema;
  if (!ref) {
    const appDir = await resolveAppDir(args._[0]);
    const config = await readAppConfig(appDir);
    ref = config.supabaseRef;
    if (config.shared) schema = config.schema;
    if (!ref) throw new ProvisionError('This app has no Supabase project yet. Run provision-supabase.mjs first.');
  }
  const r = await rlsSpeed({ ref, schema }, deps);
  for (const p of r.policies) log.warn(`per-row policy ${p.schema}.${p.table} "${p.policy}" (${p.cmd}): ${p.condition}`);
  for (const l of r.advisor) log.warn(`advisor ${l.name}: ${l.detail}`);
  if (!r.advisorChecked) log.warn('The Supabase performance advisor did not answer, so missing indexes were not checked. Run this again in a minute.');
  else if (r.policies.length + r.advisor.length === 0) log.ok('No per-row policies found.');
  return r;
}

if (isMain(import.meta.url)) {
  runCli({ argv: process.argv.slice(2), spec: { string: ['ref'] }, help: HELP, main: (args) => main(args) });
}
