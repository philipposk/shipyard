// The insights miner on made-up chats: what it counts, what it leaves out, what it saves (numbers only,
// only in ~/.shipyard/insights), and that it never prints a key or uses the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectOf, personText, scrub } from '../scripts/insights-mine.mjs';
import { sessionTag } from '../scripts/lib/insights-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'insights-mine.mjs');
const KEY = `sk-proj-${'A1b2C3d4'.repeat(4)}`;
const GUARD = 'PreToolUse:Bash hook error: Shipyard keeps your keys out of the chat. Use the Shipyard scripts instead (they never show the values).';

let n = 0;
const uid = () => `u-${++n}`;
const user = (text, day, extra = {}) => ({ type: 'user', uuid: uid(), sessionId: 's1', cwd: '/home/jane/apps/salon', timestamp: `${day}T10:00:00.000Z`, message: { role: 'user', content: text }, ...extra });
const assistant = (content, day, extra = {}) => ({ type: 'assistant', uuid: uid(), sessionId: 's1', cwd: '/home/jane/apps/salon', timestamp: `${day}T10:01:00.000Z`, message: { role: 'assistant', content }, ...extra });
const toolUse = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (id, text, isError, day) => ({ type: 'user', uuid: uid(), sessionId: 's1', cwd: '/home/jane/apps/salon', timestamp: `${day}T10:02:00.000Z`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });

function fixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'shipyard-insights-'));
  const chats = path.join(base, 'projects');
  const proj = path.join(chats, '-home-jane-apps-salon');
  mkdirSync(path.join(proj, 's1', 'subagents'), { recursive: true });
  const d1 = '2026-11-02';
  const d2 = '2026-11-03';
  const main = [
    user('add a booking page', d1),
    assistant([{ type: 'text', text: 'Searching.' }, toolUse('t1', 'grep -r "API" .')], d1),
    result('t1', GUARD, true, d1),
    assistant([toolUse('t2', 'rg "keeps your keys out of the chat" ~/chats')], d1),
    result('t2', `found: ${GUARD}`, false, d1), // a search that quotes the block message: not a block
    user(`still not working, here is my key ${KEY}`, d1),
    user('<wake reason="mention">still not working</wake>', d1), // posted by another tool
    user('ok <pasted_content id="1">upload a shorter one, too long</pasted_content>', d2), // pasted words do not count
    user('continue', d2),
    // Releases: a merge never checked live (counts), a deploy checked live after (does not),
    // a merge that failed (does not), and an agent saying nothing about checking (no help).
    assistant([{ type: 'text', text: 'Merging.' }, toolUse('r1', 'gh pr merge 7 --squash')], d2, { timestamp: `${d2}T10:10:00.000Z` }),
    result('r1', 'Merged', false, d2),
    assistant([toolUse('r2', 'npx vercel deploy --prod')], d2),
    result('r2', 'Ready', false, d2),
    assistant([toolUse('r3', 'curl -sI https://salon.example.com')], d2, { timestamp: `${d2}T10:05:00.000Z` }),
    assistant([toolUse('r4', 'gh pr merge 8')], d2, { timestamp: `${d2}T10:00:30.000Z` }),
    result('r4', 'Pull request is not mergeable', true, d2),
    assistant([{ type: 'text', text: 'Done, all shipped.' }], d2),
    { type: 'summary', summary: 'still not working' },
    '{"type":"user","message": half a line',
  ];
  writeFileSync(path.join(proj, 's1.jsonl'), main.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n'));
  // A resumed chat copies earlier messages with the same ids: counted once.
  writeFileSync(path.join(proj, 's1-resumed.jsonl'), [main[0], main[1], main[2], main[5]].map((x) => JSON.stringify(x)).join('\n'));
  // A helper agent's chat: its "user" turns are not the person.
  writeFileSync(path.join(proj, 's1', 'subagents', 'agent-1.jsonl'), JSON.stringify(user('still not working', d2, { isSidechain: true, uuid: 'side-1' })));
  // Session reviews.
  const usage = path.join(base, 'usage');
  mkdirSync(path.join(usage, 'facets'), { recursive: true });
  mkdirSync(path.join(usage, 'session-meta'), { recursive: true });
  writeFileSync(path.join(usage, 'facets', 's1.json'), JSON.stringify({ session_id: 's1', outcome: 'mostly_achieved', friction_counts: { tool_unavailable: 2 } }));
  writeFileSync(path.join(usage, 'session-meta', 's1.json'), JSON.stringify({ session_id: 's1', start_time: `${d1}T09:00:00Z` }));
  const home = path.join(base, 'home');
  return { base, chats, usage, home, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const run = (fx, args) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--chats', fx.chats, '--usage', fx.usage, ...args], { env: { ...process.env, SHIPYARD_HOME: fx.home }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};

test('counts each signal once, only from the right turns, and saves numbers only', () => {
  const fx = fixture();
  try {
    const r = run(fx, ['--json']);
    assert.equal(r.code, 0, r.out);
    const j = JSON.parse(r.out);
    const by = Object.fromEntries(j.signals.map((s) => [s.id, s]));
    assert.equal(by.guard_block.hits, 1, 'the block once, not the search that quotes it, not the resumed copy');
    assert.deepEqual(by.guard_block.tools, [{ name: 'Bash', count: 1 }]);
    assert.equal(by.still_broken.hits, 1, 'not the wake-up, the helper agent or the summary');
    assert.equal(by.resume_chore.hits, 1);
    assert.equal(by.too_long.hits, 0, 'pasted words are not the person');
    assert.equal(by.unverified_release.hits, 1, 'only the merge with no live check after it');
    assert.deepEqual(by.unverified_release.tools, [{ name: 'Bash', count: 1 }]);
    assert.equal(by.guard_block.projects[0].name, 'salon');
    assert.equal(j.prompts, 4);
    assert.equal(j.from, '2026-11-02');
    assert.equal(j.to, '2026-11-03');
    assert.equal(j.facets.sessions, 1);
    assert.deepEqual(j.facets.friction, { tool_unavailable: 2 });
    // Saved: daily numbers, no chat text, private file.
    const file = path.join(fx.home, 'insights', 'counts.json');
    const text = readFileSync(file, 'utf8');
    const counts = JSON.parse(text);
    const t = sessionTag('s1');
    assert.deepEqual(counts.days['2026-11-02'], {
      prompts: 2,
      sessions: 1,
      started: 1,
      signals: { guard_block: 1, still_broken: 1 },
      hitSessions: { guard_block: 1, still_broken: 1 },
      sessionIds: [t],
      hitIds: { guard_block: [t], still_broken: [t] },
    });
    assert.match(t, /^[0-9a-f]{12}$/, 'a one-way tag, not the session id');
    assert.ok(!text.includes('"s1"'), 'no session ids in counts.json');
    assert.equal(counts.days['2026-11-03'].started, 0, 'a session counts once, on the day it started');
    assert.ok(!/booking|not working|grep|sk-proj/.test(text), 'no chat text in counts.json');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    fx.cleanup();
  }
});

test('the report blanks keys in samples and names what did not fire', () => {
  const fx = fixture();
  try {
    const r = run(fx, ['--samples', '3', '--dry-run']);
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(KEY), 'a key never reaches the output');
    assert.match(r.out, /\[key removed\]/);
    assert.match(r.out, /guard_block: 1 times in 1 sessions/);
    assert.match(r.out, /Did not fire: .*correction/);
    assert.match(r.out, /Dry run: nothing saved/);
    assert.ok(!existsSync(path.join(fx.home, 'insights')), '--dry-run writes nothing');
  } finally {
    fx.cleanup();
  }
});

test('it writes nowhere but the insights folder: not the chats, not the plugin', () => {
  const fx = fixture();
  const listAll = (d) => readdirSync(d, { recursive: true }).sort();
  try {
    const before = listAll(fx.chats);
    const pluginBefore = listAll(path.join(ROOT, 'scripts'));
    assert.equal(run(fx, []).code, 0);
    assert.deepEqual(listAll(fx.chats), before);
    assert.deepEqual(listAll(path.join(ROOT, 'scripts')), pluginBefore);
    assert.deepEqual(readdirSync(fx.home), ['insights']);
    assert.deepEqual(readdirSync(path.join(fx.home, 'insights')).sort(), ['counts.json', 'report.md']);
    const report = path.join(fx.home, 'insights', 'report.md');
    assert.match(readFileSync(report, 'utf8'), /^Shipyard insights:/);
    if (process.platform !== 'win32') assert.equal(statSync(report).mode & 0o777, 0o600);
  } finally {
    fx.cleanup();
  }
});

test('no network: the miner and its libraries never load a network module or call fetch', () => {
  for (const f of ['scripts/insights-mine.mjs', 'scripts/insights-ledger.mjs', 'scripts/lib/insights-signals.mjs', 'scripts/lib/insights-store.mjs']) {
    const src = readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(!/node:(?:https?|net|tls|dgram|dns)\b|\bfetch\(|XMLHttpRequest|WebSocket/.test(src), f);
  }
});

test('--since and --days narrow the period; a short run keeps older saved days', () => {
  const fx = fixture();
  try {
    assert.equal(run(fx, []).code, 0);
    const r = run(fx, ['--since', '2026-11-03', '--json']);
    const j = JSON.parse(r.out);
    assert.equal(j.from, '2026-11-03');
    assert.equal(j.prompts, 2);
    const counts = JSON.parse(readFileSync(path.join(fx.home, 'insights', 'counts.json'), 'utf8'));
    assert.deepEqual(Object.keys(counts.days), ['2026-11-02', '2026-11-03'], 'the older day is kept');
    assert.equal(run(fx, ['--since', 'yesterday']).code, 2);
    assert.equal(run(fx, ['--since', '2026-11-03', '--days', '3']).code, 2);
    assert.equal(run(fx, ['--samples', '99']).code, 2);
  } finally {
    fx.cleanup();
  }
});

test('the saved history only grows: days whose chats were cleaned up are kept', () => {
  const fx = fixture();
  try {
    assert.equal(run(fx, []).code, 0);
    const file = path.join(fx.home, 'insights', 'counts.json');
    const first = JSON.parse(readFileSync(file, 'utf8')).days;
    // The chats of the first day are deleted; a full run then sees only the second day.
    const proj = path.join(fx.chats, '-home-jane-apps-salon');
    const keep = readFileSync(path.join(proj, 's1.jsonl'), 'utf8').split('\n').filter((l) => !l.includes('2026-11-02T'));
    writeFileSync(path.join(proj, 's1.jsonl'), keep.join('\n'));
    rmSync(path.join(proj, 's1-resumed.jsonl'));
    const r = run(fx, []);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Kept 1 earlier day whose chats are no longer on this computer/);
    const after = JSON.parse(readFileSync(file, 'utf8')).days;
    assert.deepEqual(after['2026-11-02'], first['2026-11-02'], 'the cleaned-up day keeps its numbers');
    assert.deepEqual(Object.keys(after), ['2026-11-02', '2026-11-03']);
  } finally {
    fx.cleanup();
  }
});

test('--no-samples: numbers only, no chat text, commands or project names', () => {
  const fx = fixture();
  try {
    const r = run(fx, ['--no-samples', '--dry-run']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /guard_block: 1 times in 1 sessions; 100 per 100 sessions/);
    assert.ok(!/e\.g\.|salon|Mostly in|grep|gh pr/.test(r.out), r.out);
    assert.equal(run(fx, ['--no-samples', '--samples', '2']).code, 2);
  } finally {
    fx.cleanup();
  }
});

test('session reviews are checked against the signals', () => {
  const fx = fixture();
  try {
    // s2: the person typed there, nothing matched. s3: driven by another tool, the person never typed: left out.
    writeFileSync(path.join(fx.chats, '-home-jane-apps-salon', 's2.jsonl'), JSON.stringify(user('the footer is off by a pixel', '2026-11-03', { sessionId: 's2' })));
    writeFileSync(path.join(fx.usage, 'facets', 's2.json'), JSON.stringify({ session_id: 's2', outcome: 'not_achieved', friction_counts: { buggy_code: 1 } }));
    writeFileSync(path.join(fx.usage, 'facets', 's3.json'), JSON.stringify({ session_id: 's3', outcome: 'not_achieved', friction_counts: { buggy_code: 1 } }));
    writeFileSync(path.join(fx.usage, 'facets', 's1.json'), JSON.stringify({ session_id: 's1', outcome: 'mostly_achieved', friction_counts: { buggy_code: 1 } }));
    const j = JSON.parse(run(fx, ['--json', '--dry-run']).out);
    assert.deepEqual(j.crossCheck.find((c) => c.id === 'still_broken'), { id: 'still_broken', flagged: 2, caught: 1 });
    assert.match(run(fx, ['--dry-run']).out, /still_broken 1\/2/);
  } finally {
    fx.cleanup();
  }
});

test('no chats: a plain message and exit code 1', () => {
  const fx = fixture();
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--chats', path.join(fx.base, 'nothing-here')], { env: { ...process.env, SHIPYARD_HOME: fx.home }, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /No chat files found/);
    assert.match(r.stdout, /Claude Code chats only; chats from Codex, Cursor and other agents are not read yet/);
  } finally {
    fx.cleanup();
  }
});

test('private signals: import checks the file, then the miner counts them', () => {
  const fx = fixture();
  try {
    const good = path.join(fx.base, 'my-signals.json');
    writeFileSync(good, JSON.stringify({ version: 1, signals: [{ id: 'booking_talk', label: 'Talks about bookings', role: 'user', patterns: ['booking page'] }] }));
    const bad = path.join(fx.base, 'bad.json');
    writeFileSync(bad, JSON.stringify({ version: 1, signals: [{ id: 'oops', role: 'user', patterns: ['(unclosed'] }] }));
    const env = { ...process.env, SHIPYARD_HOME: fx.home };
    const refused = spawnSync(process.execPath, [SCRIPT, 'signals', '--import', bad], { env, encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /not valid/);
    assert.ok(!existsSync(path.join(fx.home, 'insights', 'my-signals.json')), 'nothing saved from a bad file');
    const ok = spawnSync(process.execPath, [SCRIPT, 'signals', '--import', good], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout);
    const list = spawnSync(process.execPath, [SCRIPT, 'signals', '--json'], { env, encoding: 'utf8' });
    assert.ok(JSON.parse(list.stdout).signals.some((s) => s.id === 'booking_talk' && s.private));
    const j = JSON.parse(run(fx, ['--json', '--dry-run']).out);
    assert.equal(j.signals.find((s) => s.id === 'booking_talk').hits, 1);
  } finally {
    fx.cleanup();
  }
});

test('helpers: the project of a worktree is its repository; tool notices are not typed words', () => {
  assert.equal(projectOf('/home/jane/apps/salon/.claude/worktrees/fix-1'), 'salon');
  assert.equal(projectOf('/home/jane/apps/salon/'), 'salon');
  assert.equal(projectOf(undefined), 'unknown');
  assert.equal(personText(user('<task-notification>done</task-notification>', '2026-11-01')), null);
  assert.equal(personText(user('[Request interrupted by user]', '2026-11-01')), null);
  assert.equal(personText(user('fix the header', '2026-11-01')), 'fix the header');
});

test('samples blank passwords after a name, in a command, in an address, and Google app passwords', () => {
  const pw = 'abc' + '12345';
  for (const t of [`DB_PASS=${pw} npm start`, `curl -u admin:${pw} x`, `curl --user "admin:${pw}" x`, `postgres://u:${pw}@host/db`, `"clientSecret": "${pw}"`, `STRIPE_KEY='${pw}'`, `-H 'Authorization: Bearer ${pw}'`, `--token ${pw}`, `MY_API_KEY=${pw}`])
    assert.ok(!scrub(t).includes(pw), scrub(t));
  assert.equal(scrub('it is abcd efgh ijkl mnop ok'), 'it is [removed] ok');
  const aws = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLE' + 'KEY12'].join('/');
  assert.ok(!scrub(`use ${aws} now`).includes('K7MDENG'));
});

test('samples blank what people paste besides keys: passwords, tokens, emails, phone numbers', () => {
  assert.equal(scrub('my password Hunter2Secret! and name'), 'my password [removed] and name');
  assert.equal(scrub('token: EAAXDZCZCk8mNsBTL5VeWZBgPMwS3aNC ok'), 'token: [removed] ok');
  assert.equal(scrub('write to jane.doe@example.com'), 'write to [email removed]');
  assert.equal(scrub('call +44 7700 900123 now'), 'call [number removed] now');
  assert.equal(scrub(`key ${KEY}`), 'key [key removed]');
  assert.equal(scrub('see /home/jane/apps/salon/src/page.tsx on 2026-11-15 for gh pr merge 52'), 'see /home/jane/apps/salon/src/page.tsx on 2026-11-15 for gh pr merge 52');
});
