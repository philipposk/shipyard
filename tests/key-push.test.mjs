// key-push.mjs: sends a named key to Vercel or GitHub through stdin, and shows where a key is by name only.
// Fake keys file, fake shell, fake `run` (no Vercel, GitHub or git is ever started), temp app folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = await mkdtemp(path.join(os.tmpdir(), 'keypush-home-'));
process.env.SHIPYARD_HOME = HOME;
const { cli } = await import('../scripts/key-push.mjs');
const log = await import('../scripts/lib/log.mjs');
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'key-push.mjs');
after(() => rm(HOME, { recursive: true, force: true }));

const FROM_KEYS = 'gsk_keysfile_' + 'k'.repeat(30);
const FROM_SHELL = 'shellvalue_' + 's'.repeat(30);
const OTHER = 'other_secret_' + 'o'.repeat(30);
const VALUES = [FROM_KEYS, FROM_SHELL, OTHER];

const readSecrets = async () => new Map([['GROQ_API_KEY', FROM_KEYS], ['BOTH_PLACES', FROM_KEYS]]);
const shellEnv = { BOTH_PLACES: FROM_SHELL, SHELL_ONLY: FROM_SHELL, MY_NEW_PROVIDER_KEY: OTHER };

const VERCEL_LIST = [
  'Vercel CLI 65.12.1',
  '> Environment Variables found for jane/demo',
  ' name               value       environments            created',
  ' GROQ_API_KEY       Encrypted   Production, Development 2d ago',
  ' OLD_ONLY_KEY       Encrypted   Preview                 9d ago',
].join('\n');

/** A fake `run` that answers like git, npx vercel and gh, and records every call. */
function fakeRun({ gh = 'ok', vercelList = VERCEL_LIST } = {}) {
  const calls = [];
  const run = async (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args: [...args], input: opts.input });
    if (cmd === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' };
    if (cmd === 'git' && args[0] === 'remote') return { code: 0, stdout: 'https://github.com/jane/demo.git\n', stderr: '' };
    if (cmd === 'npx' && args.includes('add')) return { code: 0, stdout: 'Added', stderr: '' };
    if (cmd === 'npx' && args.includes('list')) return { code: 0, stdout: vercelList, stderr: '' };
    if (cmd === 'gh') {
      if (gh === 'missing') return { code: 127, stdout: '', stderr: 'Command not found: gh' };
      if (gh === 'logged-out') return { code: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login' };
      if (args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ name: 'GROQ_API_KEY' }, { name: 'SHELL_ONLY' }]), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };
  return { run, calls };
}

async function makeApp({ linked = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keypush-app-'));
  if (linked) {
    await mkdir(path.join(dir, '.vercel'));
    await writeFile(path.join(dir, '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_1', orgId: 'team_1' }));
  }
  await writeFile(path.join(dir, '.env.local'), `GROQ_API_KEY=${FROM_KEYS}\nUNRELATED=${OTHER}\n`);
  await writeFile(path.join(dir, '.env'), `SHELL_ONLY=${FROM_SHELL}\n`);
  await writeFile(path.join(dir, '.env.example'), 'GROQ_API_KEY=\nBOTH_PLACES=\n');
  return dir;
}

/** Run the command in-process; capture stdout and stderr and the exit code. */
async function runCommand(argv, deps) {
  const out = [];
  const err = [];
  const write = process.stdout.write;
  const ewrite = process.stderr.write;
  const before = process.exitCode;
  process.exitCode = undefined;
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  try {
    await cli(argv, deps);
  } finally {
    process.stdout.write = write;
    process.stderr.write = ewrite;
    log.setQuiet(false);
  }
  const code = process.exitCode ?? 0;
  process.exitCode = before;
  return { code, stdout: out.join(''), stderr: err.join('') };
}

function assertNoValue({ stdout, stderr }, calls) {
  for (const v of VALUES) {
    assert.ok(!stdout.includes(v), 'a value reached stdout');
    assert.ok(!stderr.includes(v), 'a value reached stderr');
    for (const c of calls) assert.ok(![c.cmd, ...c.args].some((a) => String(a).includes(v)), `a value is on the command line of ${c.cmd} ${c.args.join(' ')}`);
  }
}

test('sends a key to Vercel and GitHub on stdin only: never in argv, stdout, stderr or JSON', async () => {
  const app = await makeApp();
  for (const json of [false, true]) {
    const { run, calls } = fakeRun();
    const r = await runCommand(['GROQ_API_KEY', '--to', 'both', '--app', app, '--env', 'production,development', '--replace', ...(json ? ['--json'] : [])], { run, readSecrets, env: shellEnv });
    assert.equal(r.code, 0, r.stdout);
    assertNoValue(r, calls);
    const adds = calls.filter((c) => c.cmd === 'npx' && c.args.includes('add'));
    assert.deepEqual(adds.map((c) => c.args.slice(c.args.indexOf('add') + 1, c.args.indexOf('add') + 3)), [['GROQ_API_KEY', 'production'], ['GROQ_API_KEY', 'development']]);
    assert.ok(adds.every((c) => c.input === FROM_KEYS), 'the value goes to Vercel on stdin');
    const set = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'set');
    assert.deepEqual(set.args, ['secret', 'set', 'GROQ_API_KEY', '--repo', 'jane/demo', '--app', 'actions']);
    assert.equal(set.input, FROM_KEYS, 'the value goes to GitHub on stdin');
    if (json) {
      const out = JSON.parse(r.stdout);
      assert.equal(out.ok, true);
      assert.deepEqual(out.sent[0], { name: 'GROQ_API_KEY', source: 'keys', vercel: { ok: true, done: ['production', 'development'], replaced: ['production', 'development'] }, github: { ok: true, repo: 'jane/demo', replaced: true } });
    } else {
      assert.match(r.stdout, /takes effect after the next deploy/);
      assert.match(r.stdout, /replacing the old value/);
    }
  }
  await rm(app, { recursive: true, force: true });
});

test('a failing CLI that echoes the value still never shows it', async () => {
  const app = await makeApp();
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], input: opts.input });
    if (cmd === 'git') return { code: 0, stdout: args[0] === 'remote' ? 'git@github.com:jane/demo.git' : 'true', stderr: '' };
    return { code: 1, stdout: '', stderr: `bad value ${opts.input}` };
  };
  const r = await runCommand(['GROQ_API_KEY', '--to', 'both', '--app', app, '--json', '--replace'], { run, readSecrets, env: {} });
  assert.equal(r.code, 1);
  assertNoValue(r, calls);
  assert.match(r.stdout, /\*\*\*/);
  await rm(app, { recursive: true, force: true });
});

test('--from: auto takes the keys file first, then the shell; keys and shell only look there', async () => {
  const app = await makeApp();
  const sentValue = async (name, from) => {
    const { run, calls } = fakeRun();
    const r = await runCommand([name, '--to', 'github', '--app', app, '--json', '--replace', ...(from ? ['--from', from] : [])], { run, readSecrets, env: shellEnv });
    const set = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'set');
    return { code: r.code, value: set?.input, out: JSON.parse(r.stdout) };
  };
  assert.equal((await sentValue('BOTH_PLACES')).value, FROM_KEYS);
  assert.equal((await sentValue('BOTH_PLACES', 'auto')).out.sent[0].source, 'keys');
  assert.equal((await sentValue('BOTH_PLACES', 'shell')).value, FROM_SHELL);
  assert.equal((await sentValue('SHELL_ONLY')).value, FROM_SHELL);
  const keysOnly = await sentValue('SHELL_ONLY', 'keys');
  assert.equal(keysOnly.code, 1);
  assert.equal(keysOnly.value, undefined);
  assert.deepEqual(keysOnly.out.problems, ['SHELL_ONLY: not in your keys file']);
  await rm(app, { recursive: true, force: true });
});

test('refuses account, real-money, full-access and NEXT_PUBLIC_ names, starts nothing, sends nothing', async () => {
  const app = await makeApp();
  const cases = {
    SUPABASE_ACCESS_TOKEN: /whole account/, VERCEL_TOKEN: /whole account/, GH_TOKEN: /whole account/, GITHUB_TOKEN: /whole account/,
    STRIPE_LIVE_SECRET_KEY: /go-live step/, STRIPE_LIVE_PUBLISHABLE_KEY: /go-live step/,
    RESEND_API_KEY: /stays on this computer/,
    NEXT_PUBLIC_OPENAI_KEY: /every visitor/,
  };
  for (const [name, reason] of Object.entries(cases)) {
    const { run, calls } = fakeRun();
    const r = await runCommand(['GROQ_API_KEY', name, '--to', 'both', '--app', app], { run, readSecrets, env: { [name]: OTHER } });
    assert.equal(r.code, 2, name);
    assert.match(r.stdout, reason, name);
    assert.match(r.stdout, /Nothing was sent/);
    assert.equal(calls.length, 0, `${name}: nothing may start`);
    assertNoValue(r, calls);
  }
  for (const bad of ['lower_case', '1ABC', 'A-B']) {
    const { run, calls } = fakeRun();
    const r = await runCommand([bad, '--to', 'vercel', '--app', app], { run, readSecrets, env: {} });
    assert.equal(r.code, 2, bad);
    assert.equal(calls.length, 0);
  }
  for (const argv of [['GROQ_API_KEY', '--app', app], ['GROQ_API_KEY', '--to', 'netlify', '--app', app], ['GROQ_API_KEY', '--to', 'vercel', '--env', 'staging', '--app', app], ['GROQ_API_KEY', '--to', 'vercel', '--from', 'file', '--app', app]]) {
    const { run, calls } = fakeRun();
    assert.equal((await runCommand(argv, { run, readSecrets, env: {} })).code, 2, argv.join(' '));
    assert.equal(calls.length, 0);
  }
  await rm(app, { recursive: true, force: true });
});

test('--dry-run only reads: says what would go where and what is already set', async () => {
  const app = await makeApp();
  const writes = (calls) => calls.filter((c) => (c.cmd === 'npx' && c.args.includes('add')) || (c.cmd === 'gh' && c.args[1] === 'set'));
  let { run, calls } = fakeRun();
  let r = await runCommand(['GROQ_API_KEY', 'MY_NEW_PROVIDER_KEY', '--to', 'both', '--app', app, '--dry-run', '--replace'], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(writes(calls).length, 0);
  assert.ok(calls.every((c) => c.input === undefined), 'no value goes anywhere in a dry run');
  assert.match(r.stdout, /Would send GROQ_API_KEY from your keys file to Vercel \(production\) and GitHub secrets\. Already set, would be replaced: Vercel \(production\) and GitHub\./);
  assert.match(r.stdout, /Would send MY_NEW_PROVIDER_KEY from your shell to Vercel \(production\) and GitHub secrets\.\n/);
  assert.match(r.stdout, /nothing was sent/);
  assertNoValue(r, calls);

  ({ run, calls } = fakeRun());
  r = await runCommand(['GROQ_API_KEY', 'SHELL_ONLY', '--to', 'both', '--app', app, '--dry-run'], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 1, 'a dry run without --replace says it would stop');
  assert.equal(writes(calls).length, 0);
  assert.match(r.stdout, /GROQ_API_KEY: already set on Vercel \(production\)\. Not replaced/);
  assert.match(r.stdout, /GROQ_API_KEY: already set as a GitHub secret in jane\/demo/);
  assert.match(r.stdout, /Would send SHELL_ONLY from your shell to Vercel \(production\)\./);
  assert.match(r.stdout, /SHELL_ONLY: already set as a GitHub secret/);
  assertNoValue(r, calls);
  await rm(app, { recursive: true, force: true });
});

test('a name already set is not replaced without --replace; an unreadable list blocks too', async () => {
  const app = await makeApp();
  let { run, calls } = fakeRun();
  let r = await runCommand(['GROQ_API_KEY', '--to', 'both', '--app', app, '--json'], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 1);
  assert.ok(!calls.some((c) => c.args.includes('add') || c.args[1] === 'set'), 'nothing is overwritten');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.sent[0], { name: 'GROQ_API_KEY', source: 'keys', vercel: null, github: null });
  assert.ok(out.problems.some((p) => /already set on Vercel \(production\).*--replace/.test(p)));
  assert.ok(out.problems.some((p) => /already set as a GitHub secret in jane\/demo/.test(p)));

  const listFails = async (cmd, args, opts) => (cmd === 'npx' && args.includes('list') ? { code: 1, stdout: '', stderr: 'Error: network down' } : run(cmd, args, opts));
  ({ run, calls } = fakeRun());
  r = await runCommand(['MY_NEW_PROVIDER_KEY', '--to', 'vercel', '--app', app], { run: listFails, readSecrets, env: shellEnv });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /could not check whether Vercel already has it/);
  assert.ok(!calls.some((c) => c.args.includes('add')));
  assertNoValue(r, calls);
  await rm(app, { recursive: true, force: true });
});

test('a real-money Stripe value is refused under any name, before anything starts', async () => {
  const app = await makeApp();
  for (const prefix of ['sk_live_', 'rk_live_']) {
    const live = prefix + 'x'.repeat(40);
    const { run, calls } = fakeRun();
    const r = await runCommand(['STRIPE_SECRET_KEY', '--to', 'both', '--app', app, '--replace'], { run, readSecrets: async () => new Map([['STRIPE_SECRET_KEY', live]]), env: {} });
    assert.equal(r.code, 2, prefix);
    assert.match(r.stdout, /real-money Stripe key.*go-live step/);
    assert.match(r.stdout, /Nothing was sent/);
    assert.equal(calls.length, 0);
    assert.ok(!r.stdout.includes(live) && !r.stderr.includes(live));
  }
  const { run, calls } = fakeRun();
  const test = await runCommand(['STRIPE_SECRET_KEY', '--to', 'vercel', '--app', app], { run, readSecrets: async () => new Map([['STRIPE_SECRET_KEY', 'sk_test_' + 'x'.repeat(40)]]), env: {} });
  assert.equal(test.code, 0, test.stdout);
  assert.ok(calls.some((c) => c.args.includes('add')), 'a test key still goes');
  await rm(app, { recursive: true, force: true });
});

test('a name found nowhere is a cross and exit 1; unknown-but-valid names are sent like any other', async () => {
  const app = await makeApp();
  let { run, calls } = fakeRun();
  let r = await runCommand(['NO_SUCH_KEY', '--to', 'vercel', '--app', app], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /✗ NO_SUCH_KEY: not in your keys file or your shell/);
  assert.equal(calls.length, 0);

  ({ run, calls } = fakeRun());
  r = await runCommand(['MY_NEW_PROVIDER_KEY', '--to', 'vercel', '--app', app], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 0, r.stdout);
  const add = calls.find((c) => c.cmd === 'npx' && c.args.includes('add'));
  assert.ok(add.args.includes('MY_NEW_PROVIDER_KEY'));
  assert.equal(add.input, OTHER);
  assertNoValue(r, calls);
  await rm(app, { recursive: true, force: true });
});

test('an app not linked to Vercel or not on GitHub gets a plain reason, not a crash', async () => {
  const app = await makeApp({ linked: false });
  const calls = [];
  const run = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
  };
  const r = await runCommand(['GROQ_API_KEY', '--to', 'both', '--app', app], { run, readSecrets, env: {} });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /not linked to Vercel/);
  assert.match(r.stdout, /not a git repository/);
  assert.ok(!calls.some((c) => c.cmd === 'npx' || c.cmd === 'gh'));
  await rm(app, { recursive: true, force: true });
});

test('--where prints names and ticks only, for every place', async () => {
  const app = await makeApp();
  const { run, calls } = fakeRun();
  const r = await runCommand(['--where', 'GROQ_API_KEY', 'SHELL_ONLY', 'OLD_ONLY_KEY', 'NOWHERE_KEY', '--app', app], { run, readSecrets, env: shellEnv });
  assert.equal(r.code, 1, 'NOWHERE_KEY is found nowhere');
  assertNoValue(r, calls);
  const line = (name) => r.stdout.split('\n').find((l) => l.includes(`${name}:`));
  assert.equal(line('GROQ_API_KEY').trim(), '✓ GROQ_API_KEY: keys file ✓ · shell ✗ · .env ✗, .env.local ✓ · Vercel production ✓ preview ✗ development ✓ · GitHub ✓');
  assert.equal(line('SHELL_ONLY').trim(), '✓ SHELL_ONLY: keys file ✗ · shell ✓ · .env ✓, .env.local ✗ · Vercel production ✗ preview ✗ development ✗ · GitHub ✓');
  assert.match(line('OLD_ONLY_KEY'), /Vercel production ✗ preview ✓ development ✗/);
  assert.match(line('NOWHERE_KEY'), /^✗ NOWHERE_KEY/);
  assert.ok(!r.stdout.includes('.env.example'), 'example files are not places a key lives');
  assert.ok(!r.stdout.includes('UNRELATED'), 'other names in .env files are not listed');
  assert.ok(!calls.some((c) => c.args.includes('add') || c.args[1] === 'set'), '--where never writes');

  const json = await runCommand(['--where', 'GROQ_API_KEY', '--app', app, '--json'], { run: fakeRun().run, readSecrets, env: shellEnv });
  assert.equal(json.code, 0);
  const row = JSON.parse(json.stdout).rows[0];
  assert.deepEqual(row, {
    name: 'GROQ_API_KEY', keysFile: true, shell: false, envFiles: { '.env': false, '.env.local': true },
    vercel: { production: true, preview: false, development: true }, github: true, found: true,
  });
  assertNoValue(json, []);
  await rm(app, { recursive: true, force: true });
});

test('--where: a missing or signed-out CLI is a "could not check" row', async () => {
  const app = await makeApp();
  for (const gh of ['missing', 'logged-out']) {
    const { run } = fakeRun({ gh });
    const r = await runCommand(['--where', 'GROQ_API_KEY', '--app', app], { run, readSecrets, env: {} });
    assert.equal(r.code, 0, 'found in the keys file');
    assert.match(r.stdout, /GitHub could not check/);
    assert.match(r.stdout, gh === 'missing' ? /not installed/ : /not logged in/);
  }
  const unlinked = await makeApp({ linked: false });
  const { run, calls } = fakeRun();
  const r = await runCommand(['--where', 'GROQ_API_KEY', '--app', unlinked], { run, readSecrets, env: {} });
  assert.match(r.stdout, /Vercel could not check/);
  assert.ok(!calls.some((c) => c.cmd === 'npx'), 'no Vercel CLI for a folder that is not linked');
  const failing = async (cmd, args) => (cmd === 'npx' ? { code: 1, stdout: '', stderr: 'Error: No existing credentials found. Please run `vercel login`' } : fakeRun().run(cmd, args));
  const r2 = await runCommand(['--where', 'GROQ_API_KEY', '--app', app], { run: failing, readSecrets, env: {} });
  assert.match(r2.stdout, /Vercel could not check: .*vercel login/);
  await rm(app, { recursive: true, force: true });
  await rm(unlinked, { recursive: true, force: true });
});

test('CLI: --help exits 0; refusals and missing names print no value and start nothing', async () => {
  const empty = await mkdtemp(path.join(os.tmpdir(), 'keypush-empty-'));
  const env = { ...process.env, SHIPYARD_HOME: empty, PATH: '' };
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { env, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--where/);
  const refused = spawnSync(process.execPath, [SCRIPT, 'VERCEL_TOKEN', '--to', 'vercel', '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /whole account/);
  const missing = spawnSync(process.execPath, [SCRIPT, 'NO_SUCH_KEY', '--to', 'github', '--dry-run'], { env: { ...env, NO_SUCH_KEY_X: OTHER }, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /not in your keys file or your shell/);
  assert.ok(!missing.stdout.includes(OTHER) && !missing.stderr.includes(OTHER));
  await rm(empty, { recursive: true, force: true });
});
