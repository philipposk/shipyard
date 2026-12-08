#!/usr/bin/env node
// The insights ledger: every fix made from an insights report (a rule, a skill, a hook, a setting) is
// written down with the signal it should lower and the day it took effect. `check` then compares the share of
// sessions the signal fired in during the weeks before with the time since, from the miner's daily counts, and
// says whether the fix is working only when the change is bigger than chance and than the signal's own ups and
// downs before the fix. Reads and writes only ~/.shipyard/insights. No network.
import { runCli, isMain } from './provision/common.mjs';
import * as log from './lib/log.mjs';
import { DAY_MS, daySessions, insightsPaths, loadSignals, readCounts, readLedger, saveLedger } from './lib/insights-store.mjs';

export const MIN_DAYS_AFTER = 7;
export const MIN_SESSIONS = 20; // in the baseline and since the fix
export const MIN_BASE_HITS = 5; // the signal must have fired in this many sessions in the baseline
export const WORKING = 0.6; // since <= 60% of before
export const WORSE = 1.25; // since >= 125% of before
export const ALPHA = 0.05; // how unlikely the change must be by chance alone
export const RETIRE_AFTER_DAYS = 28;
// The signal's own ups and downs: on every earlier day with the data for it, compare the same length of time
// with the baseline days before it, as if a fix had been made that day. A real change must be bigger than all
// but this share of those (no fix was made on most of those days, so they show how much it moves on its own).
export const SWING_SHARE = 0.05;
export const MIN_SWING_DAYS = 20; // fewer earlier days to compare with and the usual ups and downs are unknown
// Longer since the fix: the earlier stretches stay this long. Shorter stretches swing more, so this only makes a
// verdict harder, and it lets the history to compare with grow as the fix ages instead of shrinking.
export const SWING_MAX_DAYS = 28;

const HELP = `
Track whether the fixes you make from an insights report actually help.

Usage:
  node insights-ledger.mjs add --change "<what changed>" --signal <id> [--applied <YYYY-MM-DD>] [--baseline-days <n>] [--note "<text>"]
  node insights-ledger.mjs list
  node insights-ledger.mjs check
  node insights-ledger.mjs retire <entry number> [--note "<why>"]

  add      record a fix: what changed, the signal it should lower (see: insights-mine.mjs signals),
           the day it took effect (default today) and how many days before it to compare with (default 28).
           It also records where the signal stood in those days (run insights-mine.mjs first), so the
           verdict keeps its baseline even after old chats are cleaned up.
  list     every fix, with its number
  check    a verdict per fix from the latest daily counts (run insights-mine.mjs first), and what to do next
  retire   stop tracking a fix (kept in the file, marked retired)
  --json   print the result as JSON

Verdicts compare the share of sessions the signal fired in, before the fix and since: of the distinct
sessions you typed in during those days, how many it fired in (each session counts once, so one bad session
with 30 blocks cannot decide a verdict):
  working          fell by 40% or more, by more than chance would explain, and by more than the signal
                   moves on its own (see below)
  no clear change  anything else: make the fix stronger, or try another kind of fix
  worse            rose by 25% or more, by more than chance would explain, and by more than the signal
                   moves on its own: undo or rework it
  too early        under 7 days or 20 sessions since the fix
  not enough data  under 20 sessions in the baseline, or the signal fired in under 5 of them:
                   a verdict would be a guess, and waiting will not change that
  never fired      the signal was zero before and since: it does not measure this fix
Moves on its own: on each earlier day with enough sessions, the same number of days (up to ${SWING_MAX_DAYS}) is compared
with the baseline days before it, as if a fix had been made then. "working" and "worse" need a change that at most
${Math.round(SWING_SHARE * 100)}% of those earlier comparisons reach, and ${MIN_SWING_DAYS} of them to compare with. Other changes
in the same weeks can still explain a verdict.
Writes only ~/.shipyard/insights/ledger.json.
Exit code: 0 done, 1 a problem or a fix made things worse, 2 wrong options.
`;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const validDay = (d) => DAY_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && shift(d, 0) === d;
const per100 = (hits, n) => (n > 0 ? Math.round((hits / n) * 1000) / 10 : null);

/**
 * The sessions a signal fired in on one saved day, for files without session tags: at most the sessions the
 * person typed in that day. The oldest files only have the number of times it fired: then at most one per session.
 */
export function dayHitSessions(v, signal) {
  const saved = v?.hitSessions?.[signal];
  const n = saved !== undefined ? Number(saved) || 0 : Number(v?.signals?.[signal]) || 0;
  return Math.min(n, daySessions(v));
}

/**
 * Sum a signal over [from, to] (inclusive days), in one unit on both sides:
 * `sessions` = distinct sessions the person typed in during those days, `units` = how many of those sessions the
 * signal fired in (each counted once, however often it fired). `hits` is how often it fired, shown to the person only.
 * Files from before session tags were saved have no way to tell sessions apart across days: then both sides
 * count session-days instead (`method: 'session-days'`).
 */
export function sumRange(days, signal, from, to) {
  let prompts = 0;
  let hits = 0;
  let dayCount = 0;
  let tagged = true;
  const active = new Set();
  const fired = new Set();
  let sessionDays = 0;
  let hitDays = 0;
  for (const [d, v] of Object.entries(days ?? {})) {
    if (d < from || d > to) continue;
    dayCount++;
    prompts += Number(v?.prompts) || 0;
    hits += Number(v?.signals?.[signal]) || 0;
    sessionDays += daySessions(v);
    hitDays += dayHitSessions(v, signal);
    if (!Array.isArray(v?.sessionIds)) {
      if ((Number(v?.prompts) || 0) > 0 || (Number(v?.signals?.[signal]) || 0) > 0) tagged = false;
      continue;
    }
    for (const t of v.sessionIds) active.add(t);
    for (const t of v.hitIds?.[signal] ?? []) fired.add(t);
  }
  let sessions = sessionDays;
  let units = hitDays;
  if (tagged) {
    sessions = active.size;
    units = 0;
    // Only sessions the person typed in during these days: a helper agent's own session is not in the count.
    for (const t of fired) if (active.has(t)) units++;
  }
  return { from, to, prompts, sessions, hits, units, days: dayCount, method: tagged ? 'distinct' : 'session-days', per100Sessions: per100(units, sessions), per100Prompts: per100(hits, prompts) };
}

/**
 * Chance of a split at least this lopsided if the fix changed nothing (Fisher's exact test).
 * `before` of `eb` sessions had the signal, then `after` of `ea`. With no real change, the before + after sessions
 * that had it are a random draw from all eb + ea sessions. `tail`: 'low' = P(after or fewer), 'high' = P(after or more).
 */
export function chance(before, after, eb, ea, tail) {
  const N = eb + ea;
  const k = Math.min(before + after, N);
  if (k === 0 || eb <= 0 || ea <= 0) return 1;
  const lf = (n) => {
    let x = 0;
    for (let i = 2; i <= n; i++) x += Math.log(i);
    return x;
  };
  const lc = (n, r) => lf(n) - lf(r) - lf(n - r);
  const total = lc(N, k);
  let sum = 0;
  for (let i = Math.max(0, k - eb); i <= Math.min(k, ea); i++) {
    if ((tail === 'low' && i <= after) || (tail === 'high' && i >= after)) sum += Math.exp(lc(ea, i) + lc(eb, k - i) - total);
  }
  return Math.min(1, sum);
}

/**
 * The signal's own ups and downs before the fix. For every earlier day `d` where it can be done, the change from
 * the `baselineDays` days before `d` to the `len` days from `d` on (all before `applied`), as a ratio of shares,
 * counted with the same rules as a verdict (days with too few sessions, or a baseline where the signal fired in
 * under MIN_BASE_HITS sessions, are left out). Returns { len, ratios }.
 */
export function swing(days, signal, applied, len, baselineDays = 28) {
  const list = Object.entries(days ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const ratios = [];
  if (!list.length || len < 1) return { len, ratios };
  const slice = (from, to) => {
    const out = {};
    for (const [d, v] of list) {
      if (d > to) break;
      if (d >= from) out[d] = v;
    }
    return out;
  };
  const lastStart = shift(applied, -len);
  for (let d = shift(list[0][0], baselineDays); d <= lastStart; d = shift(d, 1)) {
    const b = sumRange(slice(shift(d, -baselineDays), shift(d, -1)), signal, shift(d, -baselineDays), shift(d, -1));
    if (b.sessions < MIN_SESSIONS || b.units < MIN_BASE_HITS) continue;
    const a = sumRange(slice(d, shift(d, len - 1)), signal, d, shift(d, len - 1));
    if (a.sessions < MIN_SESSIONS) continue;
    ratios.push(a.units / a.sessions / (b.units / b.sessions));
  }
  return { len, ratios };
}

const NEXT = {
  working: 'Keep it.',
  'no clear change': 'Make it stronger: read the new samples, then rework the fix once (sharper wording, or a hook instead of a rule). Still no change after that: retire it and try a different kind of fix.',
  worse: 'Undo it or rework it now.',
  'too early': 'Wait, and run the miner again in a week.',
  'not enough data': 'The signal is too rare here for a verdict. Track it with a signal that fires more often, or keep it without a verdict.',
  'never fired': 'Retire it from the ledger and track the fix with a signal that measures it.',
};

const pct = (units, n) => (n > 0 ? `${Math.round((units / n) * 1000) / 10}%` : 'n/a');
const pctOf = (r) => `${Math.round(r * 1000) / 10}%`;
export const OTHER_CAUSES = 'Other changes in the same weeks (other fixes, a different kind of work) can also explain this.';

/** The baseline the ledger recorded, as a sumRange result (older entries count session-days). */
function recordedRange(rec, before) {
  const hits = Number(rec.hits) || 0;
  const sessions = Number(rec.sessions) || 0;
  const units = Math.min(rec.hitSessions !== undefined ? Number(rec.hitSessions) || 0 : hits, sessions);
  return { ...before, prompts: rec.prompts ?? 0, sessions, hits, units, days: rec.days ?? null, method: rec.method ?? 'session-days', per100Sessions: per100(units, sessions), per100Prompts: per100(hits, rec.prompts ?? 0) };
}

/**
 * Use the recorded baseline over the one in the counts? Yes when it covers days the counts no longer have
 * (the saved counts were lost or started later), or counts the same way and saw more sessions.
 * `firstDay` is the first day in the counts.
 */
export function preferRecorded(rec, before, firstDay) {
  if (!rec || !(Number(rec.sessions) > 0)) return false;
  if (before.sessions === 0) return true;
  if (rec.days !== undefined ? Number(rec.days) > before.days : !firstDay || firstDay > (rec.from ?? before.from)) return true;
  return (rec.method ?? 'session-days') === before.method && Number(rec.sessions) > before.sessions;
}

/**
 * The verdict for one ledger entry from the daily counts.
 * Before = the `baselineDays` days up to the day before `applied` (or the baseline recorded when the fix was
 * added, when the counts no longer cover it); since = `applied` to the last counted day. Both sides count the
 * distinct sessions the person typed in, and how many of them the signal fired in. "working" and "worse" also
 * need the rate since the fix to leave the signal's own range over earlier stretches of the same length.
 */
export function verdict(entry, counts) {
  const days = counts?.days ?? {};
  const last = Object.keys(days).sort().at(-1) ?? null;
  const baselineDays = entry.baselineDays ?? 28;
  let before = sumRange(days, entry.signal, shift(entry.applied, -baselineDays), shift(entry.applied, -1));
  let baselineFrom = 'counts';
  if (preferRecorded(entry.baseline, before, Object.keys(days).sort()[0])) {
    before = recordedRange(entry.baseline, before);
    baselineFrom = 'recorded';
  }
  const after = last && last >= entry.applied ? sumRange(days, entry.signal, entry.applied, last) : sumRange({}, entry.signal, entry.applied, entry.applied);
  const daysSince = last ? Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${entry.applied}T00:00:00Z`)) / DAY_MS) + 1 : 0;
  const base = { before, after, daysSince, baselineFrom };
  const out = (v, why, extra = {}) => {
    let next = NEXT[v];
    if (v === 'working' && daysSince >= RETIRE_AFTER_DAYS) next = `Keep it. It has held for ${daysSince} days: retire it from the ledger (node insights-ledger.mjs retire ${entry.id}) so newer fixes get judged on their own.`;
    return { ...base, ...extra, verdict: v, why, next };
  };
  if (!last || last < entry.applied) return out('too early', 'no counted days since it was applied; run insights-mine.mjs');
  // A baseline too small for a verdict stays too small (it is fixed), so say so now rather than "wait".
  if (before.sessions < MIN_SESSIONS) return out('not enough data', `only ${before.sessions} sessions in the ${baselineDays} days before; needs ${MIN_SESSIONS}`);
  if (before.units < MIN_BASE_HITS && !(before.hits === 0 && after.hits === 0)) {
    const where = `${before.hits} time${before.hits === 1 ? '' : 's'} in ${before.units} session${before.units === 1 ? '' : 's'}`;
    return out('not enough data', `the signal fired ${where} in the baseline (needs ${MIN_BASE_HITS} sessions), so any change could be chance`);
  }
  if (daysSince < MIN_DAYS_AFTER || after.sessions < MIN_SESSIONS)
    return out('too early', `${Math.max(daysSince, 0)} days and ${after.sessions} sessions since; needs ${MIN_DAYS_AFTER} days and ${MIN_SESSIONS} sessions`);
  if (before.hits === 0 && after.hits === 0) return out('never fired', 'the signal did not fire before or since; pick a signal that measures this fix');
  // Judged on the sessions the signal fired in, not on every hit: one session with 30 blocks is one bad session.
  const rb = before.units / before.sessions;
  const ra = after.units / after.sessions;
  const ratio = rb > 0 ? ra / rb : Infinity;
  const rates =
    `fired in ${before.units} of ${before.sessions} sessions before (${pct(before.units, before.sessions)}), ${after.units} of ${after.sessions} since (${pct(after.units, after.sessions)}); ` +
    `${before.hits} times, then ${after.hits}${before.method === 'session-days' || after.method === 'session-days' ? ' (older counts: sessions counted once a day)' : ''}`;
  const pLow = chance(before.units, after.units, before.sessions, after.sessions, 'low');
  const pHigh = chance(before.units, after.units, before.sessions, after.sessions, 'high');
  const swingLen = Math.min(daysSince, SWING_MAX_DAYS);
  const sw = swing(days, entry.signal, entry.applied, swingLen, baselineDays);
  const asFar = (dir) => sw.ratios.filter((r) => (dir < 0 ? r <= ratio : r >= ratio)).length;
  const swingKnown = sw.ratios.length >= MIN_SWING_DAYS;
  const stats = {
    ratio: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
    chance: Math.round(Math.min(pLow, pHigh) * 1000) / 1000,
    swing: { days: swingLen, compared: sw.ratios.length, asFar: ratio < 1 ? asFar(-1) : asFar(1) },
  };
  const fell = ratio <= WORKING && pLow < ALPHA;
  const rose = ratio >= WORSE && pHigh < ALPHA;
  const unusual = (dir) => swingKnown && asFar(dir) / sw.ratios.length <= SWING_SHARE;
  const history = (dir) =>
    `${asFar(dir)} of ${sw.ratios.length} earlier stretches of ${swingLen} days ${dir < 0 ? 'fell' : 'rose'} this far against the ${baselineDays} days before them`;
  if (fell && unusual(-1)) return out('working', `${rates}; more than the signal moves on its own (${history(-1)}). ${OTHER_CAUSES}`, stats);
  if (rose && unusual(1)) return out('worse', `${rates}; more than the signal moves on its own (${history(1)}). ${OTHER_CAUSES}`, stats);
  let maybe = '';
  if ((fell || rose) && !swingKnown) {
    const n = { next: `Check again in a few weeks: the change is bigger than chance, but there is too little history yet to tell it from the signal's usual ups and downs.${rose ? ' Read the new samples now in case the fix made things worse.' : ''}` };
    return { ...out('no clear change', `${rates}; too little history to know the signal's usual ups and downs (${sw.ratios.length} earlier stretches of ${swingLen} days to compare with; needs ${MIN_SWING_DAYS})`, stats), ...n };
  }
  if (fell || rose) {
    maybe = `; but ${history(fell ? -1 : 1)}, so the signal moves this much without any fix`;
  } else if (ratio <= WORKING || ratio >= WORSE) maybe = '; the change is still small enough to be chance';
  return out('no clear change', `${rates}${maybe}`, stats);
}

/** Where the signal stands in the baseline days for a fix applied on `day`, from the saved counts (or null). */
export function recordBaseline(counts, signal, day, baselineDays, now = Date.now()) {
  if (!counts?.days) return null;
  const r = sumRange(counts.days, signal, shift(day, -baselineDays), shift(day, -1));
  return { from: r.from, to: r.to, days: r.days, method: r.method, sessions: r.sessions, prompts: r.prompts, hits: r.hits, hitSessions: r.units, recordedAt: new Date(now).toISOString() };
}

/** Is a freshly recorded baseline better than the one an entry has? More days, or the same days counted better. */
export function betterBaseline(fresh, had) {
  if (!fresh || !(fresh.sessions > 0)) return false;
  if (!had || !(Number(had.sessions) > 0)) return true;
  // Older entries did not save how many days they saw: assume all of them, so a thinner run never replaces it.
  const span = had.from && had.to ? Math.round((Date.parse(`${had.to}T00:00:00Z`) - Date.parse(`${had.from}T00:00:00Z`)) / DAY_MS) + 1 : 0;
  const hadDays = Number(had.days) || span;
  if (fresh.days !== hadDays) return fresh.days > hadDays;
  const hadMethod = had.method ?? 'session-days';
  if (fresh.method !== hadMethod) return fresh.method === 'distinct';
  return fresh.sessions > Number(had.sessions) || (fresh.sessions === Number(had.sessions) && had.hitSessions === undefined);
}

/** Add an entry. Returns the new entry. Throws UsageError with a plain message. */
export function addEntry(ledger, { change, signal, applied, baselineDays = 28, note = '' }, { knownSignals, counts = null, now = Date.now() } = {}) {
  const text = String(change ?? '').trim();
  if (!text || text.length > 200) throw new log.UsageError('--change needs a short description of what changed (up to 200 characters).');
  if (!signal) throw new log.UsageError('--signal needs the id of the signal this fix should lower. List them: node insights-mine.mjs signals');
  if (knownSignals && !knownSignals.includes(signal)) throw new log.UsageError(`There is no signal "${signal}". List them: node insights-mine.mjs signals`);
  const day = applied ?? today(now);
  if (!validDay(day)) throw new log.UsageError('--applied needs a day like 2026-12-04.');
  const b = Number(baselineDays);
  if (!Number.isInteger(b) || b < 7 || b > 365) throw new log.UsageError('--baseline-days needs a whole number from 7 to 365.');
  const dup = ledger.entries.find((e) => e.status !== 'retired' && e.change === text && e.signal === signal && e.applied === day);
  if (dup) {
    // Adding it again after a fuller miner run refreshes the recorded baseline (never with a smaller one).
    const fresh = recordBaseline(counts, signal, day, dup.baselineDays ?? b, now);
    const better = betterBaseline(fresh, dup.baseline);
    if (better) dup.baseline = fresh;
    return { entry: dup, added: false, updated: !!better };
  }
  const id = ledger.entries.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0) + 1;
  const baseline = recordBaseline(counts, signal, day, b, now);
  const entry = {
    id,
    change: text,
    signal,
    applied: day,
    baselineDays: b,
    addedAt: new Date(now).toISOString(),
    status: 'active',
    ...(baseline ? { baseline } : {}),
    ...(note ? { note: String(note).slice(0, 300) } : {}),
  };
  ledger.entries.push(entry);
  return { entry, added: true };
}

export async function main(args, { env = process.env, now = Date.now() } = {}) {
  const [cmd, ...rest] = args._;
  const ledger = readLedger(env);
  if (cmd === 'add') {
    if (rest.length) throw new log.UsageError('add takes only options. Put the description in quotes: --change "<what changed>"');
    const { signals } = loadSignals(env);
    const counts = readCounts(env);
    const { entry, added, updated } = addEntry(
      ledger,
      { change: args.change, signal: args.signal, applied: args.applied, baselineDays: args['baseline-days'] ?? 28, note: args.note },
      { knownSignals: signals.map((s) => s.id), counts, now },
    );
    if (!added) {
      if (updated) saveLedger(ledger, env);
      log.info(`Already tracked as fix ${entry.id}.${updated ? ` Its baseline is now ${entry.baseline.hitSessions} of ${entry.baseline.sessions} sessions (${entry.baseline.hits} times).` : ''}`);
      return { ok: true, added, updated, entry };
    }
    saveLedger(ledger, env);
    log.ok(`Tracking fix ${entry.id}: "${entry.change}" should lower ${entry.signal} (since ${entry.applied}, compared with the ${entry.baselineDays} days before).`);
    const b = entry.baseline;
    const warnings = [];
    if (!b) warnings.push('No daily counts yet, so no baseline was recorded. Run node insights-mine.mjs now: the verdict needs the days before the fix.');
    else {
      log.info(`Baseline recorded: of ${b.sessions} sessions, the signal fired in ${b.hitSessions} (${b.hits} time${b.hits === 1 ? '' : 's'} in all), ${b.from} to ${b.to}.`);
      const lastCounted = Object.keys(counts.days).sort().at(-1) ?? '';
      if (lastCounted < shift(entry.applied, -1)) warnings.push(`The daily counts end on ${lastCounted || 'no day'}, before the baseline does. Run node insights-mine.mjs, then add this fix again to record a full baseline.`);
      if (b.sessions < MIN_SESSIONS || b.hitSessions < MIN_BASE_HITS)
        warnings.push(
          `That is too little for a verdict (needs ${MIN_SESSIONS} sessions, with the signal firing in ${MIN_BASE_HITS} of them; it fired in ${b.hitSessions}). Use a longer --baseline-days, or track the fix with a signal that fires more often.`,
        );
    }
    for (const w of warnings) log.warn(w);
    return { ok: true, added, entry, warnings };
  }
  if (cmd === 'list' || cmd === undefined) {
    if (!ledger.entries.length) log.info('No fixes tracked yet. Add one: node insights-ledger.mjs add --change "<what changed>" --signal <id>');
    for (const e of ledger.entries) log.info(`${e.id}. [${e.status}] ${e.change} -> ${e.signal}, since ${e.applied}${e.note ? ` (${e.note})` : ''}`);
    return { ok: true, entries: ledger.entries, file: insightsPaths(env).ledger };
  }
  if (cmd === 'check') {
    const counts = readCounts(env);
    const active = ledger.entries.filter((e) => e.status !== 'retired');
    if (!active.length) {
      log.info('No fixes tracked yet, so there is nothing to judge.');
      return { ok: true, results: [] };
    }
    if (!counts) {
      log.fail('No daily counts yet. Run node insights-mine.mjs first.');
      return { ok: false, error: 'no counts' };
    }
    const age = Math.floor((now - (Date.parse(counts.generatedAt) || 0)) / DAY_MS);
    if (age >= 7) log.warn(`The daily counts are ${age} days old. Run node insights-mine.mjs for a fresh verdict.`);
    const results = active.map((e) => ({ ...e, ...verdict(e, counts) }));
    const bySignal = new Map();
    for (const r of results) bySignal.set(r.signal, (bySignal.get(r.signal) ?? 0) + 1);
    for (const r of results) {
      log.info(`${r.id}. ${r.verdict.toUpperCase()}: ${r.change} (${r.signal}): ${r.why}`);
      log.info(`   Next: ${r.next}`);
      if (bySignal.get(r.signal) > 1) log.info(`   ${bySignal.get(r.signal)} fixes track ${r.signal}: this verdict belongs to the group.`);
    }
    const worse = results.filter((r) => r.verdict === 'worse').map((r) => r.id);
    if (worse.length) log.fail(`Fix${worse.length === 1 ? '' : 'es'} ${worse.join(', ')} made things worse. Undo or rework ${worse.length === 1 ? 'it' : 'them'}.`);
    return { ok: !worse.length, countsAgeDays: age, results, worse };
  }
  if (cmd === 'retire') {
    const id = Number(rest[0]);
    const e = ledger.entries.find((x) => Number(x.id) === id);
    if (!e) throw new log.UsageError('Give the number of the fix to retire (see: node insights-ledger.mjs list).');
    e.status = 'retired';
    e.retiredAt = new Date(now).toISOString();
    if (args.note) e.note = String(args.note).slice(0, 300);
    saveLedger(ledger, env);
    log.ok(`Fix ${id} retired. It stays in the file but is no longer judged.`);
    return { ok: true, entry: e };
  }
  throw new log.UsageError(`Unknown command "${cmd}". Try --help.`);
}

if (isMain(import.meta.url)) {
  await runCli({ argv: process.argv.slice(2), spec: { string: ['change', 'signal', 'applied', 'baseline-days', 'note'] }, help: HELP, main: (a) => main(a) });
}
