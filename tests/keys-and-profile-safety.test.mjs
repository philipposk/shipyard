// Saving keys and settings when things go wrong: two scripts at once, the same name twice, a damaged file, a stuck program.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../scripts/lib/run.mjs';
import { KNOWN_SECRETS } from '../scripts/lib/secrets.mjs';
import { liveCheck } from '../scripts/secrets-check.mjs';
import { mergeEnv } from '../scripts/provision/envfile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = (name) => path.join(ROOT, 'scripts', name);

function home(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ship-safe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { ...process.env, SHIPYARD_HOME: dir } };
}
const start = (args, env, input) =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, args, { env, stdio: ['pipe', 'ignore', 'ignore'] });
    c.stdin.end(input ?? '');
    c.on('close', resolve);
  });

test('keys and apps saved at the same moment are all kept', async (t) => {
  const { dir, env } = home(t);
  const names = Array.from({ length: 8 }, (_, i) => `PARALLEL_KEY_${i}`);
  const codes = await Promise.all([
    ...names.map((n) => start([script('secrets-set.mjs'), n], env, 'fake-value-123')),
    ...names.map((n, i) => start(['--input-type=module', '-e', `import { upsertApp } from ${JSON.stringify(new URL('../scripts/lib/profile.mjs', import.meta.url).href)}; await upsertApp({ slug: 'app-${i}' })`], env)),
  ]);
  assert.deepEqual([...new Set(codes)], [0]);
  const text = readFileSync(path.join(dir, 'secrets.env'), 'utf8');
  for (const n of names) assert.match(text, new RegExp(`^${n}=fake-value-123$`, 'm'));
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'profile.json'), 'utf8')).apps.length, names.length);
});

test('replacing a key that is in the file twice leaves one line with the new value', async (t) => {
  const { dir, env } = home(t);
  writeFileSync(path.join(dir, 'secrets.env'), 'OPENAI_API_KEY=old1\nOTHER=1\nexport OPENAI_API_KEY = old2\n');
  assert.equal(await start([script('secrets-set.mjs'), 'OPENAI_API_KEY'], env, 'new-value'), 0);
  const lines = readFileSync(path.join(dir, 'secrets.env'), 'utf8').split('\n').filter((l) => /OPENAI_API_KEY\s*=/.test(l));
  assert.deepEqual(lines, ['OPENAI_API_KEY=new-value']);
  assert.equal(mergeEnv('A=1\nB=2\nexport A = 3\n', { A: 'x' }), 'B=2\nA=x\n');
});

test('a VAT number and a phone number stay text', (t) => {
  const { dir, env } = home(t);
  for (const [k, v] of [['company.vatId', '123456789'], ['company.phone', '2101234567'], ['defaults.pwa', 'false']]) {
    assert.equal(spawnSync(process.execPath, [script('profile.mjs'), 'set', k, v], { env }).status, 0);
  }
  const p = JSON.parse(readFileSync(path.join(dir, 'profile.json'), 'utf8'));
  assert.equal(p.company.vatId, '123456789');
  assert.equal(p.company.phone, '2101234567');
  assert.equal(p.defaults.pwa, false);
});

test('a damaged settings file is reported, not moved by a look, and kept when something is saved', (t) => {
  const { dir, env } = home(t);
  const file = path.join(dir, 'profile.json');
  writeFileSync(file, '{"apps": [');
  const look = spawnSync(process.execPath, [script('profile.mjs'), 'show'], { env, encoding: 'utf8' });
  assert.match(look.stderr, /is damaged/);
  assert.equal(readFileSync(file, 'utf8'), '{"apps": [');
  const save = spawnSync(process.execPath, [script('profile.mjs'), 'set', 'owner.name', 'Test'], { env, encoding: 'utf8' });
  assert.match(save.stderr, /is kept as .*profile\.json\.broken-/);
  const copy = readdirSync(dir).find((f) => f.includes('.broken-'));
  assert.equal(readFileSync(path.join(dir, copy), 'utf8'), '{"apps": [');
});

test('both kinds of Gemini key are accepted', () => {
  const k = KNOWN_SECRETS.find((x) => x.name === 'GEMINI_API_KEY');
  assert.equal(k.check(`AQ.${'Ab8'.repeat(14)}`), true);
  assert.equal(k.check(`AIza${'x'.repeat(35)}`), true);
  assert.equal(k.check(`sk-${'x'.repeat(35)}`), false);
});

test('live check: limited is not wrong, and a wrong Gemini key is wrong', async () => {
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const stripe = await liveCheck('STRIPE_SECRET_KEY', 'rk_test_x', answer(403, { error: {} }));
  assert.equal(stripe.inconclusive, true);
  assert.match(stripe.reason, /limited permissions/);
  const gemini = await liveCheck('GEMINI_API_KEY', 'AQ.x', answer(400, { error: { details: [{ reason: 'API_KEY_INVALID' }] } }));
  assert.equal(gemini.ok, false);
  assert.equal(gemini.inconclusive, undefined);
  const voice = await liveCheck('ELEVENLABS_API_KEY', 'sk_x', answer(401, { detail: { status: 'missing_permissions' } }));
  assert.equal(voice.inconclusive, true);
  assert.equal((await liveCheck('ELEVENLABS_API_KEY', 'sk_x', answer(401, { detail: { status: 'invalid_api_key' } }))).inconclusive, undefined);
});

test('a time limit ends the program and what it started, and returns on time', async () => {
  const t0 = Date.now();
  const r = await run(process.execPath, ['-e', `require('child_process').spawn(process.execPath, ['-e', 'console.log(process.pid); setTimeout(() => {}, 20000)'], { stdio: 'inherit' })`], { timeoutMs: 700 });
  assert.equal(r.code, 124);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  const pid = Number(r.stdout.trim());
  if (pid && process.platform !== 'win32') {
    await new Promise((x) => setTimeout(x, 200));
    // Gone, or a zombie that nobody has collected yet in a container.
    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    assert.ok(state === '' || state.startsWith('Z'), state);
  }
});

test('Greek text survives long output', async () => {
  const r = await run(process.execPath, ['-e', "process.stdout.write('aγεια'.repeat(60000))"]);
  assert.equal(r.stdout, 'aγεια'.repeat(60000));
});
