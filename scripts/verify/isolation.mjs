// Check: one user can never see or change another user's data.
// For every table listed in supabase/isolation.json it makes two throwaway users. User A gets a row; then
// user B and an anonymous visitor try to read, change and delete it. All of that must fail.
// "Must fail" is taken literally: after every attempt the row is looked up again with the secret key, and an answer
// that is neither "no rows" nor "refused" (a timeout, a database error) counts as not tested, never as safe.
// It also asks the live database which tables it has, so a table nobody listed is noticed.
// Rows and users are removed at the end, also when the check is stopped with Ctrl-C.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pass, failed, skip } from './util.mjs';
import { createSupabase, supabaseFromEnv, randomPassword, randomTestEmail, isIdentifier, withCleanup } from './supabase.mjs';
import { sharedProjectGate, isSharedApp } from './shared-guard.mjs';
import { readLiveRules, judgeLiveRules } from './live-rules.mjs';

const MARK = 'shipyard-isolation-test';
const SKIP_COLUMNS = new Set(['id', 'created_at', 'updated_at']);
/** Columns people must never be able to change on their own row, wherever they appear. */
const ALWAYS_PROTECTED = ['is_admin'];
/** Tables that are not the app's own: Shipyard's list of migrations and what database extensions add. */
const NOT_APP_TABLE = /^_|^(?:spatial_ref_sys|geometry_columns|geography_columns|pg_stat_statements(?:_info)?)$/;

async function readEntries(appDir) {
  let text;
  try {
    text = await readFile(path.join(appDir, 'supabase', 'isolation.json'), 'utf8');
  } catch {
    return { error: 'supabase/isolation.json is missing. List every table that holds user data in it, as [{ "table": "...", "ownerColumn": "..." }]' };
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return { error: 'supabase/isolation.json is not valid JSON' };
  }
  if (!Array.isArray(list) || list.length === 0) return { error: 'supabase/isolation.json has no tables listed' };
  for (const e of list) {
    if (e && isIdentifier(e.table) && typeof e.noOwner === 'string' && e.noOwner.trim().length >= 10) continue;
    if (!e || !isIdentifier(e.table) || !isIdentifier(e.ownerColumn)) {
      return { error: 'every entry in supabase/isolation.json needs a "table" and an "ownerColumn" (letters, digits and underscores only), or "noOwner" with the reason why its rows belong to nobody' };
    }
  }
  return { list };
}

/** Ways to create a row for user A, tried in order. An entry can give its own with "insert". */
function insertCandidates(entry, userId) {
  const owner = { [entry.ownerColumn]: userId };
  if (entry.insert && typeof entry.insert === 'object') return [{ ...entry.insert, ...owner }];
  return [{ ...owner, title: MARK }, { ...owner, name: MARK }, { ...owner, body: MARK }, { ...owner, content: MARK }, owner];
}

/** Columns we can try to change on a row, most likely first. */
function editableColumns(row, ownerColumn) {
  const cols = Object.keys(row).filter((k) => k !== ownerColumn && !SKIP_COLUMNS.has(k) && !k.endsWith('_id') && isIdentifier(k));
  const strings = cols.filter((k) => typeof row[k] === 'string');
  const empty = cols.filter((k) => row[k] === null);
  return [...strings, ...empty].slice(0, 5);
}

/**
 * What an answer says about privacy: 'rows' (something came back), 'none' (allowed, but nothing there), 'refused'
 * (not allowed), or 'unknown' (an error, a timeout: it proves nothing). Pure: exported for tests.
 */
export function outcome(res) {
  if (res.ok) return res.rows.length > 0 ? 'rows' : 'none';
  return res.status === 401 || res.status === 403 ? 'refused' : 'unknown';
}

/** A different value of the same kind, for trying to change a protected column. */
const otherValue = (v) => (typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : MARK);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function testTable(sb, entry, A, B) {
  const { table, ownerColumn } = entry;
  const oc = encodeURIComponent(ownerColumn);
  const ownedByA = `${oc}=eq.${encodeURIComponent(A.id)}`;
  const problems = [];
  const notes = [];
  const warnings = [];
  let created = false;
  const server = { server: true };
  /** A's rows as they really are, read with the secret key. null = could not be read. */
  const truth = async () => {
    const res = await sb.rest(table, { query: `select=*&${ownedByA}`, as: server });
    return res.ok ? res.rows : null;
  };
  const untested = (what, res) => problems.push(`${table}: could not test whether ${what} (${sb.redact(res.error ?? 'no answer')}). An error is not proof that the data is safe`);

  // 1. User A needs a row to protect. The sign-up trigger may have made one already (profiles).
  // Tables only the server may write to (payments, email list) are marked "seed": "server": the row is made with the
  // secret key, because signed-in people are not allowed to write there, and that is exactly what we want to keep.
  const serverSeeded = entry.seed === 'server';
  const asOwner = serverSeeded ? server : { token: A.token };
  let rowA = null;
  if (serverSeeded) {
    const body = { ...(entry.insert && typeof entry.insert === 'object' ? entry.insert : {}), [ownerColumn]: A.id };
    const res = await sb.rest(table, { method: 'POST', body, as: server, prefer: 'return=representation' });
    if (!res.ok || res.rows.length === 0) {
      return {
        problems: [`${table}: could not create a test row with the secret key (${res.error}). Check the "insert" example for this table in supabase/isolation.json.`],
        notes, warnings,
      };
    }
    rowA = res.rows[0];
    created = true;
    entry._body = body;
  } else {
    const existing = await sb.rest(table, { query: `select=*&${ownedByA}&limit=1`, as: { token: A.token } });
    if (existing.ok && existing.rows.length > 0) {
      rowA = existing.rows[0];
    } else {
      let lastError = existing.error;
      for (const body of insertCandidates(entry, A.id)) {
        const res = await sb.rest(table, { method: 'POST', body, as: { token: A.token }, prefer: 'return=representation' });
        if (res.ok && res.rows.length > 0) {
          rowA = res.rows[0];
          created = true;
          entry._body = body;
          break;
        }
        lastError = res.error;
      }
      if (!rowA) {
        return {
          problems: [`${table}: could not create a test row (${lastError}). Add an "insert" example to this entry in supabase/isolation.json, e.g. { "table": "${table}", "ownerColumn": "${ownerColumn}", "insert": { "title": "x" } }`],
          notes, warnings,
        };
      }
    }
  }
  if (!(await truth())?.length) {
    problems.push(`${table}: the secret key could not read the test row back, so nothing about this table could be proved. Check that service_role has a grant on it`);
    return { problems, notes, warnings };
  }

  // 2. User B must not see A's rows.
  const seeFiltered = await sb.rest(table, { query: `select=${oc}&${ownedByA}`, as: { token: B.token } });
  const seeAll = await sb.rest(table, { query: `select=${oc}&limit=1000`, as: { token: B.token } });
  const leaked = [...seeFiltered.rows, ...seeAll.rows].some((r) => r?.[ownerColumn] === A.id);
  const unknownRead = [seeFiltered, seeAll].find((r) => outcome(r) === 'unknown');
  if (entry.sharedRead) warnings.push(`${table}: every signed-in person can read all rows ("sharedRead" in supabase/isolation.json)`);
  else if (leaked) problems.push(`${table}: another signed-in user can read this user's rows. Add or fix the select policy (row level security)`);
  else if (unknownRead) untested('other users can read it', unknownRead);
  else notes.push('other users cannot read it');

  // 3. User B must not change A's rows. First prove the change works for A, so "0 rows" means something.
  let editColumn = null;
  for (const col of editableColumns(rowA, ownerColumn)) {
    const res = await sb.rest(table, { method: 'PATCH', query: ownedByA, body: { [col]: MARK }, as: asOwner, prefer: 'return=representation' });
    if (res.ok && res.rows.length > 0) {
      editColumn = col;
      break;
    }
  }
  if (!editColumn) {
    warnings.push(`${table}: found no column the owner can edit, so "other users cannot edit" was not tested`);
  } else {
    const res = await sb.rest(table, { method: 'PATCH', query: ownedByA, body: { [editColumn]: `${MARK}-by-b` }, as: { token: B.token }, prefer: 'return=minimal' });
    const now = await truth();
    if (now?.some((r) => r[editColumn] === `${MARK}-by-b`)) problems.push(`${table}: another signed-in user can edit this user's rows. Add or fix the update policy`);
    else if (outcome(res) === 'unknown' || !now) untested('other users can edit it', res);
    else notes.push('other users cannot edit it');
  }

  // 3b. Some columns are off limits even on your own row: nobody may make themselves an admin.
  const protectedColumns = [...new Set([...ALWAYS_PROTECTED, ...(Array.isArray(entry.protected) ? entry.protected : [])])].filter(isIdentifier);
  const kept = [];
  for (const col of protectedColumns) {
    const before = (await truth())?.[0];
    if (!before || !(col in before)) {
      if (!ALWAYS_PROTECTED.includes(col)) problems.push(`${table}: isolation.json protects the column "${col}", which this table does not have`);
      continue;
    }
    const res = await sb.rest(table, { method: 'PATCH', query: ownedByA, body: { [col]: otherValue(before[col]) }, as: { token: A.token }, prefer: 'return=minimal' });
    const after = (await truth())?.[0];
    if (after && !same(after[col], before[col])) {
      problems.push(`${table}: people can change "${col}" on their own row${col === 'is_admin' ? ', so anyone can make themselves an admin' : ''}. Give update permission only on the columns they may change (see 0001_profiles.sql)`);
      await sb.rest(table, { method: 'PATCH', query: ownedByA, body: { [col]: before[col] }, as: server, prefer: 'return=minimal' });
    } else if (!after || (!res.ok && outcome(res) === 'unknown' && res.status !== 400)) untested(`people can change "${col}"`, res);
    else kept.push(col);
  }
  if (kept.length > 0) notes.push(`nobody can change ${kept.join(', ')} themselves`);

  // 4. User B must not be able to create a row that belongs to A. The row is not asked back: that would need read
  // access too, and the refusal would come from the reading, not from the writing. Apps do not ask it back either.
  if (created) {
    const before = (await truth())?.length ?? 0;
    const spoof = await sb.rest(table, { method: 'POST', body: entry._body, as: { token: B.token }, prefer: 'return=minimal' });
    const after = (await truth())?.length;
    // 409 = the row broke a "must be unique" rule. Postgres looks at that only after the privacy rule said yes.
    if (after > before || spoof.ok || spoof.status === 409) problems.push(`${table}: a signed-in user can create rows in someone else's name. The insert policy needs "with check (${ownerColumn} = (select auth.uid()))"`);
    else if (after === undefined || (outcome(spoof) === 'unknown' && spoof.status !== 400)) untested('people can create rows in someone else\'s name', spoof);
    else notes.push('nobody can create rows in another user\'s name');
  }

  // 5. User B must not delete A's rows.
  const countBefore = (await truth())?.length ?? 0;
  const del = await sb.rest(table, { method: 'DELETE', query: ownedByA, as: { token: B.token }, prefer: 'return=minimal' });
  const left = await truth();
  if (left && left.length < countBefore) problems.push(`${table}: another signed-in user can delete this user's rows. Add or fix the delete policy`);
  else if (outcome(del) === 'unknown' || !left) untested('other users can delete it', del);
  else notes.push('other users cannot delete it');

  // 6. A visitor who is not signed in sees nothing.
  const anon = await sb.rest(table, { query: `select=${oc}&limit=5` });
  if (outcome(anon) === 'rows') problems.push(`${table}: visitors who are not signed in can read rows. Remove the public select policy or grant`);
  else if (outcome(anon) === 'unknown') untested('visitors who are not signed in can read it', anon);
  else notes.push('visitors who are not signed in see nothing');

  return { problems, notes, warnings };
}

/** Tables whose rows belong to nobody (a list of countries): visitors and members must not be able to write there. */
async function testNoOwner(sb, entry, A) {
  const res = await sb.rest(entry.table, { method: 'POST', body: entry.insert ?? {}, as: { token: A.token }, prefer: 'return=minimal' });
  if (outcome(res) === 'refused') return { problems: [], note: 'people cannot add rows' };
  return { problems: [`${entry.table}: people who are signed in may be able to add rows (the database answered ${res.status} instead of refusing). Take away insert, update and delete from authenticated`], note: null };
}

export async function check(ctx) {
  const name = 'isolation';
  const env = supabaseFromEnv(ctx.secrets);
  if (!env.ok) return skip(name, env.reason);

  // In a project shared with other apps: the schema setting must be right, and test users only on request.
  const gate = await sharedProjectGate(ctx, env, name);
  if (gate.stop) return gate.stop;

  const parsed = await readEntries(ctx.appDir);
  if (parsed.error) return failed(name, 'isolation list problem', [parsed.error]);

  const sb = createSupabase(env);
  const users = [];
  const details = [];
  const problems = [];
  const warnings = [...gate.warnings];
  const touched = [];
  let early = null; // set when the test can not go on; the result is built AFTER cleanup so cleanup problems are included

  // Every table in the live database must be on the list. An older app in the shared `public` schema is left out: the
  // other tables there belong to other apps.
  if (!(isSharedApp(ctx.app) && env.schema === 'public')) {
    const live = await sb.tableNames();
    if (!live) warnings.push('the database did not say which tables it has, so a table missing from supabase/isolation.json would go unnoticed');
    else {
      const listed = new Set(parsed.list.map((e) => e.table));
      const missing = live.filter((t) => !listed.has(t) && !NOT_APP_TABLE.test(t));
      for (const t of missing) problems.push(`${t}: this table is in the live database but not in supabase/isolation.json, so nobody checked who can read it. Add { "table": "${t}", "ownerColumn": "..." }, or "noOwner" with the reason if its rows belong to nobody`);
      if (missing.length === 0) details.push(`all ${live.length} tables in the live database are on the list`);
    }
    const rules = await (ctx.readLiveRules ?? readLiveRules)(ctx.app, env.schema);
    if (rules.rows) {
      const bad = judgeLiveRules(rules.rows, parsed.list);
      problems.push(...bad);
      if (bad.length === 0) details.push('no rule in the live database lets everyone in');
    } else warnings.push(`the rules in the live database could not be read (${rules.reason}); only what the two test users could do was checked`);
  }

  const removeEverything = async () => {
    // Remove test rows with the secret key (it skips privacy rules), then the users (which removes the rest).
    for (const t of touched) {
      for (const u of users) {
        await sb.rest(t.table, { method: 'DELETE', query: `${encodeURIComponent(t.ownerColumn)}=eq.${encodeURIComponent(u.id)}`, as: { server: true } }).catch(() => {});
      }
    }
    const notDeleted = [];
    for (const u of users) {
      const gone = await sb.deleteUser(u.id).catch(() => ({ ok: false }));
      if (!gone.ok) notDeleted.push(`test user ${u.email} was NOT deleted. Remove it in Supabase > Authentication > Users`);
    }
    problems.push(...notDeleted);
    if (early) early.problems.push(...notDeleted);
    if (users.length > 0 && notDeleted.length === 0) details.push('test users and rows deleted');
  };

  await withCleanup(async () => {
    try {
      const old = await sb.removeStaleTestUsers();
      if (old > 0) details.push(`removed ${old} test user${old === 1 ? '' : 's'} left behind by an earlier run`);
      for (const label of ['A', 'B']) {
        const email = randomTestEmail();
        const password = randomPassword();
        const created = await sb.createUser(email, password);
        if (!created.ok) {
          early = { summary: 'could not create test users', problems: [`Supabase said: ${sb.redact(created.error)}`, 'Check the keys in .env.local belong to this app\'s Supabase project.'] };
          return;
        }
        const user = { label, id: created.id, email };
        users.push(user);
        const signedIn = await sb.signIn(email, password);
        if (!signedIn.ok) {
          early = { summary: 'could not sign in test users', problems: [`test user ${label} could not sign in (${sb.redact(signedIn.error).split(password).join('***')})`] };
          return;
        }
        user.token = signedIn.accessToken;
      }

      const [A, B] = users;
      for (const entry of parsed.list) {
        if (entry.noOwner) {
          const r = await testNoOwner(sb, entry, A);
          problems.push(...r.problems);
          warnings.push(`${entry.table}: rows belong to nobody (${entry.noOwner.trim()})`);
          if (r.note) details.push(`${entry.table}: ${r.note}`);
          continue;
        }
        // Remember the table BEFORE testing it, so a test that stops halfway still gets its rows cleaned up.
        touched.push({ ...entry });
        const r = await testTable(sb, { ...entry }, A, B);
        problems.push(...r.problems);
        warnings.push(...r.warnings);
        if (r.problems.length === 0) details.push(`${entry.table}: ${r.notes.join('; ')}`);
      }
    } catch (err) {
      problems.push(`stopped early: ${sb.redact(err?.message ?? 'unknown error')}`);
    }
  }, removeEverything);

  if (early) return failed(name, early.summary, early.problems);
  const extra = { warnings };
  if (problems.length > 0) return failed(name, `${problems.length} privacy problem${problems.length === 1 ? '' : 's'} found`, problems, { details, ...extra });
  return pass(name, `${parsed.list.length} table${parsed.list.length === 1 ? '' : 's'} keep each user's data private`, details, extra);
}
