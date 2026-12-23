// Where the insights loop keeps its files, all inside ~/.shipyard/insights (private to the person):
//   counts.json      daily counts per signal, merged over every miner run (numbers only, never chat text)
//   report.md        the last miner report (it can hold short samples of chat text; private like the rest)
//   ledger.json      the fixes being tracked: what changed, which signal it should lower, and since when
//   my-signals.json  the person's private signals (optional)
//   nudge.json       when the session-start nudge last spoke
// Built-ins only. Every read survives a missing or broken file; every write is atomic and private.
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BUILTIN_SIGNALS, parsePrivateSignals } from './insights-signals.mjs';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const NUDGE_AFTER_DAYS = 14;
export const NUDGE_EVERY_DAYS = 7;

/** The insights folder and its files. `env` is for tests (SHIPYARD_HOME). */
export function insightsPaths(env = process.env) {
  const home = env.SHIPYARD_HOME ? path.resolve(env.SHIPYARD_HOME) : path.join(os.homedir(), '.shipyard');
  const dir = path.join(home, 'insights');
  return {
    home,
    dir,
    counts: path.join(dir, 'counts.json'),
    ledger: path.join(dir, 'ledger.json'),
    signals: path.join(dir, 'my-signals.json'),
    nudge: path.join(dir, 'nudge.json'),
    report: path.join(dir, 'report.md'),
  };
}

/** Where the agent chats are by default (Claude Code keeps one folder per project). */
export function defaultSources(env = process.env) {
  const home = env.SHIPYARD_AGENTS_HOME ? path.resolve(env.SHIPYARD_AGENTS_HOME) : os.homedir();
  return {
    chats: env.SHIPYARD_CHATS_DIR ? path.resolve(env.SHIPYARD_CHATS_DIR) : path.join(home, '.claude', 'projects'),
    usage: env.SHIPYARD_USAGE_DIR ? path.resolve(env.SHIPYARD_USAGE_DIR) : path.join(home, '.claude', 'usage-data'),
  };
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write JSON atomically, readable by the owner only. Creates the insights folder (0700) when needed. */
export function writeJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // not ours to chmod; not fatal
    }
  }
}

/** Write text atomically, readable by the owner only (the report: it can hold samples of chat text). */
export function writePrivateText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // not fatal
    }
  }
}

/** Built-in signals plus the person's private ones. Returns { signals, problems }. */
export function loadSignals(env = process.env) {
  const p = insightsPaths(env);
  if (!existsSync(p.signals)) return { signals: [...BUILTIN_SIGNALS], problems: [] };
  const json = readJson(p.signals);
  if (!json) return { signals: [...BUILTIN_SIGNALS], problems: [`${p.signals} is not valid JSON, so your private signals were skipped`] };
  const { signals, problems } = parsePrivateSignals(json);
  return { signals: [...BUILTIN_SIGNALS, ...signals], problems };
}

// ---------- counts ----------

/**
 * { version, generatedAt, days: { 'YYYY-MM-DD': { prompts, sessions, started, signals, hitSessions, sessionIds, hitIds } } } or null.
 * `signals` is how often each signal fired that day; `hitSessions` how many sessions it fired in.
 * `sessionIds` tags the sessions the person typed in that day and `hitIds` the sessions each signal fired in
 * (short one-way tags, never the ids or any chat text), so a verdict can count distinct sessions over many days.
 * Older files lack the last three.
 */
export function readCounts(env = process.env) {
  const c = readJson(insightsPaths(env).counts);
  return c && typeof c.days === 'object' && c.days ? c : null;
}

/** A short one-way tag for a session id: enough to count distinct sessions, useless for finding the chat. */
export const sessionTag = (id) => createHash('sha256').update(String(id)).digest('hex').slice(0, 12);

const num = (x) => Number(x) || 0;
const max = (a, b) => Math.max(num(a), num(b));
const keysOf = (a, b) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
const maxMap = (a, b) => Object.fromEntries(keysOf(a, b).map((k) => [k, max(a?.[k], b?.[k])]));
const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])].sort();
const unionMap = (a, b) => Object.fromEntries(keysOf(a, b).map((k) => [k, union(a?.[k], b?.[k])]));

/** Two saved days merged field by field: each number the larger of the two, each list of tags the union (no count ever falls). */
export function mergeDay(prev, v) {
  const day = { prompts: max(prev?.prompts, v?.prompts), sessions: max(prev?.sessions, v?.sessions), started: max(prev?.started, v?.started), signals: maxMap(prev?.signals, v?.signals) };
  if (prev?.hitSessions || v?.hitSessions) day.hitSessions = maxMap(prev?.hitSessions, v?.hitSessions);
  if (prev?.sessionIds || v?.sessionIds) day.sessionIds = union(prev?.sessionIds, v?.sessionIds);
  if (prev?.hitIds || v?.hitIds) day.hitIds = unionMap(prev?.hitIds, v?.hitIds);
  // A list of tags is the truest count: a number never says fewer sessions than its list holds.
  if (day.sessionIds) day.sessions = Math.max(day.sessions, day.sessionIds.length);
  for (const [k, ids] of Object.entries(day.hitIds ?? {})) day.hitSessions[k] = Math.max(num(day.hitSessions?.[k]), ids.length);
  return day;
}

/**
 * Save a run's daily counts, merged into the saved history. The history only grows:
 * - a day the run did not see (its chat files were cleaned up, or it is outside a `--days` run) is kept;
 * - a day the run saw is merged with the saved one field by field, each number the larger of the two and each
 *   list of session tags the union, so a run that sees fewer chats (or counts a signal more strictly) never lowers a count.
 * Returns the saved data plus `kept`: the days (from `since` on) kept from earlier runs that this run could no longer
 * see, in full (the day is gone from this run) or in part (it saw fewer prompts that day).
 */
export function saveCounts(run, env = process.env, { since = null } = {}) {
  const old = readCounts(env);
  const days = { ...(old?.days ?? {}) };
  let kept = 0;
  for (const [d, v] of Object.entries(run.days)) {
    const prev = days[d];
    if (!prev || typeof prev !== 'object') {
      days[d] = v;
      continue;
    }
    if (num(prev.prompts) > num(v.prompts)) kept++;
    days[d] = mergeDay(prev, v);
  }
  for (const d of Object.keys(old?.days ?? {})) if (!(d in run.days) && (!since || d >= since)) kept++;
  const sorted = Object.fromEntries(Object.entries(days).sort(([x], [y]) => x.localeCompare(y)));
  const data = { version: 1, generatedAt: run.generatedAt, days: sorted };
  writeJson(insightsPaths(env).counts, data);
  return { ...data, kept };
}

/** Sessions the person typed in on a saved day. */
export const daySessions = (v) => Number(v?.sessions) || 0;

// ---------- ledger ----------

export function readLedger(env = process.env) {
  const l = readJson(insightsPaths(env).ledger);
  return { version: 1, entries: Array.isArray(l?.entries) ? l.entries : [] };
}

export function saveLedger(ledger, env = process.env) {
  writeJson(insightsPaths(env).ledger, { version: 1, entries: ledger.entries });
}

// ---------- the session-start nudge ----------

/**
 * One line asking the person to run the insights skill again, or ''.
 * Speaks only to someone who has used it (an insights folder with counts or a ledger), only when the last
 * run is NUDGE_AFTER_DAYS old, and at most once every NUDGE_EVERY_DAYS. Never throws, never uses the network.
 * Off with SHIPYARD_NO_INSIGHTS_NUDGE=1.
 */
export function insightsNudge({ env = process.env, now = Date.now() } = {}) {
  try {
    if (env.SHIPYARD_NO_INSIGHTS_NUDGE === '1') return '';
    const p = insightsPaths(env);
    const counts = readJson(p.counts);
    const ledger = readJson(p.ledger);
    if (!counts && !ledger) return '';
    const last = Date.parse(counts?.generatedAt ?? '') || 0;
    const age = Math.floor((now - last) / DAY_MS);
    if (last && age < NUDGE_AFTER_DAYS) return '';
    const nudgedAt = readJson(p.nudge)?.nudgedAt;
    if (typeof nudgedAt === 'number' && now - nudgedAt >= 0 && now - nudgedAt < NUDGE_EVERY_DAYS * DAY_MS) return '';
    try {
      writeJson(p.nudge, { nudgedAt: now });
    } catch {
      return ''; // a read-only home: stay quiet rather than repeat every session
    }
    const active = (ledger?.entries ?? []).filter((e) => e?.status !== 'retired').length;
    const when = last ? `${age} days ago` : 'not yet';
    const tracked = active ? ` ${active} fix${active === 1 ? ' is' : 'es are'} waiting for a verdict.` : '';
    return `Shipyard insights last looked at your chats ${when}.${tracked} Type /shipyard:insights to see what keeps going wrong and whether your fixes work.`;
  } catch {
    return '';
  }
}
