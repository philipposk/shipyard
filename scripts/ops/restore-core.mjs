// backup-restore: load a backup made by backup-export into the app's database again.
// Prints counts and table names only. A row, an email address or a key never reaches the screen or an error message.
import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { HOME_DIR } from '../lib/paths.mjs';
import * as realApi from '../lib/supabase-api.mjs';
import { getSecret as realGetSecret } from '../lib/secrets.mjs';
import * as realProfile from '../lib/profile.mjs';
import * as log from '../lib/log.mjs';
import { ProvisionError, readAppConfig } from '../provision/common.mjs';
import { schemaIdent, sqlLiteral } from '../provision/shared-sql.mjs';
import { TABLE_RE } from './backup-core.mjs';

const BATCH_ROWS = 200;
const BATCH_BYTES = 300_000;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** The folder to restore from: the one given (a path, or the name of a backup of this app), else the newest one. */
export async function findBackup({ folder, slug, homeDir }) {
  const base = path.join(homeDir, 'backups', slug);
  if (folder) return path.isAbsolute(folder) || folder.includes('/') || folder.includes('\\') ? path.resolve(folder) : path.join(base, folder);
  const names = (await readdir(base).catch(() => [])).filter((n) => /^\d{4}-\d{2}-\d{2}T/.test(n)).sort();
  if (names.length === 0) throw new ProvisionError(`There is no backup of this app in ${base}.`);
  return path.join(base, names.at(-1));
}

/** The rows of a backup file, one JSON text at a time. The text is never parsed: big numbers stay exact. */
export async function* rowsIn(file) {
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim().replace(/,$/, '');
    if (text !== '' && text !== '[' && text !== ']' && text !== '[]') yield text;
  }
}

/** Tables other tables point at come first. A circle keeps its order: loading retries those rows. */
export function orderTables(names, links) {
  const needs = new Map(names.map((n) => [n, new Set(links.filter((l) => l.child === n && l.parent !== n && names.includes(l.parent)).map((l) => l.parent))]));
  const out = [];
  while (needs.size > 0) {
    const free = [...needs.keys()].filter((n) => needs.get(n).size === 0);
    const next = free.length > 0 ? free : [needs.keys().next().value];
    for (const n of next) {
      out.push(n);
      needs.delete(n);
      for (const s of needs.values()) s.delete(n);
    }
  }
  return out;
}

/** What went wrong, without the values Postgres puts in its message ("Key (email)=(...)"). */
function plainReason(err) {
  const text = String(err?.message ?? '');
  const constraint = /constraint "([\w-]+)"/.exec(text)?.[1];
  if (/foreign key/i.test(text)) return { missingParent: true, text: `a row points at something that is not there${constraint ? ` (${constraint})` : ''}` };
  if (/duplicate key|unique/i.test(text)) return { text: `a row clashes with one that is already there${constraint ? ` (${constraint})` : ''}` };
  if (/check constraint|violates/i.test(text)) return { text: `a row does not fit the rules of the table${constraint ? ` (${constraint})` : ''}` };
  return { text: err?.name === 'ApiError' && err.status ? `Supabase answered ${err.status}` : 'the database refused it' };
}

/**
 * Makes the sign-in accounts again with their old ids, so every saved row still belongs to the same person. No email is
 * sent and no password is set. Returns { made, there, taken: [{ id, now }] }: `taken` = the address has a new account now.
 */
async function restorePeople({ rows, sql, createUser, isShared }) {
  const people = [];
  for await (const text of rows) {
    const p = JSON.parse(text);
    if (UUID_RE.test(p.id ?? '')) people.push({ id: p.id, email: p.email ?? null, confirmed: Boolean(p.email_confirmed_at) });
  }
  let made = 0;
  let there = 0;
  const taken = [];
  for (let i = 0; i < people.length; i += BATCH_ROWS) {
    const part = people.slice(i, i + BATCH_ROWS);
    const found = await sql(
      `select w.id, (u.id is not null) as same, e.id as now from json_to_recordset(${sqlLiteral(JSON.stringify(part.map(({ id, email }) => ({ id, email }))))}) as w(id uuid, email text) `
      + 'left join auth.users u on u.id = w.id left join auth.users e on e.id <> w.id and lower(e.email) = lower(w.email)',
    );
    const state = new Map((Array.isArray(found) ? found : []).map((r) => [r.id, r]));
    for (const person of part) {
      const s = state.get(person.id);
      if (s?.same) there += 1;
      else if (s?.now) taken.push({ id: person.id, now: s.now });
      else if (await createUser(person)) made += 1;
      else throw new ProvisionError(`Supabase refused to make a sign-in account again (after ${made}). Run this again: what is already there is skipped.${isShared ? '' : ' If it keeps failing, check that sign-ups are not blocked by a hook in the Supabase dashboard.'}`);
    }
  }
  return { people: people.length, made, there, taken };
}

/**
 * opts: { appDir, folder, dryRun, overwrite, linkByEmail }
 * deps: { api, getSecret, profile, homeDir, fetch, sleep, createUser }
 */
export async function restoreBackup(opts, deps = {}) {
  const { appDir } = opts;
  const api = deps.api ?? realApi;
  const getSecret = deps.getSecret ?? realGetSecret;
  const profileApi = deps.profile ?? realProfile;
  const config = await readAppConfig(appDir);
  const profileApp = await profileApi.getApp(config.slug).catch(() => null);
  const ref = config.supabaseRef || profileApp?.supabaseRef;
  if (!ref) throw new ProvisionError('This app has no Supabase project yet. Run provision-supabase.mjs first: it makes the tables the backup goes into.');
  const isShared = Boolean(config.shared);
  if (isShared && !config.schema) throw new ProvisionError('This app shares its Supabase project but its schema name is not recorded in .shipyard-app.json. Run provision-supabase.mjs again first.');
  const schema = isShared ? String(config.schema) : 'public';
  const where = isShared ? schemaIdent(schema) : 'public';

  const folder = await findBackup({ folder: opts.folder, slug: config.slug, homeDir: deps.homeDir ?? HOME_DIR });
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
  } catch {
    throw new ProvisionError(`${folder} is not a Shipyard backup (it has no readable manifest.json).`);
  }
  if (manifest.app !== config.slug) throw new ProvisionError(`That is a backup of "${manifest.app}", not of "${config.slug}". Nothing was changed.`);
  const saved = (manifest.tables ?? []).filter((t) => TABLE_RE.test(t.name) && t.file === `${t.name}.json`);
  const peopleFile = saved.find((t) => t.name === 'auth_users');

  const token = await getSecret('SUPABASE_ACCESS_TOKEN');
  const auth = { token, fetch: deps.fetch, sleep: deps.sleep };
  const sql = (query) => api.runSql(auth, ref, query);

  log.step(1, 3, `Looking at the backup of ${String(manifest.createdAt ?? '').slice(0, 16).replace('T', ' ')} and at the database`);
  const listed = await sql(`select table_name from information_schema.tables where table_schema = ${sqlLiteral(schema)} and table_type = 'BASE TABLE'`);
  const actual = new Set((Array.isArray(listed) ? listed : []).map((r) => r.table_name));
  const names = saved.map((t) => t.name).filter((n) => n !== 'auth_users');
  const absent = names.filter((n) => !actual.has(n));
  if (absent.length > 0) throw new ProvisionError(`The database does not have these tables yet: ${absent.join(', ')}. Run provision-supabase.mjs on the app first, then this again. Nothing was changed.`);

  const links = await sql(
    'select c.relname as child, p.relname as parent from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid '
    + `where k.contype = 'f' and c.relnamespace = ${sqlLiteral(schema)}::regnamespace and p.relnamespace = c.relnamespace`,
  );
  const order = orderTables(names, Array.isArray(links) ? links : []);

  // A database in use holds newer data than the backup. Say so before anything is replaced.
  const now = [];
  for (const n of order) {
    const r = await sql(`select count(*)::int as n from ${where}.${q(n)}`);
    now.push({ name: n, before: Number(r?.[0]?.n ?? 0) });
  }
  // Empty profile rows appear by themselves when accounts are made, so profiles alone do not count as "in use".
  const inUse = now.filter((t) => t.before > 0 && t.name !== 'profiles');
  const plan = order.map((n) => ({ name: n, rows: saved.find((t) => t.name === n).rows, before: now.find((t) => t.name === n).before }));
  for (const t of plan) log.info(`${t.name}: ${t.rows} rows in the backup, ${t.before} in the database now.`);
  if (!peopleFile) log.warn('This backup has no sign-in list. Rows of people whose account is gone cannot be loaded.');
  if (opts.dryRun) return { ok: true, dryRun: true, folder, tables: plan, people: peopleFile?.rows ?? null, inUse: inUse.map((t) => t.name) };
  if (inUse.length > 0 && !opts.overwrite) {
    throw new ProvisionError(
      `The database already has data (${inUse.map((t) => `${t.name}: ${t.before}`).join(', ')}). A restore puts the old version back of every row that is in the backup, so changes made since then are lost. Rows that are not in the backup stay. Make a new backup first (backup-export.mjs), then run this again with --overwrite. Nothing was changed.`,
      { reason: 'in-use', tables: plan },
    );
  }

  log.step(2, 3, 'Making the sign-in accounts again');
  let people = { people: 0, made: 0, there: 0, taken: [] };
  if (peopleFile) {
    let createUser = deps.createUser;
    if (!createUser) {
      const keys = await api.getApiKeys(auth, ref);
      createUser = userMaker({ url: `https://${ref}.supabase.co`, serverKey: keys.serverKey, fetch: deps.fetch ?? fetch });
    }
    people = await restorePeople({ rows: rowsIn(path.join(folder, peopleFile.file)), sql, createUser, isShared });
    log.ok(`${people.made} accounts made again, ${people.there} were still there.`);
    if (people.taken.length > 0 && !opts.linkByEmail) {
      throw new ProvisionError(
        `${people.taken.length} ${people.taken.length === 1 ? 'person has' : 'people have'} signed up again with the same email since the backup, so their old data has no owner. If sign-ups needed a confirmed email, run this again with --link-by-email: it gives the old data to the new account. If they did not, somebody else could have used the address: check first. No table was changed.`,
        { reason: 'signed-up-again', count: people.taken.length },
      );
    }
  }
  const newId = new Map(people.taken.map((t) => [t.id, t.now]));
  const relink = (text) => (newId.size === 0 ? text : text.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, (id) => newId.get(id) ?? id));

  log.step(3, 3, `Loading ${order.length} table${order.length === 1 ? '' : 's'}`);
  const tables = [];
  const waiting = [];
  for (const n of order) {
    const load = await loader({ sql, schema, where, name: n });
    let rows = 0;
    let bytes = 0;
    let batch = [];
    const flush = async () => {
      if (batch.length === 0) return;
      const part = batch;
      batch = [];
      bytes = 0;
      try {
        await load(part);
      } catch (err) {
        const why = plainReason(err);
        if (!why.missingParent) throw new ProvisionError(`Loading ${n} stopped after ${rows} rows: ${why.text}. The tables before it are complete. Fix the cause and run this again with --overwrite: rows that are in are simply written again.`, { table: n });
        waiting.push({ name: n, load, part }); // points at a row of the same table, or in a circle: try again at the end
        return;
      }
      rows += part.length;
    };
    for await (const text of rowsIn(path.join(folder, `${n}.json`))) {
      batch.push(relink(text));
      bytes += text.length;
      if (batch.length >= BATCH_ROWS || bytes >= BATCH_BYTES) await flush();
    }
    await flush();
    tables.push({ name: n, rows, expected: saved.find((t) => t.name === n).rows });
  }

  // Rows that waited for another row: go round as long as each round gets some of them in.
  let left = waiting.flatMap((w) => w.part.map((text) => ({ ...w, text })));
  for (let before = Infinity; left.length > 0 && left.length < before;) {
    before = left.length;
    const still = [];
    for (const item of left) {
      try {
        await item.load([item.text]);
        tables.find((t) => t.name === item.name).rows += 1;
      } catch (err) {
        if (!plainReason(err).missingParent) throw new ProvisionError(`Loading ${item.name} stopped: ${plainReason(err).text}.`, { table: item.name });
        still.push(item);
      }
    }
    left = still;
  }
  for (const n of order) await sql(sequenceSql(schema, n));

  for (const t of tables) (t.rows === t.expected ? log.ok : log.fail)(`${t.name}: ${t.rows} of ${t.expected} rows are back.`);
  const complete = tables.every((t) => t.rows === t.expected);
  return {
    ok: complete,
    ...(complete ? {} : { error: `Not everything could be loaded: ${tables.filter((t) => t.rows !== t.expected).map((t) => `${t.name} misses ${t.expected - t.rows}`).join(', ')}. Those rows belong to an account or a row that is not in the backup${peopleFile ? '' : ' (this backup has no sign-in list)'}.` }),
    folder, tables, people: { made: people.made, alreadyThere: people.there, linkedByEmail: people.taken.length },
    next: [
      'People have no password after a restore: tell them to use "Forgot password" once. Google sign-in works right away.',
      ...((manifest.storage ?? []).length > 0 ? ['Uploaded files were not in the backup. Put your own copy of them back in Supabase Storage.'] : []),
      'Open the app, sign in as yourself and look at your own data.',
    ],
  };
}

/** Makes one account through Supabase's admin address. Never logs the answer: it holds the person's details. */
export function userMaker({ url, serverKey, fetch: doFetch }) {
  return async ({ id, email, confirmed }) => {
    if (!email) return false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await doFetch(`${url}/auth/v1/admin/users`, {
        method: 'POST',
        headers: { apikey: serverKey, 'content-type': 'application/json', ...(serverKey.startsWith('sb_') ? {} : { authorization: `Bearer ${serverKey}` }) },
        body: JSON.stringify({ id, email, email_confirm: confirmed }),
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (res?.ok) return (await res.json().catch(() => ({})))?.id === id;
      if (res && res.status !== 429 && res.status < 500) return false;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    return false;
  };
}

/** Returns a function that writes rows (JSON texts) into one table. A row with the same key is put back to the saved version. */
async function loader({ sql, schema, where, name }) {
  const info = await sql(
    `select column_name as col, is_generated as gen from information_schema.columns where table_schema = ${sqlLiteral(schema)} and table_name = ${sqlLiteral(name)} order by ordinal_position`,
  );
  const usable = (Array.isArray(info) ? info : []).filter((c) => c.gen !== 'ALWAYS').map((c) => c.col);
  const keys = (await sql(
    'select a.attname as col from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) '
    + `where i.indrelid = '${where}.${q(name)}'::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`,
  )).map((r) => r.col);
  return async (rows) => {
    // Columns the backup knows. One that was added later keeps its default.
    const known = new Set(rows.flatMap((text) => Object.keys(JSON.parse(text))));
    const cols = usable.filter((c) => known.has(c));
    const rest = cols.filter((c) => !keys.includes(c));
    const conflict = keys.length === 0 ? '' : ` on conflict (${keys.map(q).join(', ')}) do ${rest.length > 0 ? `update set ${rest.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}` : 'nothing'}`;
    await sql(
      `insert into ${where}.${q(name)} (${cols.map(q).join(', ')}) overriding system value `
      + `select ${cols.map(q).join(', ')} from json_populate_recordset(null::${where}.${q(name)}, ${sqlLiteral(`[${rows.join(',')}]`)}::json)${conflict}`,
    );
  };
}

/** Numbered ids go on after the highest one that came back, or the next new row would clash. */
const sequenceSql = (schema, name) => `do $shipyard$
declare c record; top bigint;
begin
  for c in select a.attname as col, pg_get_serial_sequence(format('%I.%I', ${sqlLiteral(schema)}, ${sqlLiteral(name)}), a.attname) as seq
    from pg_attribute a where a.attrelid = format('%I.%I', ${sqlLiteral(schema)}, ${sqlLiteral(name)})::regclass and a.attnum > 0 and not a.attisdropped
  loop
    if c.seq is not null then
      execute format('select max(%I) from %I.%I', c.col, ${sqlLiteral(schema)}, ${sqlLiteral(name)}) into top;
      if top is not null then perform setval(c.seq, greatest(top, (select last_value from pg_sequences where format('%I.%I', schemaname, sequencename)::regclass = c.seq::regclass))); end if;
    end if;
  end loop;
end $shipyard$;`;
