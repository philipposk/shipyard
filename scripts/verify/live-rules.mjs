// Reads the privacy rules as they are in the live database right now, not as the migration files describe them:
// a rule changed in the Supabase dashboard is in no file. Needs the owner's Supabase access token; without it the
// caller says so and relies on the migration files (the `database` check) and on the two-user test.
import { getSecret as realGetSecret } from '../lib/secrets.mjs';
import * as api from '../lib/supabase-api.mjs';

const literal = (s) => `'${String(s).replace(/'/g, "''")}'`;

export const liveRulesSql = (schema) => `
select 'table' as kind, c.relname as name, case when c.relrowsecurity then 'on' else 'off' end as detail, null as cmd, null as using_expr, null as check_expr
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = ${literal(schema)} and c.relkind in ('r','p')
   and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
union all
select 'policy', p.tablename, p.policyname, p.cmd, p.qual, p.with_check
  from pg_policies p
 where p.schemaname = ${literal(schema)} and p.permissive = 'PERMISSIVE' and p.roles && array['public','anon','authenticated']::name[]
union all
select 'column', g.table_name, g.column_name, null, null, null
  from information_schema.column_privileges g
 where g.table_schema = ${literal(schema)} and g.grantee in ('authenticated','anon') and g.privilege_type = 'UPDATE'
   and g.column_name = 'is_admin'`;

/** Rows of liveRulesSql, or { reason } in plain words when they could not be read. */
export async function readLiveRules(app, schema, { getSecret = realGetSecret, fetch, sleep } = {}) {
  if (!app?.supabaseRef) return { reason: 'the Supabase project of this app is not in your Shipyard profile' };
  const token = await Promise.resolve(getSecret('SUPABASE_ACCESS_TOKEN')).catch(() => null);
  if (!token) return { reason: 'there is no Supabase access token in your Shipyard keys' };
  try {
    const rows = await api.runSql({ token, fetch, sleep }, app.supabaseRef, liveRulesSql(schema));
    return Array.isArray(rows) ? { rows } : { reason: 'Supabase gave no answer' };
  } catch {
    return { reason: 'Supabase did not accept the question' };
  }
}

const always = (expr) => /^\(*\s*true\s*\)*$/i.test(expr ?? '');
const DOES = { INSERT: 'create rows in someone else\'s name', UPDATE: 'change everyone\'s rows', DELETE: 'delete everyone\'s rows', SELECT: 'read everyone\'s rows', ALL: 'read and change everyone\'s rows' };

/** Problems in the live rules. `isolation` is the parsed supabase/isolation.json. Pure: exported for tests. */
export function judgeLiveRules(rows, isolation) {
  const entry = new Map(isolation.map((e) => [e.table, e]));
  const problems = [];
  for (const r of rows) {
    if (r.kind === 'table' && r.detail === 'off') problems.push(`${r.name}: privacy rules (row level security) are switched off in the live database`);
    if (r.kind === 'policy' && (always(r.using_expr) || always(r.check_expr))) {
      if (r.cmd === 'SELECT' && entry.get(r.name)?.sharedRead) continue;
      problems.push(`${r.name}: the rule "${r.detail}" is just "true", so people can ${DOES[r.cmd] ?? 'use everyone\'s rows'}. Limit it to the owner`);
    }
    if (r.kind === 'column') problems.push(`${r.name}: signed-in people may change the column ${r.detail} themselves. Take that permission away (see 0001_profiles.sql)`);
  }
  return problems;
}
