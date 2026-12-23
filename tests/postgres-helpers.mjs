// A real, empty Postgres for tests that check SQL by running it. Uses the programs already on the computer (GitHub's
// Linux machines have them). Where there are none, `available` is false and those tests are skipped.
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function findBin() {
  const roots = ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt'];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const v of readdirSync(root).sort().reverse()) {
      const bin = path.join(root, v, 'bin');
      // Homebrew's libpq has initdb and psql but not the server itself.
      if (['initdb', 'pg_ctl', 'psql', 'postgres'].every((f) => existsSync(path.join(bin, f)))) return bin;
    }
  }
  return null;
}
const BIN = process.platform === 'win32' ? null : findBin();
export const available = Boolean(BIN);

// Postgres refuses to run as root, so then it runs as the user "nobody".
const asUser = () => {
  if (process.getuid?.() !== 0) return {};
  const r = spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' });
  return { uid: Number(r.stdout.trim()) || 65534, gid: 65534 };
};

/** What Supabase brings with it, as far as Shipyard's SQL touches it. */
const SUPABASE_SQL = `
create schema auth; create schema extensions; create schema storage;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}', created_at timestamptz default now(), email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table storage.buckets (id text primary key); create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
grant usage on schema public, auth to anon, authenticated, service_role;`;

/** Starts one server. Returns { database(name) -> { sql(text), rows(text) }, stop() }. */
export function startPostgres() {
  const user = asUser();
  const dir = mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'pg-')); // a Mac's own temp path is too long for a socket
  if (user.uid) chownSync(dir, user.uid, user.gid);
  chmodSync(dir, 0o755);
  const data = path.join(dir, 'data');
  const sock = path.join(dir, 's');
  mkdirSync(sock);
  if (user.uid) chownSync(sock, user.uid, user.gid);
  const call = (cmd, args, input) => {
    const r = spawnSync(path.join(BIN, cmd), args, { ...user, encoding: 'utf8', input, cwd: dir, env: { PATH: process.env.PATH, LC_ALL: process.platform === 'darwin' ? 'C' : 'C.UTF-8', HOME: dir }, maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error((r.stderr || r.error?.message || r.stdout || 'failed').trim());
    return r.stdout;
  };
  call('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-sync']);
  call('pg_ctl', ['-D', data, '-w', '-l', path.join(dir, 'log'), '-o', `-c listen_addresses='' -k ${sock} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`, 'start']);
  const psql = (db, text) => call('psql', ['-h', sock, '-U', 'postgres', '-d', db, '-qAtX', '-v', 'ON_ERROR_STOP=1', '-f', '-'], text);
  psql('postgres', 'create role anon; create role authenticated; create role service_role bypassrls;');
  return {
    database(name) {
      psql('postgres', `create database ${name}`);
      const sql = (text) => psql(name, text);
      sql(SUPABASE_SQL);
      return {
        sql,
        /** The rows of one select, as Supabase's SQL address gives them. Anything else runs and gives []. */
        rows(text) {
          if (!/^\s*(select|with)\b/i.test(text)) {
            sql(text);
            return [];
          }
          return JSON.parse(sql(`select coalesce(json_agg(r), '[]'::json) from (${text.replace(/;\s*$/, '')}) r`).trim());
        },
      };
    },
    stop() {
      try {
        call('pg_ctl', ['-D', data, '-m', 'immediate', 'stop']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
