// Findings from the review of PR 70: each one failed before its fix.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TMP = mkdtempSync(path.join(os.tmpdir(), 'ship-follow-'));
process.env.SHIPYARD_HOME = path.join(TMP, 'person', '.shipyard');
const { evaluate, splitCommand } = await import('../scripts/guard-secrets.mjs');
const { envWriteTargets, untrackCommand } = await import('../scripts/lib/env-write.mjs');
const { envNames, mergeEnv } = await import('../scripts/provision/envfile.mjs');
const { withLock } = await import('../scripts/lib/lock.mjs');
const { checkSecrets, liveCheck } = await import('../scripts/secrets-check.mjs');
const { loadProfile, saveProfile, updateProfile } = await import('../scripts/lib/profile.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(TMP, 'app');
const PERSON = path.join(TMP, 'person').replace(/\\/g, '/'); // as typed in Git Bash on Windows, where a bare \ is an escape
for (const d of [path.join(APP, 'src'), path.join(APP, 'docs'), process.env.SHIPYARD_HOME, path.join(TMP, 'other')]) mkdirSync(d, { recursive: true });
for (const f of [path.join(APP, 'src/a.ts'), path.join(APP, '.env.local'), path.join(TMP, 'other/.env'), path.join(process.env.SHIPYARD_HOME, 'secrets.env')]) writeFileSync(f, 'KEY=fake\n');
after(() => rmSync(TMP, { recursive: true, force: true }));

const denied = (command, cwd = APP) => evaluate({ tool_name: 'Bash', tool_input: { command }, cwd }, { SHIPYARD_HOME: process.env.SHIPYARD_HOME, CLAUDE_PLUGIN_ROOT: ROOT }).deny === true;

test('git flags that show the lines count, whatever stands next to them', () => {
  for (const c of ['git diff --stat -p -- .env.local', 'git diff --name-only --patch .env.local', 'git diff -U3 --stat .env.local', 'git diff -b .env.local', 'git show -m HEAD:.env.local', 'git log -L1,5:.env.local']) assert.equal(denied(c), true, c);
  for (const c of ['git diff --stat -- .env.local', 'git diff --name-only', 'git commit -m "add .env.local to the notes"', 'git log --oneline -- .env.local', 'git -c color.ui=never diff --stat .env.local']) assert.equal(denied(c), false, c);
});

test('a cd inside brackets ends with them', () => {
  for (const c of ['(cd src); grep -rn KEY .', 'x=$(cd src; ls); grep -rn KEY .', 'x=`cd src; ls`; grep -rn KEY .', '(cd ~/.shipyard; case a in a) cat *;; esac)', `(cd ${PERSON}/.shipyard && cat *)`]) assert.equal(denied(c), true, c);
  for (const c of ['(cd src && grep -rn KEY .)', 'cd src && (ls) && grep -rn KEY .', 'cd src && x=$(ls) && grep -rn KEY .']) assert.equal(denied(c), false, c);
});

test('leaving .env files out of a find does not leave out the other keys files', () => {
  assert.equal(denied(`find ${PERSON} -not -name '.env*' -type f -exec cat {} +`), true);
  assert.equal(denied("find . -type f -not -name '.env*' -exec cat {} +"), false);
});

test('a search that goes through links finds the keys behind them', { skip: process.platform === 'win32' && 'links need admin rights there' }, () => {
  symlinkSync(path.join(TMP, 'other'), path.join(APP, 'docs', 'link'));
  symlinkSync(path.join(APP, 'docs'), path.join(APP, 'docs', 'round'));
  assert.equal(denied('grep -R KEY docs'), true);
  assert.equal(denied('find -L docs -type f -exec cat {} +'), true);
  assert.equal(denied('grep -r KEY docs'), false);
  assert.equal(denied("grep -R --exclude='.env*' KEY docs"), false);
});

test('writes to an app .env file are seen for more copy programs and after brackets', () => {
  const at = (command) => envWriteTargets({ tool_name: 'Bash', tool_input: { command }, cwd: APP }, splitCommand);
  const here = [path.join(APP, '.env.local')];
  assert.deepEqual(at('install -m 600 a .env.local'), here);
  assert.deepEqual(at('copy-item a .env.local'), here);
  assert.deepEqual(at('cp .env.example .env.local 2> /dev/null'), here);
  assert.deepEqual(at('(cd src); echo A=1 >> .env.local'), here);
  assert.deepEqual(at('(cd src; echo A=1 >> .env.local)'), [path.join(APP, 'src', '.env.local')]);
});

test('every agent hook keeps a written keys file out of git, also Cursor and behind sudo', () => {
  const git = (dir, ...a) => assert.equal(spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a]).status, 0);
  const ignored = (dir) => spawnSync('git', ['-C', dir, 'check-ignore', '-q', '.env.local']).status === 0;
  const make = (name) => {
    const dir = path.join(TMP, name);
    mkdirSync(path.join(dir, 'my web'), { recursive: true });
    git(dir, 'init', '-q');
    return dir;
  };
  const hook = (file, input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', file)], { input: JSON.stringify(input), encoding: 'utf8' });
  const cursor = make('cursor-app');
  const r = hook('guard-cursor.mjs', { hook_event_name: 'beforeShellExecution', command: 'echo A=1 >> .env.local', cwd: cursor });
  assert.equal(r.stdout, '');
  assert.equal(r.status, 0);
  assert.equal(ignored(cursor), true);
  const claude = make('claude-app');
  hook('guard-secrets.mjs', { tool_name: 'Bash', tool_input: { command: 'sudo -u me cp a.txt .env.local' }, cwd: claude });
  assert.equal(ignored(claude), true);
  writeFileSync(path.join(claude, 'my web', '.env.local'), 'A=1\n');
  git(claude, 'add', '-f', 'my web/.env.local');
  const said = hook('guard-secrets.mjs', { tool_name: 'Bash', tool_input: { command: 'echo A=1 >> "my web/.env.local"' }, cwd: claude });
  assert.match(JSON.parse(said.stdout).systemMessage, /git rm --cached 'my web\/\.env\.local'/);
  assert.equal(untrackCommand(path.join(claude, 'web', '.env.local'), claude), 'git rm --cached web/.env.local');
});

test('the names in a .env file never include a piece of a key', () => {
  const pem = '-----BEGIN KEY-----\nMIIabc\ndGVzdA==\n-----END KEY-----';
  assert.deepEqual(envNames(`A=1\nPEM="${pem}"\nB=\n`), [{ name: 'A', set: true }, { name: 'PEM', set: true }, { name: 'B', set: false }]);
  assert.deepEqual(envNames(`PEM=${pem}\nB=2\n`).map((k) => k.name), ['PEM', 'B']);
  assert.deepEqual(envNames('PEM="-----BEGIN KEY-----\ndGVzdA==\nabc=\nB=2').map((k) => k.name), ['PEM']);
  assert.deepEqual(envNames('api_url=x\nDEBUG=\nabcd=\n').map((k) => k.name), ['api_url', 'DEBUG']);
  const list = (file) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/env-set.mjs'), '--list', '--file', file], { encoding: 'utf8' });
  assert.equal(list(path.join(process.env.SHIPYARD_HOME, 'secrets.env')).status, 2);
});

test('saving a key leaves the lines inside another value alone', () => {
  const before = 'NOTE="one\nA=inside\ntwo"\nA=1\nB="x\ny"\n';
  assert.equal(mergeEnv(before, { A: '2' }), 'NOTE="one\nA=inside\ntwo"\nA=2\nB="x\ny"\n');
  assert.equal(mergeEnv(before, { B: 'z' }), 'NOTE="one\nA=inside\ntwo"\nA=1\nB=z\n');
  assert.equal(mergeEnv("Q='open\nA=1\n", { A: '2' }), "Q='open\nA=2\n");
});

test('the lock: nothing runs without it, a dead one is cleared once, and nobody removes another one', async () => {
  const tmp = path.join(TMP, 'locks');
  mkdirSync(tmp);
  const file = path.join(TMP, 'data.json');
  let ran = false;
  await withLock(file, async () => {
    await assert.rejects(withLock(file, () => { ran = true; }, { tmp, waitMs: 80, staleMs: 5000 }), /Another script is still saving data\.json/);
  }, { tmp });
  assert.equal(ran, false);
  assert.deepEqual(readdirSync(tmp), []);

  // A dead owner: many wait, one at a time runs.
  await withLock(file, () => {
    const lock = path.join(tmp, readdirSync(tmp)[0]);
    writeFileSync(lock, 'someone else');
  }, { tmp });
  const left = path.join(tmp, readdirSync(tmp)[0]); // not ours any more, so it stayed
  utimesSync(left, new Date(0), new Date(0));
  let inside = 0;
  let most = 0;
  await Promise.all(Array.from({ length: 12 }, () => withLock(file, async () => {
    most = Math.max(most, ++inside);
    await new Promise((r) => setTimeout(r, 5));
    inside--;
  }, { tmp, staleMs: 1000 })));
  assert.equal(most, 1);
  assert.deepEqual(readdirSync(tmp), []);

  // No temp folder: the lock goes next to the file.
  await withLock(file, () => assert.equal(existsSync(`${file}.lock`), true), { tmp: path.join(TMP, 'nowhere') });
  assert.equal(existsSync(`${file}.lock`), false);
});

test('a 403 is a refused key, unless the service says that only a permission is missing', async () => {
  const answer = (body) => async () => new Response(JSON.stringify(body), { status: 403 });
  const dead = await liveCheck('BRAVE_API_KEY', 'BSA-x', answer({ error: { detail: 'The subscription token has expired.' } }));
  assert.equal(dead.ok, false);
  assert.equal(dead.inconclusive, undefined);
  assert.equal((await liveCheck('GROQ_API_KEY', 'gsk_x', answer({ error: { type: 'permissions_error' } }))).limited, true);
  assert.equal((await liveCheck('STRIPE_SECRET_KEY', 'rk_live_x', answer({ error: { message: 'This key has expired' } }))).inconclusive, undefined);
});

test('Supabase is not marked connected when the organization went away during the check', async () => {
  const secrets = path.join(process.env.SHIPYARD_HOME, 'secrets.env');
  writeFileSync(secrets, `SUPABASE_ACCESS_TOKEN=sbp_${'a1'.repeat(20)}\n`);
  const p = await loadProfile();
  p.accounts = { ...p.accounts, supabase: { ...p.accounts?.supabase, ok: false, orgId: 'org-one' } };
  await saveProfile(p);
  const fetchImpl = async () => {
    await updateProfile((x) => { x.accounts.supabase.orgId = ''; });
    return new Response(JSON.stringify([{ id: 'org-one', slug: 'org-one', name: 'One' }]), { status: 200 });
  };
  const r = await checkSecrets({ live: true, fetchImpl });
  assert.equal(r.keys.find((k) => k.name === 'SUPABASE_ACCESS_TOKEN').live.ok, true);
  assert.equal(JSON.parse(readFileSync(path.join(process.env.SHIPYARD_HOME, 'profile.json'), 'utf8')).accounts.supabase.ok, false);
});
