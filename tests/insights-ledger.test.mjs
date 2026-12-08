// The insights ledger (is each fix working?) and the session-start nudge that brings the person back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verdict, addEntry, chance } from '../scripts/insights-ledger.mjs';
import { insightsNudge, saveCounts, readCounts, DAY_MS } from '../scripts/lib/insights-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = path.join(ROOT, 'scripts', 'insights-ledger.mjs');
const day = (start, i) => new Date(Date.parse(`${start}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10);

/**
 * Daily counts: `before` days at a hits a day, then `after` days at b a day (10 prompts, `s` sessions a day).
 * `ha`/`hb`: the sessions those hits came from each day; left out, the file is an older one without them.
 * These are older files (no session tags): the ledger counts session-days on both sides.
 */
function counts({ applied = '2026-11-15', before = 28, after = 14, a = 4, b = 1, s = 2, ha, hb, signal = 'permission_stall' } = {}) {
  const days = {};
  for (let i = -before; i < after; i++) {
    const h = i < 0 ? ha : hb;
    days[day(applied, i)] = { prompts: 10, sessions: s, started: s, signals: { [signal]: i < 0 ? a : b }, ...(h === undefined ? {} : { hitSessions: { [signal]: h } }) };
  }
  return { version: 1, generatedAt: `${day(applied, after - 1)}T12:00:00.000Z`, days };
}

/**
 * Daily counts with session tags. `active(i)`: the sessions typed in on day i (relative to the fix);
 * `fired(i)`: the sessions the signal fired in that day (each fires once).
 */
function tagged({ applied = '2026-11-15', before = 112, after = 14, active, fired, signal = 'permission_stall' }) {
  const days = {};
  for (let i = -before; i < after; i++) {
    const ids = active(i);
    const hit = fired(i);
    days[day(applied, i)] = { prompts: 10, sessions: ids.length, started: 0, signals: { [signal]: hit.length }, hitSessions: { [signal]: hit.length }, sessionIds: ids, hitIds: { [signal]: hit } };
  }
  return { version: 1, generatedAt: `${day(applied, after - 1)}T12:00:00.000Z`, days };
}
const entry = (o = {}) => ({ id: 1, change: 'Allow rule for merges', signal: 'permission_stall', applied: '2026-11-15', baselineDays: 28, status: 'active', ...o });
// Sixteen weeks of steady history, so the signal's own ups and downs are known.
const LONG = { before: 112 };

test('verdicts: working, no clear change, worse (with enough history to know the usual swing)', () => {
  assert.equal(verdict(entry(), counts({ ...LONG, a: 4, b: 1 })).verdict, 'working');
  assert.equal(verdict(entry(), counts({ ...LONG, a: 4, b: 4 })).verdict, 'no clear change');
  assert.equal(verdict(entry(), counts({ ...LONG, a: 1, b: 2 })).verdict, 'worse');
  assert.equal(verdict(entry(), counts({ ...LONG, a: 2, b: 4, ha: 1, hb: 2 })).verdict, 'worse');
  const v = verdict(entry(), counts({ ...LONG, a: 4, b: 1 }));
  assert.equal(v.before.per100Sessions, 100, 'older counts: every session-day of the 56 had it');
  assert.equal(v.after.per100Sessions, 50);
  assert.equal(v.daysSince, 14);
  assert.deepEqual(v.swing, { days: 14, compared: 71, asFar: 0 });
  assert.match(v.next, /Keep it/);
  assert.match(v.why, /Other changes in the same weeks .* can also explain this/);
  assert.match(verdict(entry(), counts({ ...LONG, a: 1, b: 2 })).why, /can also explain this/);
  assert.match(verdict(entry(), counts({ ...LONG, a: 4, b: 4 })).next, /Make it stronger/);
});

test('one unit on both sides: distinct sessions, so a long session counts once however many days it runs', () => {
  // 10 sessions a day, each new. Before: 1 in 10 fires, every day the same one (s-<i>-0). Since: none.
  const fresh = (i) => Array.from({ length: 10 }, (_, k) => `s${i}-${k}`);
  const c = tagged({ active: fresh, fired: (i) => (i < 0 ? [`s${i}-0`] : []) });
  const v = verdict(entry(), c);
  assert.equal(v.before.method, 'distinct');
  assert.deepEqual([v.before.sessions, v.before.units], [280, 28]);
  assert.deepEqual([v.after.sessions, v.after.units], [140, 0]);
  assert.equal(v.verdict, 'working', v.why);
  assert.match(v.why, /fired in 28 of 280 sessions before \(10%\), 0 of 140 since \(0%\)/);
  // The same session open all 28 days and firing every day is one session, not 28.
  const lng = tagged({ active: (i) => ['long', ...fresh(i)], fired: (i) => (i < 0 ? ['long'] : []) });
  const v2 = verdict(entry(), lng);
  assert.deepEqual([v2.before.sessions, v2.before.units], [281, 1]);
  assert.equal(v2.verdict, 'not enough data', 'one session, however long, is no baseline');
  // A helper agent's own session (never typed in) is not counted on either side.
  const helper = tagged({ active: fresh, fired: (i) => (i < 0 ? [`s${i}-0`, `helper${i}`] : []) });
  assert.deepEqual([verdict(entry(), helper).before.units], [28]);
});

test('no verdict inside the signal\'s own swing, or without the history to know it', () => {
  // A signal that sits at 10% of sessions for four weeks, then 30% for two, over and over. Since the fix: 20%.
  const fresh = (i) => Array.from({ length: 10 }, (_, k) => `s${i}-${k}`);
  const share = (i) => (i >= 0 ? 2 : i >= -28 ? 1 : [1, 1, 1, 1, 3, 3][Math.floor((i + 112) / 7) % 6]);
  const v = verdict(entry(), tagged({ active: fresh, fired: (i) => fresh(i).slice(0, share(i)) }));
  assert.ok(v.ratio >= 1.25 && v.chance < 0.05, `the plain before/since comparison alone would say worse: ${v.why}`);
  assert.equal(v.verdict, 'no clear change');
  assert.match(v.why, /but 11 of 71 earlier stretches of 14 days rose this far against the 28 days before them, so the signal moves this much without any fix/);
  // The same rise on a signal that never moved like that before: worse.
  const steady = verdict(entry(), tagged({ active: fresh, fired: (i) => fresh(i).slice(0, i >= 0 ? 2 : 1) }));
  assert.equal(steady.verdict, 'worse', steady.why);
  assert.match(steady.why, /more than the signal moves on its own \(0 of 71 earlier stretches/);
  // The same drop as the "working" case above, but only four weeks of history before the fix.
  const short = verdict(entry(), counts({ a: 4, b: 1 }));
  assert.equal(short.verdict, 'no clear change');
  assert.match(short.why, /too little history to know the signal's usual ups and downs \(0 earlier stretches of 14 days to compare with; needs 20\)/);
  assert.match(short.next, /^Check again in a few weeks/);
  // A fix that has run for months is still compared with stretches of at most 28 days, so its history to compare
  // with grows as it ages instead of shrinking.
  const aged = verdict(entry(), counts({ before: 120, after: 90, a: 4, b: 1 }));
  assert.equal(aged.verdict, 'working', aged.why);
  assert.equal(aged.swing.days, 28);
  assert.match(aged.why, /earlier stretches of 28 days/);
});

test('no verdict on tiny counts: a big-looking drop that chance explains is "no clear change"', () => {
  // 6 sessions out of 56, then 1 in 28: a 67% drop, but one fewer event would be the same rate.
  const days = counts({ a: 0, b: 0 }).days;
  const keys = Object.keys(days).sort();
  for (const k of keys.slice(0, 6)) days[k].signals.permission_stall = 1;
  days[keys.at(-1)].signals.permission_stall = 1;
  const v = verdict(entry(), { days });
  assert.equal(v.verdict, 'no clear change');
  assert.match(v.why, /small enough to be chance/);
  assert.ok(chance(6, 1, 56, 28, 'low') > 0.05);
  assert.ok(chance(56, 14, 56, 28, 'low') < 0.001);
  assert.ok(chance(14, 28, 56, 28, 'high') < 0.001);
  assert.equal(chance(0, 0, 56, 28, 'low'), 1);
});

test('not enough data: too few sessions or too few times in the baseline', () => {
  assert.equal(verdict(entry(), counts({ s: 0.5 })).verdict, 'not enough data', '14 sessions before');
  const rare = counts({ a: 0, b: 0 });
  const keys = Object.keys(rare.days).sort();
  for (const k of keys.slice(0, 3)) rare.days[k].signals.permission_stall = 1;
  const v = verdict(entry(), rare);
  assert.equal(v.verdict, 'not enough data');
  assert.match(v.why, /fired 3 times in 3 sessions in the baseline/);
  // A tiny baseline says so from the first day after the fix: waiting cannot fix a baseline.
  const tiny = counts({ a: 0, b: 1, after: 1 });
  for (const k of Object.keys(tiny.days).sort().slice(0, 2)) tiny.days[k].signals.permission_stall = 1;
  assert.equal(verdict(entry(), tiny).verdict, 'not enough data');
  // Zero before and so far zero since: still too early (it may yet become "never fired").
  assert.equal(verdict(entry({ signal: 'too_long' }), counts({ after: 1 })).verdict, 'too early');
});

test('hits come in bursts: a verdict counts the sessions a signal fired in, not every hit', () => {
  // 5 blocks in one session, then none: one bad session is no baseline.
  const one = counts({ a: 0, b: 0 });
  const first = Object.keys(one.days).sort()[0];
  one.days[first].signals.permission_stall = 5;
  one.days[first].hitSessions = { permission_stall: 1 };
  const v1 = verdict(entry(), one);
  assert.equal(v1.verdict, 'not enough data');
  assert.match(v1.why, /fired 5 times in 1 session in the baseline/);
  // The same rate of sessions before and since, but one session since hit it 20 times: no clear change, not worse.
  const burst = counts({ ...LONG, a: 1, b: 1, ha: 1, hb: 1 });
  burst.days['2026-11-20'].signals.permission_stall = 20;
  const v2 = verdict(entry(), burst);
  assert.equal(v2.verdict, 'no clear change', v2.why);
  assert.equal(v2.after.hits, 33, 'the raw hits are still shown');
  assert.equal(v2.after.units, 14);
  assert.match(v2.why, /fired in 28 of 56 sessions before \(50%\), 14 of 28 since \(50%\); 28 times, then 33 \(older counts: sessions counted once a day\)/);
});

test('a partial miner run never lowers a saved day: same prompts, fewer hits keep the saved hits', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'shipyard-counts-'));
  const env = { SHIPYARD_HOME: base };
  try {
    const d = (prompts, hits, hs, extra = {}) => ({ prompts, sessions: 2, started: 1, signals: { permission_stall: hits, ...extra }, hitSessions: { permission_stall: hs } });
    saveCounts({ generatedAt: '2026-12-07T00:00:00Z', days: { '2026-12-06': d(10, 3, 2), '2026-12-07': d(4, 1, 1) } }, env);
    // Helper-agent chats (no prompts of their own) are gone: the same prompts, fewer hits.
    let saved = saveCounts({ generatedAt: '2026-12-08T00:00:00Z', days: { '2026-12-06': d(10, 0, 0, { too_long: 1 }) } }, env);
    assert.deepEqual(saved.days['2026-12-06'].signals, { permission_stall: 3, too_long: 1 }, 'each signal keeps the larger count');
    assert.deepEqual(saved.days['2026-12-06'].hitSessions, { permission_stall: 2 });
    assert.equal(saved.kept, 1, 'the unseen day is kept');
    // Fewer prompts: still merged, never lowered.
    saved = saveCounts({ generatedAt: '2026-12-08T00:00:00Z', days: { '2026-12-06': d(6, 1, 1) } }, env);
    assert.equal(saved.days['2026-12-06'].prompts, 10);
    assert.equal(saved.days['2026-12-06'].signals.permission_stall, 3);
    // More prompts: still merged field by field, so a signal counted more strictly today never lowers the saved day.
    saved = saveCounts({ generatedAt: '2026-12-09T00:00:00Z', days: { '2026-12-06': d(12, 2, 1) } }, env);
    assert.deepEqual(readCounts(env).days['2026-12-06'], { prompts: 12, sessions: 2, started: 1, signals: { permission_stall: 3, too_long: 1 }, hitSessions: { permission_stall: 2 } });
    // Session tags are merged as a union: a run that no longer sees one session keeps it.
    const t = (prompts, ids, hit) => ({ prompts, sessions: ids.length, started: 0, signals: { guard_block: hit.length }, hitSessions: { guard_block: hit.length }, sessionIds: ids, hitIds: { guard_block: hit } });
    saveCounts({ generatedAt: '2026-12-09T00:00:00Z', days: { '2026-12-01': t(5, ['aaa', 'bbb'], ['aaa']) } }, env);
    saved = saveCounts({ generatedAt: '2026-12-10T00:00:00Z', days: { '2026-12-01': t(9, ['bbb', 'ccc'], ['ccc']) } }, env);
    assert.deepEqual(saved.days['2026-12-01'], {
      prompts: 9,
      sessions: 3,
      started: 0,
      signals: { guard_block: 1 },
      hitSessions: { guard_block: 2 },
      sessionIds: ['aaa', 'bbb', 'ccc'],
      hitIds: { guard_block: ['aaa', 'ccc'] },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the baseline recorded when the fix was added outlives the chats it came from', () => {
  const full = counts();
  const ledger = { entries: [] };
  const { entry: e } = addEntry(ledger, { change: 'Allow rule', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: full, now: Date.parse('2026-11-15T09:00:00Z') });
  assert.deepEqual([e.baseline.sessions, e.baseline.hits, e.baseline.from, e.baseline.to], [56, 112, '2026-10-18', '2026-11-14']);
  assert.equal(e.baseline.days, 28);
  // Later the old days are gone from the counts: the verdict still has its baseline.
  const onlyAfter = { days: Object.fromEntries(Object.entries(full.days).filter(([d]) => d >= '2026-11-15')) };
  const v = verdict(e, onlyAfter);
  assert.equal(v.baselineFrom, 'recorded');
  assert.deepEqual([v.before.sessions, v.before.units], [56, 56]);
  // ...but with no history left, the signal's usual swing is unknown, so it cannot say "working" yet.
  assert.equal(v.verdict, 'no clear change');
  assert.match(v.why, /too little history/);
  // With the history kept, the counts win over the recorded baseline (they count sessions the same way or better).
  assert.equal(verdict(e, counts(LONG)).baselineFrom, 'counts');
  assert.equal(verdict(e, counts(LONG)).verdict, 'working');
  // An entry from before baselines saved their days: kept while the counts start after it.
  const legacy = { ...e, baseline: { ...e.baseline, days: undefined, method: undefined } };
  assert.equal(verdict(legacy, onlyAfter).baselineFrom, 'recorded');
  assert.equal(verdict(legacy, counts(LONG)).baselineFrom, 'counts');
  // Added again after a fuller run: the baseline grows, never shrinks.
  const partial = { days: Object.fromEntries(Object.entries(full.days).filter(([d]) => d >= '2026-11-10')) };
  const l2 = { entries: [] };
  addEntry(l2, { change: 'x', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: partial });
  assert.equal(l2.entries[0].baseline.sessions, 10);
  assert.equal(addEntry(l2, { change: 'x', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: full }).updated, true);
  assert.equal(l2.entries[0].baseline.sessions, 56);
  assert.equal(addEntry(l2, { change: 'x', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: partial }).updated, false);
  assert.equal(l2.entries[0].baseline.sessions, 56);
  // A baseline recorded before session tags is replaced by one that counts distinct sessions over the same days.
  const t = tagged({ before: 28, active: (i) => [`s${i}`, 'long'], fired: (i) => (i < 0 ? [`s${i}`] : []) });
  assert.equal(addEntry(l2, { change: 'x', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: t }).updated, true);
  assert.deepEqual([l2.entries[0].baseline.method, l2.entries[0].baseline.sessions, l2.entries[0].baseline.hitSessions], ['distinct', 29, 28]);
  // An old entry with no `days` saved: a thinner run does not replace it.
  const old = { entries: [{ ...entry(), change: 'y', baseline: { from: '2026-10-18', to: '2026-11-14', sessions: 56, hits: 112, hitSessions: 56 } }] };
  assert.equal(addEntry(old, { change: 'y', signal: 'permission_stall', applied: '2026-11-15' }, { knownSignals: ['permission_stall'], counts: partial }).updated, false);
});

test('verdicts: too early, not enough data, never fired', () => {
  assert.equal(verdict(entry(), counts({ after: 3 })).verdict, 'too early');
  assert.equal(verdict(entry(), counts({ after: 8, s: 2 })).verdict, 'too early', '16 sessions since');
  assert.equal(verdict(entry(), counts({ before: 1 })).verdict, 'not enough data');
  assert.equal(verdict(entry({ signal: 'too_long' }), counts()).verdict, 'never fired');
  assert.equal(verdict(entry({ applied: '2027-01-01' }), counts()).verdict, 'too early', 'a fix newer than the counts');
  assert.equal(verdict(entry(), null).verdict, 'too early');
});

test('add: checks every field in plain words, numbers entries, and does not add the same fix twice', () => {
  const ledger = { entries: [] };
  const known = ['permission_stall', 'too_long'];
  const now = Date.parse('2026-12-04T10:00:00Z');
  const { entry: e1 } = addEntry(ledger, { change: 'Brevity rule', signal: 'too_long' }, { knownSignals: known, now });
  assert.deepEqual([e1.id, e1.applied, e1.baselineDays, e1.status], [1, '2026-12-04', 28, 'active']);
  assert.equal(addEntry(ledger, { change: 'Brevity rule', signal: 'too_long' }, { knownSignals: known, now }).added, false);
  assert.equal(addEntry(ledger, { change: 'Merge OK', signal: 'permission_stall', applied: '2026-11-30' }, { knownSignals: known, now }).entry.id, 2);
  assert.throws(() => addEntry(ledger, { change: '', signal: 'too_long' }, { knownSignals: known }), /--change/);
  assert.throws(() => addEntry(ledger, { change: 'x', signal: 'nope' }, { knownSignals: known }), /no signal "nope"/);
  assert.throws(() => addEntry(ledger, { change: 'x', signal: 'too_long', applied: '2026-02-30' }, { knownSignals: known }), /--applied/);
  assert.throws(() => addEntry(ledger, { change: 'x', signal: 'too_long', baselineDays: 2 }, { knownSignals: known }), /--baseline-days/);
});

test('the command line: add, list, check, retire, writing only ~/.shipyard/insights/ledger.json', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'shipyard-ledger-'));
  const home = path.join(base, 'home');
  const env = { ...process.env, SHIPYARD_HOME: home };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [LEDGER, ...args], { env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  try {
    assert.match(cli('--help').out, /add --change/);
    assert.equal(cli('check').code, 0, 'nothing tracked is not an error');
    let r = cli('add', '--change', 'Allow rule for merges', '--signal', 'permission_stall', '--applied', '2026-11-15', '--baseline-days', '28');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Tracking fix 1/);
    assert.match(r.out, /no baseline was recorded\. Run node insights-mine\.mjs/);
    assert.equal(cli('add', '--change', 'x', '--signal', 'made_up').code, 2);
    r = cli('check');
    assert.equal(r.code, 1);
    assert.match(r.out, /Run node insights-mine\.mjs first/);
    mkdirSync(path.join(home, 'insights'), { recursive: true });
    writeFileSync(path.join(home, 'insights', 'counts.json'), JSON.stringify(counts(LONG)));
    r = cli('check', '--json');
    const j = JSON.parse(r.out);
    assert.equal(j.results[0].verdict, 'working');
    assert.match(cli('check').out, /Next: Keep it/);
    r = cli('add', '--change', 'Allow rule for merges', '--signal', 'permission_stall', '--applied', '2026-11-15');
    assert.match(r.out, /Its baseline is now 56 of 56 sessions \(112 times\)/);
    // A fix that made things worse: the check says so and exits 1.
    writeFileSync(path.join(home, 'insights', 'counts.json'), JSON.stringify(counts({ ...LONG, a: 1, b: 4 })));
    r = cli('check');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /WORSE/);
    assert.match(r.out, /Undo it or rework it now/);
    assert.match(r.out, /Other changes in the same weeks/);
    writeFileSync(path.join(home, 'insights', 'counts.json'), JSON.stringify(counts()));
    assert.match(cli('list').out, /1\. \[active\] Allow rule for merges -> permission_stall, since 2026-11-15/);
    assert.equal(cli('retire', '1', '--note', 'kept as a rule').code, 0);
    const saved = JSON.parse(readFileSync(path.join(home, 'insights', 'ledger.json'), 'utf8'));
    assert.equal(saved.entries[0].status, 'retired');
    assert.match(cli('check').out, /nothing to judge/);
    assert.equal(cli('retire', '9').code, 2);
    assert.equal(cli('launch').code, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function nudgeHome({ counts: c, ledger } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'shipyard-nudge-'));
  const dir = path.join(base, 'insights');
  if (c || ledger) mkdirSync(dir, { recursive: true });
  if (c) writeFileSync(path.join(dir, 'counts.json'), JSON.stringify(c));
  if (ledger) writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify(ledger));
  return { base, env: { SHIPYARD_HOME: base }, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('nudge: silent for someone who never used insights, and while the last run is recent', () => {
  const now = Date.parse('2026-12-20T09:00:00Z');
  const never = nudgeHome();
  try {
    assert.equal(insightsNudge({ env: never.env, now }), '');
    assert.ok(!existsSync(path.join(never.base, 'insights')), 'and writes nothing');
  } finally {
    never.cleanup();
  }
  const recent = nudgeHome({ counts: { generatedAt: new Date(now - 3 * DAY_MS).toISOString(), days: {} } });
  try {
    assert.equal(insightsNudge({ env: recent.env, now }), '');
  } finally {
    recent.cleanup();
  }
});

test('nudge: after two weeks, one line naming the waiting fixes, then quiet for a week', () => {
  const now = Date.parse('2026-12-20T09:00:00Z');
  const h = nudgeHome({ counts: { generatedAt: new Date(now - 15 * DAY_MS).toISOString(), days: {} }, ledger: { entries: [entry(), entry({ id: 2, status: 'retired' })] } });
  try {
    const line = insightsNudge({ env: h.env, now });
    assert.match(line, /^Shipyard insights last looked at your chats 15 days ago\. 1 fix is waiting for a verdict\. Type \/shipyard:insights/);
    assert.ok(!line.includes('\n'));
    assert.equal(insightsNudge({ env: h.env, now: now + DAY_MS }), '', 'not again the next day');
    assert.notEqual(insightsNudge({ env: h.env, now: now + 7 * DAY_MS }), '', 'again a week later');
    assert.equal(insightsNudge({ env: { ...h.env, SHIPYARD_NO_INSIGHTS_NUDGE: '1' }, now: now + 30 * DAY_MS }), '');
  } finally {
    h.cleanup();
  }
});

test('the session-start hook prints the nudge (and only local files are read for it)', () => {
  const h = nudgeHome({ ledger: { entries: [entry()] } });
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'update-check.mjs')], { env: { ...process.env, SHIPYARD_HOME: h.base, SHIPYARD_NO_UPDATE_CHECK: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0);
    const msg = JSON.parse(r.stdout).systemMessage;
    assert.match(msg, /last looked at your chats not yet\. 1 fix is waiting for a verdict/);
  } finally {
    h.cleanup();
  }
});
