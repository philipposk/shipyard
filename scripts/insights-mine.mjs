#!/usr/bin/env node
// The insights miner: reads the Claude Code chats on this computer and counts "signals" (the person corrected
// the agent, the key guard blocked a command, a tool was missing...) per day, per project and per week.
// Reads only. Nothing is sent anywhere. It writes only in ~/.shipyard/insights: counts.json (numbers per day,
// never chat text, merged over runs) so the ledger can later tell whether a fix lowered a signal, and report.md.
import { createReadStream, readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { runCli, isMain } from './provision/common.mjs';
import { promptText, redact } from './build-story.mjs';
import * as log from './lib/log.mjs';
import { matchMessage, toolResultNeedles, watches, parsePrivateSignals, isRelease, isLiveCheck, BUILTIN_SIGNALS } from './lib/insights-signals.mjs';
import { defaultSources, insightsPaths, loadSignals, readJson, saveCounts, sessionTag, writeJson, writePrivateText, DAY_MS } from './lib/insights-store.mjs';

const HELP = `
Count what keeps going wrong in your Claude Code chats, so fixes can be aimed and then measured.
Chats from other agents (Codex, Cursor and others) are not read yet.

Usage:
  node insights-mine.mjs [--days <n> | --since <YYYY-MM-DD>] [--samples <n> | --no-samples] [--dry-run] [--json]
  node insights-mine.mjs signals                      list the signals it counts (built-in and yours)
  node insights-mine.mjs signals --import <file.json> add or replace your private signals from a file

  --days      only the last <n> days (default: all Claude Code chats on this computer)
  --since     only chats from this day on
  --samples   short examples per signal (default 0, numbers only): the person's own words, the agent's words,
              or the command that failed (file paths included). Keys, passwords, long tokens, emails
              and phone numbers are blanked; names and paths are not.
  --no-samples  numbers only: no samples and no project names in the report
  --chats     the Claude Code chats folder (default: ~/.claude/projects, or SHIPYARD_CHATS_DIR)
  --usage     the folder with session reviews (default: ~/.claude/usage-data, or SHIPYARD_USAGE_DIR)
  --dry-run   count and print, but do not save the daily counts
  --json      print the result as JSON

Reads chat files on this computer only and never uses the network. Saves daily counts (numbers, no chat
text) to ~/.shipyard/insights/counts.json, merged with earlier runs so days whose chats were cleaned up stay
(insights-ledger.mjs judges fixes from them), and the report to ~/.shipyard/insights/report.md (private;
it holds the same samples as the printed report).
Exit code: 0 done, 1 no chats found, 2 wrong options.
`;

const WEEKS = 8;
// A week with fewer typed prompts than this shows no rate: 3 blocks over 1 prompt is not "300 per 100".
const MIN_WEEK_PROMPTS = 10;
const SAMPLE_CHARS = 140;

const dayOf = (ts) => (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : null);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
/**
 * Blank what a sample must never show: keys (the shared key patterns), plus what people paste into chats
 * that no key pattern knows: a password after the word, long random-looking tokens, emails, phone numbers.
 */
export function scrub(text) {
  return redact(String(text))
    // DB_PASS=abc, "apiKey": "abc", --token abc: anything after a name that says it is a secret.
    .replace(/([\w-]*(?:pass(?:word|wd|code)?|pwd|secret|token|credential|(?:api|access|private|service|auth|signing|encryption|role)[_-]?key|_key)[\w-]*["']?\s*[:=]\s*)(?!\[)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[removed]')
    .replace(/(?<!\[)\b(pass(?:word|wd|code)?|pwd|token|secret|api key|key)(\s+(?:is\s+)?|\s*[:=]\s*)(?!\[|is\b)\S+/gi, '$1$2[removed]')
    // curl -u name:password, https://name:password@host, Authorization: Bearer abc
    .replace(/(\s(?:-u|--user|--proxy-user)[=\s]*)(?:"[^"]*"|'[^']*'|\S+)/g, '$1[removed]')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/@]+@/gi, '$1[removed]@')
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 [removed]')
    // A Google app password: four groups of four lower-case letters.
    .replace(/\b[a-z]{4}(?: [a-z]{4}){3}\b/g, '[removed]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email removed]')
    .replace(/(?<![\w/.-])(?=[\w.=-]*\d)(?=[\w.=-]*[A-Za-z])[\w.=-]{20,}/g, '[removed]')
    // Long tokens that hold a slash or a plus (an AWS secret key), but not a file path: a path has short words.
    .replace(/(?<![\w/+.-])[A-Za-z0-9/+]{32,}={0,2}(?![\w/+.-])/g, (m) => (/\d/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) ? '[removed]' : m))
    .replace(/\+?\d[\d ()-]{7,}\d/g, (m) => (/^\d{4}-\d{2}-\d{2}$/.test(m) || m.replace(/\D/g, '').length < 9 ? m : '[number removed]'));
}

const oneLine = (t, n = SAMPLE_CHARS) => {
  const s = scrub(String(t)).replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** The project a chat belongs to, from its folder: worktrees count as their repository. */
export function projectOf(cwd) {
  if (typeof cwd !== 'string' || !cwd) return 'unknown';
  const p = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const wt = p.indexOf('/.claude/worktrees/');
  const base = wt === -1 ? p : p.slice(0, wt);
  return base.split('/').pop() || 'unknown';
}

/** Every .jsonl chat file under a folder (subagent chats included), newest-changed last. */
export function listChatFiles(dir, { since = null } = {}) {
  const out = [];
  const sinceMs = since ? Date.parse(`${since}T00:00:00Z`) : 0;
  (function walk(d, depth) {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < 6) walk(f, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        if (sinceMs) {
          try {
            if (statSync(f).mtimeMs < sinceMs) continue; // nothing in it is new enough
          } catch {
            continue;
          }
        }
        out.push(f);
      }
    }
  })(dir, 0);
  return out.sort();
}

// Turns that look typed but are not the person's own words: wake-ups and notices other tools post,
// interrupted-turn markers. Pasted blocks are cut out, so a pasted log cannot look like a complaint.
const NOT_TYPED = /^(?:\[Request interrupted|<[a-z][\w-]*[\s>])/i;
const PASTED = /<pasted_content\b[\s\S]*?(?:<\/pasted_content>|$)/g;

/** The words the person typed in this entry, or null. */
export function personText(entry) {
  const text = promptText(entry);
  if (!text || NOT_TYPED.test(text)) return null;
  const own = text.replace(PASTED, ' ').trim();
  return own || null;
}

const textBlocks = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n') : '';

const resultText = (c) =>
  typeof c?.content === 'string' ? c.content : Array.isArray(c?.content) ? c.content.map((x) => (typeof x?.text === 'string' ? x.text : '')).join('\n') : '';

/** A fresh tally. */
export function newTally(signals) {
  return {
    files: 0,
    days: new Map(), // day -> { prompts, sessions: Set, signals: Map(id -> n), hitSessions: Map(id -> Set) }
    signals: new Map(signals.map((s) => [s.id, { hits: 0, sessions: new Set(), projects: new Map(), tools: new Map(), samples: [] }])),
    seen: new Set(),
    sessionStart: new Map(), // session -> the first day the person typed in it
    releases: new Map(), // tool_use id -> a merge or deploy, judged once every chat is read
    liveChecks: new Map(), // session -> timestamps of live checks
  };
}

function dayBucket(tally, day) {
  let b = tally.days.get(day);
  if (!b) tally.days.set(day, (b = { prompts: 0, sessions: new Set(), signals: new Map(), hitSessions: new Map() }));
  return b;
}

function record(tally, id, { key, day, session, project, sample, tool, ts }, sampleLimit) {
  const k = `${id}:${key}`;
  if (tally.seen.has(k)) return; // the same message copied into a resumed chat
  tally.seen.add(k);
  const s = tally.signals.get(id);
  s.hits++;
  if (session) s.sessions.add(session);
  s.projects.set(project, (s.projects.get(project) ?? 0) + 1);
  if (tool) s.tools.set(tool, (s.tools.get(tool) ?? 0) + 1);
  if (sample && sampleLimit > 0) {
    s.samples.push({ ts: ts ?? '', text: sample });
    if (s.samples.length > 40) s.samples.sort((a, b) => b.ts.localeCompare(a.ts)).splice(20);
  }
  const b = dayBucket(tally, day);
  b.signals.set(id, (b.signals.get(id) ?? 0) + 1);
  // Sessions the signal fired in that day: hits come in bursts, so the ledger judges fixes on these.
  if (!b.hitSessions.has(id)) b.hitSessions.set(id, new Set());
  b.hitSessions.get(id).add(session || key);
}

/**
 * Count one chat file into the tally. `from`/`to` are inclusive days (or null).
 * Only the parts a signal needs are parsed: a tool result is opened only when it holds a needle.
 */
export async function mineFile(file, tally, signals, { from = null, to = null, sampleLimit = 2 } = {}) {
  const needles = toolResultNeedles(signals);
  const wantsTool = signals.some((s) => watches(s, 'tool_result'));
  const wantsRelease = signals.some((s) => s.kind === 'release');
  const releaseIds = new Set(); // releases started in this file, whose result (failed or not) is still to come
  const toolUses = new Map(); // tool_use id -> { name, input summary }
  const lastAssistant = new Map(); // session -> the agent's last words
  const inRange = (day) => day && (!from || day >= from) && (!to || day <= to);
  tally.files++;
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    const userLike = line.includes('"type":"user"');
    const assistantLike = line.includes('"type":"assistant"');
    if (!userLike && !assistantLike) continue;
    // A tool result line is the bulk of the bytes: open it only when a signal could match it.
    if (
      !assistantLike &&
      line.includes('"tool_result"') &&
      (!wantsTool || (needles && !needles.some((n) => line.includes(n)))) &&
      ![...releaseIds].some((id) => line.includes(id))
    )
      continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // a half-written last line
    }
    const session = j.sessionId ?? path.basename(file, '.jsonl');
    const day = dayOf(j.timestamp);
    const project = projectOf(j.cwd);
    const content = j.message?.content;

    if (j.type === 'assistant') {
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'tool_use' && b.id) {
            const cmd = typeof b.input?.command === 'string' ? b.input.command : typeof b.input?.file_path === 'string' ? b.input.file_path : '';
            toolUses.set(b.id, { name: String(b.name ?? 'tool'), cmd });
            if (!wantsRelease || typeof j.timestamp !== 'string') continue;
            if (isLiveCheck(b.name, b.input)) {
              if (!tally.liveChecks.has(session)) tally.liveChecks.set(session, []);
              tally.liveChecks.get(session).push(j.timestamp);
            } else if (inRange(day) && isRelease(b.name, b.input) && !tally.releases.has(b.id)) {
              const what = cmd ? `${b.name}: ${oneLine(cmd, 100)}` : String(b.name);
              tally.releases.set(b.id, { key: b.id, day, session, project, tool: String(b.name ?? 'tool'), sample: what, ts: j.timestamp, failed: false });
              releaseIds.add(b.id);
            }
          }
        }
      }
      const text = textBlocks(content);
      if (!text.trim()) continue;
      const previous = lastAssistant.get(session) ?? '';
      lastAssistant.set(session, text);
      if (!inRange(day)) continue;
      for (const id of matchMessage(text, 'assistant', signals, { previousAssistant: previous })) {
        record(tally, id, { key: j.uuid ?? `${file}:${text.slice(0, 80)}`, day, session, project, sample: oneLine(text), ts: j.timestamp }, sampleLimit);
      }
      continue;
    }

    if (j.type !== 'user') continue;
    if (Array.isArray(content) && content.some((c) => c?.type === 'tool_result')) {
      for (const c of content) {
        // A merge or deploy that failed or was refused did not release anything.
        if (c?.type === 'tool_result' && c.is_error === true && tally.releases.has(c.tool_use_id)) tally.releases.get(c.tool_use_id).failed = true;
        // Only failed results: a successful search whose output quotes a block message is not a block.
        if (c?.type !== 'tool_result' || c.is_error !== true || !inRange(day)) continue;
        const text = resultText(c);
        const use = toolUses.get(c.tool_use_id);
        for (const id of matchMessage(text, 'tool_result', signals)) {
          record(
            tally,
            id,
            { key: c.tool_use_id ?? j.uuid, day, session, project, tool: use?.name ?? 'unknown', sample: use?.cmd ? `${use.name}: ${oneLine(use.cmd, 100)}` : '', ts: j.timestamp },
            sampleLimit,
          );
        }
      }
      continue;
    }
    const text = personText(j);
    if (!text) continue;
    if (!inRange(day)) continue;
    const key = j.uuid ?? `${session}:${j.timestamp}`;
    if (!tally.seen.has(`prompt:${key}`)) {
      tally.seen.add(`prompt:${key}`);
      const b = dayBucket(tally, day);
      b.prompts++;
      b.sessions.add(session);
      const first = tally.sessionStart.get(session);
      if (!first || day < first) tally.sessionStart.set(session, day);
    }
    for (const id of matchMessage(text, 'user', signals, { previousAssistant: lastAssistant.get(session) ?? '' })) {
      record(tally, id, { key, day, session, project, sample: oneLine(text), ts: j.timestamp }, sampleLimit);
    }
  }
  return tally;
}

/**
 * Judge the releases once every chat is read (a resumed chat can hold the check for a merge made earlier):
 * a merge or deploy that went through, with no live check after it in the same session, counts once.
 */
export function finishTally(tally, sampleLimit = 2) {
  if (tally.finished) return tally;
  tally.finished = true;
  if (!tally.signals.has('unverified_release')) return tally;
  for (const r of tally.releases.values()) {
    if (r.failed) continue;
    const checked = (tally.liveChecks.get(r.session) ?? []).some((ts) => ts > r.ts);
    if (!checked) record(tally, 'unverified_release', r, sampleLimit);
  }
  return tally;
}

/** Summaries the agent wrote about each session (Claude Code's own /insights "facets"), when present. */
export function mineFacets(usageDir, { from = null, to = null } = {}) {
  const facetsDir = path.join(usageDir, 'facets');
  if (!existsSync(facetsDir)) return null;
  const starts = new Map();
  try {
    for (const f of readdirSync(path.join(usageDir, 'session-meta'))) {
      const m = readJson(path.join(usageDir, 'session-meta', f));
      if (m?.session_id) starts.set(m.session_id, dayOf(m.start_time));
    }
  } catch {
    // no session-meta: count every facet
  }
  const out = { sessions: 0, outcomes: {}, friction: {}, satisfaction: {} };
  const labels = new Map(); // session -> friction and satisfaction labels
  const add = (obj, k, n = 1) => {
    obj[k] = (obj[k] ?? 0) + (Number(n) || 0);
  };
  for (const f of readdirSync(facetsDir).filter((x) => x.endsWith('.json'))) {
    const x = readJson(path.join(facetsDir, f));
    if (!x) continue;
    const day = starts.get(x.session_id);
    if (day && ((from && day < from) || (to && day > to))) continue;
    out.sessions++;
    if (x.outcome) add(out.outcomes, x.outcome);
    for (const [k, v] of Object.entries(x.friction_counts ?? {})) add(out.friction, k, v);
    for (const [k, v] of Object.entries(x.user_satisfaction_counts ?? {})) add(out.satisfaction, k, v);
    if (x.session_id) labels.set(x.session_id, [...Object.keys(x.friction_counts ?? {}), ...Object.keys(x.user_satisfaction_counts ?? {})]);
  }
  const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
  return { sessions: out.sessions, outcomes: sortObj(out.outcomes), friction: sortObj(out.friction), satisfaction: sortObj(out.satisfaction), labels };
}

// Which session-review labels describe the same trouble as a signal (the labels are free text, so loose).
export const FACET_MATCH = {
  correction: /misunderst|wrong_approach|misrout|communication/i,
  still_broken: /buggy|broken|regression/i,
  missing_tool: /unavailable|access_missing|missing_tool/i,
  permission_stall: /permission|safety|authori[sz]ation|blocked_action|tool_blocked/i,
  rejected_action: /rejected/i,
  frustration: /^(?:dissatisfied|frustrated)$/i,
};

/**
 * How often a signal fired in the sessions the reviews flagged for the same trouble:
 * a low share means the signal's words miss how the person talks. [{ id, flagged, caught }]
 */
export function crossCheck(tally, facets) {
  if (!facets?.labels?.size) return [];
  const out = [];
  for (const [id, re] of Object.entries(FACET_MATCH)) {
    const s = tally.signals.get(id);
    if (!s) continue;
    // Only sessions the person typed in: many reviewed sessions are driven by other agents or tools.
    const flagged = [...facets.labels].filter(([sid, ls]) => tally.sessionStart.has(sid) && ls.some((l) => re.test(l))).map(([sid]) => sid);
    if (!flagged.length) continue;
    out.push({ id, flagged: flagged.length, caught: flagged.filter((sid) => s.sessions.has(sid)).length });
  }
  return out;
}

/** Monday of the week a day is in. */
const weekOf = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  return isoDay(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS);
};

/** Turn a tally into plain data: daily counts (for counts.json) and a per-signal summary (for the report). */
export function summarize(tally, signals, { sampleLimit = 2, generatedAt = new Date().toISOString() } = {}) {
  finishTally(tally, sampleLimit);
  const started = new Map();
  for (const d of tally.sessionStart.values()) started.set(d, (started.get(d) ?? 0) + 1);
  for (const d of started.keys()) dayBucket(tally, d);
  const dayKeys = [...tally.days.keys()].sort();
  const days = {};
  let prompts = 0;
  const allSessions = new Set();
  for (const d of dayKeys) {
    const b = tally.days.get(d);
    prompts += b.prompts;
    for (const s of b.sessions) allSessions.add(s);
    days[d] = {
      prompts: b.prompts,
      sessions: b.sessions.size,
      started: started.get(d) ?? 0,
      signals: Object.fromEntries([...b.signals].sort()),
      hitSessions: Object.fromEntries([...b.hitSessions].map(([id, set]) => [id, set.size]).sort()),
      // Tags, not ids: the ledger counts distinct sessions over many days with these.
      sessionIds: [...new Set([...b.sessions].map(sessionTag))].sort(),
      hitIds: Object.fromEntries([...b.hitSessions].map(([id, set]) => [id, [...new Set([...set].map(sessionTag))].sort()]).sort()),
    };
  }
  // The last WEEKS weeks that have any prompts, oldest first.
  const weekPrompts = new Map();
  for (const d of dayKeys) weekPrompts.set(weekOf(d), (weekPrompts.get(weekOf(d)) ?? 0) + days[d].prompts);
  const weeks = [...weekPrompts.keys()].sort().filter((w) => weekPrompts.get(w) > 0).slice(-WEEKS);
  const per100 = (hits, n) => (n > 0 ? Math.round((hits / n) * 1000) / 10 : null);
  const list = signals.map((s) => {
    const t = tally.signals.get(s.id);
    const byWeek = new Map();
    for (const d of dayKeys) {
      const n = days[d].signals[s.id];
      if (n) byWeek.set(weekOf(d), (byWeek.get(weekOf(d)) ?? 0) + n);
    }
    const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
    return {
      id: s.id,
      label: s.label,
      private: !!s.private,
      hits: t.hits,
      sessions: t.sessions.size,
      per100Prompts: per100(t.hits, prompts),
      per100Sessions: per100(t.hits, allSessions.size),
      weeks: weeks.map((w) => ({ week: w, hits: byWeek.get(w) ?? 0, prompts: weekPrompts.get(w), per100Prompts: weekPrompts.get(w) >= MIN_WEEK_PROMPTS ? per100(byWeek.get(w) ?? 0, weekPrompts.get(w)) : null })),
      projects: top(t.projects, 3),
      tools: top(t.tools, 3),
      samples: t.samples.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, sampleLimit).map((x) => x.text).filter(Boolean),
    };
  });
  list.sort((a, b) => b.hits - a.hits);
  return {
    generatedAt,
    files: tally.files,
    from: dayKeys[0] ?? null,
    to: dayKeys.at(-1) ?? null,
    prompts,
    sessions: allSessions.size,
    days,
    signals: list,
  };
}

const n = (x) => Number(x).toLocaleString('en-US');

/** The report a person (and the skill) reads. */
export function reportText(summary, { facets = null, cross = [], problems = [], saved = null, kept = 0, noSamples = false } = {}) {
  const out = [];
  out.push(`Shipyard insights: ${n(summary.files)} Claude Code chat files, ${n(summary.prompts)} prompts in ${n(summary.sessions)} sessions, ${summary.from ?? '-'} to ${summary.to ?? '-'}.`);
  out.push('');
  const firing = summary.signals.filter((s) => s.hits > 0);
  if (!firing.length) out.push('No signal fired in this period.');
  else out.push(`What keeps going wrong (trend: per 100 prompts each week, oldest to newest, last ${summary.signals[0]?.weeks.length ?? 0} weeks; - is a week with under ${MIN_WEEK_PROMPTS} prompts):`);
  for (const s of firing) {
    const trend = s.weeks.map((w) => (w.per100Prompts === null ? '-' : w.per100Prompts.toFixed(1))).join(' ');
    out.push(`- ${s.id}${s.private ? ' (private)' : ''}: ${n(s.hits)} times in ${n(s.sessions)} sessions; ${s.per100Sessions ?? '-'} per 100 sessions, ${s.per100Prompts ?? '-'} per 100 prompts. Trend: ${trend}`);
    out.push(`    ${s.label}`);
    if (s.projects.length && !noSamples) out.push(`    Mostly in: ${s.projects.map((p) => `${p.name} (${n(p.count)})`).join(', ')}`);
    if (s.tools.length) out.push(`    Tools: ${s.tools.map((p) => `${p.name} (${n(p.count)})`).join(', ')}`);
    for (const x of s.samples) out.push(`    e.g. ${x}`);
  }
  const quiet = summary.signals.filter((s) => s.hits === 0).map((s) => s.id);
  if (quiet.length) out.push(`Did not fire: ${quiet.join(', ')}.`);
  if (facets?.sessions) {
    const top = (o) => Object.entries(o).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
    out.push('');
    out.push(`Session reviews (${facets.sessions} sessions the agent summarised itself):`);
    out.push(`  Friction: ${top(facets.friction)}`);
    out.push(`  Outcomes: ${top(facets.outcomes)}`);
    if (cross.length) {
      out.push('  Did the signals catch them? (of the sessions you typed in that the reviews flagged for it, how many the signal caught)');
      out.push(`  ${cross.map((c) => `${c.id} ${c.caught}/${c.flagged}`).join(', ')}. A low share means the signal misses how you talk: add a private signal.`);
    }
  }
  for (const p of problems) out.push(`! ${p}`);
  out.push('');
  if (saved && kept) out.push(`Kept ${n(kept)} earlier day${kept === 1 ? '' : 's'} whose chats are no longer on this computer, so older fixes can still be judged.`);
  out.push(saved ? `Daily counts saved to ${saved} (numbers only). Check tracked fixes: node insights-ledger.mjs check` : 'Dry run: nothing saved.');
  return out.join('\n');
}

function parseDayOption(args, now) {
  if (args.since && args.days) throw new log.UsageError('Use --since or --days, not both.');
  if (args.since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.since) || Number.isNaN(Date.parse(args.since))) throw new log.UsageError('--since needs a day like 2026-11-01.');
    return args.since;
  }
  if (args.days) {
    const d = Number(args.days);
    if (!Number.isInteger(d) || d < 1 || d > 3650) throw new log.UsageError('--days needs a whole number from 1 to 3650.');
    return isoDay(now - (d - 1) * DAY_MS);
  }
  return null;
}

async function signalsCommand(args) {
  const p = insightsPaths();
  if (args.import) {
    const file = path.resolve(args.import);
    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new log.UsageError(`Could not read ${file} as JSON (${e.message}).`);
    }
    const { signals, problems } = parsePrivateSignals(json);
    if (problems.length) {
      for (const x of problems) log.fail(x);
      return { ok: false, problems };
    }
    const current = Array.isArray(readJson(p.signals)?.signals) ? readJson(p.signals).signals : [];
    const incoming = new Set(json.signals.map((s) => s.id));
    const merged = [...current.filter((s) => !incoming.has(s?.id)), ...json.signals];
    const check = parsePrivateSignals({ signals: merged });
    if (check.problems.length) {
      for (const x of check.problems) log.fail(x);
      return { ok: false, problems: check.problems };
    }
    writeJson(p.signals, { version: 1, signals: merged });
    log.ok(`Saved ${signals.length} private signal${signals.length === 1 ? '' : 's'} (${signals.map((s) => s.id).join(', ')}). You now have ${merged.length}.`);
    return { ok: true, imported: signals.map((s) => s.id), total: merged.length };
  }
  const { signals, problems } = loadSignals();
  for (const s of signals) log.info(`${s.id}${s.private ? ' (private)' : ''} [${[].concat(s.role).join(', ')}]: ${s.label}`);
  for (const x of problems) log.warn(x);
  return { ok: true, signals: signals.map((s) => ({ id: s.id, label: s.label, role: s.role, private: !!s.private })), builtin: BUILTIN_SIGNALS.length, problems };
}

export async function main(args) {
  if (args._[0] === 'signals') return signalsCommand(args);
  if (args._.length) throw new log.UsageError(`Unknown command "${args._[0]}". Try --help.`);
  if (args.import) throw new log.UsageError('--import goes with the signals command: node insights-mine.mjs signals --import <file>');
  const now = Date.now();
  const from = parseDayOption(args, now);
  const noSamples = !!args['no-samples'];
  if (noSamples && args.samples !== undefined) throw new log.UsageError('Use --samples or --no-samples, not both.');
  const sampleLimit = noSamples ? 0 : args.samples === undefined ? 0 : Number(args.samples);
  if (!Number.isInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 10) throw new log.UsageError('--samples needs a whole number from 0 to 10.');
  const src = defaultSources();
  const chatsDir = args.chats ? path.resolve(args.chats) : src.chats;
  const usageDir = args.usage ? path.resolve(args.usage) : src.usage;

  const { signals, problems } = loadSignals();
  const files = listChatFiles(chatsDir, { since: from });
  if (!files.length) {
    log.fail(
      `No chat files found in ${chatsDir}${from ? ` since ${from}` : ''}. This reads Claude Code chats only; chats from Codex, Cursor and other agents are not read yet. Use --chats <folder> if your Claude Code chats are elsewhere.`,
    );
    return { ok: false, chats: chatsDir };
  }
  const tally = newTally(signals);
  for (const f of files) await mineFile(f, tally, signals, { from, sampleLimit });
  const summary = summarize(tally, signals, { sampleLimit, generatedAt: new Date(now).toISOString() });
  const facets = existsSync(usageDir) ? mineFacets(usageDir, { from }) : null;
  const cross = crossCheck(tally, facets);
  if (noSamples) for (const s of summary.signals) s.projects = [];
  let saved = null;
  let kept = 0;
  let report = null;
  if (!args['dry-run']) {
    kept = saveCounts(summary, process.env, { since: from }).kept;
    saved = insightsPaths().counts;
    report = insightsPaths().report;
  }
  const text = reportText(summary, { facets, cross, problems, saved, kept, noSamples });
  if (report) writePrivateText(report, `${text}\n`);
  if (!args.json) process.stdout.write(`${text}\n${report ? `Report saved to ${report} (private).\n` : ''}`);
  const { days, ...rest } = summary;
  const { labels, ...facetTotals } = facets ?? {};
  return { ok: true, ...rest, days: Object.keys(days).length, facets: facets ? facetTotals : null, crossCheck: cross, problems, saved, kept, report };
}

if (isMain(import.meta.url)) {
  await runCli({ argv: process.argv.slice(2), spec: { string: ['days', 'since', 'samples', 'chats', 'usage', 'import'], boolean: ['dry-run', 'no-samples'] }, help: HELP, main });
}
