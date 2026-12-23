// Check (no network): the privacy rules in the migration files. Uses the same rules as the app's own test
// (tests/schema-rules-lib.mjs), so a table without row level security or a rule that lets everyone in is reported even
// when nobody listed the table, and even when the live checks can not run.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { findProblems } from '../../template/tests/schema-rules-lib.mjs';
import { pass, failed, skip } from './util.mjs';

export async function check(ctx) {
  const name = 'database';
  const dir = path.join(ctx.appDir, 'supabase', 'migrations');
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
  if (files.length === 0) return skip(name, 'there are no files in supabase/migrations');
  const sql = (await Promise.all(files.map((f) => readFile(path.join(dir, f), 'utf8')))).join('\n;\n');
  let isolation;
  try {
    isolation = JSON.parse(await readFile(path.join(ctx.appDir, 'supabase', 'isolation.json'), 'utf8'));
    if (!Array.isArray(isolation)) throw new Error('not a list');
  } catch {
    return failed(name, 'supabase/isolation.json could not be read', ['supabase/isolation.json is missing or not a valid list. It must name every table, as [{ "table": "...", "ownerColumn": "..." }]']);
  }
  const problems = findProblems(sql, isolation.filter((e) => e && typeof e === 'object'));
  if (problems.length > 0) return failed(name, `${problems.length} problem${problems.length === 1 ? '' : 's'} in the database files`, problems);
  return pass(name, 'the database files keep data private', [`checked ${files.length} migration file${files.length === 1 ? '' : 's'}`]);
}
