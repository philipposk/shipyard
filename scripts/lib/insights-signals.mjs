// What the insights miner counts in agent chats ("signals"), and how one message is matched.
// A signal is a small, named pattern that means something went wrong for the person:
// they corrected the agent, the key guard blocked a command, a tool was missing, and so on.
// Built-in signals are general: plain English any person might type, no one person's slang. A person can add private ones in ~/.shipyard/insights/my-signals.json
// (loaded by insights-store.mjs, checked here). Built-ins only: no network, no files.

export const ROLES = ['user', 'assistant', 'tool_result'];

// Only this much of a message is matched, so one pasted log cannot make a run slow.
export const MAX_TEXT = 4000;
// A person's correction is short. Longer "user" turns are pasted logs, briefs or prompts written by scripts.
export const USER_MAX = 1500;

/** Mostly capital letters: at least 3 words of 2+ letters, 70% of them all caps (names like API_KEY do not count). */
export function shouting(text) {
  const words = String(text)
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, ''))
    .filter((w) => /^[A-Za-z]{2,}$/.test(w));
  if (words.length < 3) return false;
  const caps = words.filter((w) => w === w.toUpperCase()).length;
  return caps >= 3 && caps / words.length >= 0.7;
}

// A release: merging a pull request, pushing to the main branch, or deploying to production.
const RELEASE_CMD = [
  /\bgh pr merge\b/,
  // The branch itself, or the right side of from:to; not a name that only holds the word (feature/main-menu).
  /\bgit push\b[^|;&\n]*(?<=[\s:+]|refs\/heads\/)(?:main|master|production|prod)(?=$|[\s|;&)])/,
  /\bvercel\b[^|;&\n]*--prod\b/,
  /\bnetlify deploy\b[^|;&\n]*--prod\b/,
  /\b(?:flyctl|fly) deploy\b/,
  /\bwrangler (?:deploy|publish)\b/,
  /\brailway up\b/,
  /\bsupabase functions deploy\b/,
  /\b(?:npm|pnpm|yarn|bun) (?:run )?deploy\b/,
];
const RELEASE_TOOL = /(?:^|__)(?:merge_pull_request|merge_pr|deploy[a-z_]*)$/i;
// A live check: opening a public address (curl, a browser tool, a page fetch) or a live-check script.
const LOCAL = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/]|$)/i;
const LIVE_CMD = [/\b(?:curl|wget|http|https|xh)\b[^|;&\n]*?['"]?https?:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/, /\blive-check\b/, /\bcheck-live\b/, /\bsmoke[-_ ]?test/];
const LIVE_TOOL = /(?:navigate|webfetch|web_fetch|fetch_url|open_url|browser_batch|get_page_text|read_page|screenshot)/i;

// The part of a shell command that runs: no here-document body (a script written to a file is not run as
// typed), and for releases no quoted text (a commit message or a search that mentions "gh pr merge").
const runPart = (cmd) => String(cmd).split('<<')[0];
const unquoted = (cmd) => runPart(cmd).replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");

/** Is this tool call a release (a merge or a deploy)? */
export function isRelease(name, input) {
  const cmd = typeof input?.command === 'string' ? unquoted(input.command) : '';
  if (cmd && RELEASE_CMD.some((re) => re.test(cmd))) return true;
  return RELEASE_TOOL.test(String(name ?? ''));
}

/** Is this tool call a check of something live (not a local preview)? */
export function isLiveCheck(name, input) {
  const cmd = typeof input?.command === 'string' ? runPart(input.command) : '';
  if (cmd) return LIVE_CMD.some((re) => re.test(cmd));
  if (!LIVE_TOOL.test(String(name ?? ''))) return false;
  const url = typeof input?.url === 'string' ? input.url : '';
  return !url || !LOCAL.test(url);
}

/**
 * Built-in signals. `role`: whose words are matched (one role or a list).
 * `needles`: literal text that must appear in a tool result line before it is parsed (keeps a run fast).
 */
export const BUILTIN_SIGNALS = [
  {
    id: 'guard_block',
    label: 'The Shipyard key guard blocked a command',
    role: 'tool_result',
    needles: ['Shipyard keeps your keys out of the chat'],
    patterns: [/Shipyard keeps your keys out of the chat/],
  },
  {
    id: 'permission_stall',
    label: 'A safety check refused an action, so the work stopped until someone said yes',
    role: 'tool_result',
    needles: ['auto mode classifier', 'Permission for this action has been denied', 'This command requires approval'],
    patterns: [/denied by the .{0,40}auto mode classifier/i, /Permission for this action has been denied/i, /This command requires approval/i],
  },
  {
    id: 'rejected_action',
    label: 'The person said no to an action the agent tried',
    role: 'tool_result',
    needles: ["doesn't want to proceed with this tool use"],
    patterns: [/doesn't want to proceed with this tool use/],
  },
  {
    id: 'missing_tool',
    label: 'A tool the agent needed was not there',
    role: ['tool_result', 'assistant'],
    needles: ['No such tool available', 'not available in this session'],
    patterns: [
      /No such tool available/,
      /\b(?:tool|connector|MCP server) (?:is|isn'?t|is not) (?:not )?available in this session/i,
      /\bI (?:don'?t|do not) have (?:a|the|any) (?:tool|connector)\b/i,
    ],
  },
  {
    id: 'correction',
    label: 'The person corrected what the agent understood or did',
    role: 'user',
    patterns: [
      /\bthat'?s not what i\b/i,
      /\bnot what i (?:asked|wanted|meant|said|need)/i,
      // "no, ..." at the start, but not "no need", "no worries", "no thanks" and other polite noes
      /^no+\b[\s,.!:;-]*(?!need\b|worries\b|problem\b|rush\b|thanks?\b|hurry\b|idea\b|more\b|my bad\b|matter\b)\w/i,
      /\bno{3,}\b/i,
      /\bi (?:meant|mean) (?:the|to|do|a|that|it|for|in|on|you)\b/i,
      /\b(?:like|as) i (?:said|asked|told you)\b/i,
      /\bi (?:told|asked) you (?:to|not|already|before)\b/i,
      /\bi (?:didn'?t|did not|never) (?:ask|say|tell you|want)\b/i,
      /\byou (?:misunderstood|misread|got it wrong|got that wrong)\b/i,
      /\bwhy (?:did|would|are|do) you (?:do|did|change|delete|remove|add|make|use|touch|push|deploy|merge|keep|break|go|say|ask|think|still)\b/i,
      /\bwho (?:told|asked) you\b/i,
      /\bwrong (?:one|file|folder|project|repo|app|branch|page|place|account|session|link|email|thing|way)\b/i,
      /\bnot (?:that|this) one\b/i,
    ],
  },
  {
    id: 'frustration',
    label: 'The person sounds fed up (shouting, "wtf", "why are you so slow", "you keep breaking it")',
    role: 'user',
    patterns: [
      /\b(?:wtf|ffs|fuck(?:ing)?|shit|damn it)\b/i,
      /\byou(?:'re| are) (?:lying|gaslighting)\b/i,
      /\bwhy are you (?:so |being )?(?:bad|slow|dumb|stupid|lazy|weird|annoying)/i,
      /\byou (?:keep|kept) (?:doing|making|breaking|asking|forgetting|saying|ignoring)\b/i,
      /[?!]{4,}/,
      { test: (t) => shouting(t), source: '(mostly capital letters)' },
    ],
  },
  {
    id: 'still_broken',
    label: 'The person says a fix did not work',
    role: 'user',
    patterns: [
      /\bstill (?:broken|not working|doesn'?t work|does not work|failing|fails|the same|happening|wrong|empty|blank|missing)\b/i,
      /\bsame (?:error|problem|issue|bug)\b/i,
      /\b(?:didn'?t|did not|doesn'?t|does not) (?:work|fix it|fix anything)\b/i,
      /\bnothing (?:changed|happened|works)\b/i,
      /\b(?:it'?s|its|it is|that'?s|this is) (?:still )?not working\b/i,
      /\b(?:still|is) not fixed\b/i,
    ],
  },
  {
    id: 'stop_asking',
    label: 'The person wanted the agent to act instead of asking',
    role: 'user',
    patterns: [
      /\b(?:just|pls|please) do it\b/i,
      /\bstop asking\b/i,
      /\b(?:don'?t|dont|no need to) ask(?: me)?\b/i,
      /\byou (?:have|got|already have) access\b/i,
      /\bdo it yourself\b/i,
      /\bwhy (?:are|do) you (?:keep )?ask/i,
      /\bwhy (?:didn'?t|did not|don'?t) you (?:just )?do\b/i,
    ],
  },
  {
    id: 'too_long',
    label: 'The person asked for a shorter answer',
    role: 'user',
    patterns: [/\btoo (?:long|much text|verbose|wordy)\b/i, /\b(?:shorter|more concise|be brief)\b/i, /\btl;?dr\b/i],
  },
  {
    id: 'resume_chore',
    label: 'The person had to restart work that stopped (a limit, a crash, a quiet stop)',
    role: 'user',
    patterns: [/^(?:continue|resume|keep going|go on|carry on)\W*$/i, /\byou stopped\b/i, /\b(?:limit|usage) (?:has )?reset\b/i, /\bwhy did you stop\b/i],
  },
  {
    // Counted from actions, not words: a merge or deploy with no live check after it in the same chat.
    // So an agent that stays quiet about not checking still counts, and one that checks does not.
    id: 'unverified_release',
    label: 'The agent merged or deployed, then never checked the live site in that chat',
    role: 'release',
    kind: 'release',
    patterns: [],
  },
];

const ID_RE = /^[a-z][a-z0-9_]{1,40}$/;
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)])\s+\S/;

const asList = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);

/** A pattern from a private file: a string compiled case-insensitive and multi-line. Throws a plain message. */
function compile(source, where) {
  if (typeof source !== 'string' || !source || source.length > 300) throw new Error(`${where}: each pattern must be text of 1 to 300 characters`);
  try {
    return new RegExp(source, 'im');
  } catch (e) {
    throw new Error(`${where}: the pattern ${JSON.stringify(source)} is not valid (${e.message})`);
  }
}

/**
 * Check a private signals file ({ version: 1, signals: [...] }) and turn it into signal objects.
 * Returns { signals, problems }. A signal with a problem is left out; the rest still load.
 */
export function parsePrivateSignals(json, { builtinIds = BUILTIN_SIGNALS.map((s) => s.id) } = {}) {
  const problems = [];
  const signals = [];
  const list = Array.isArray(json?.signals) ? json.signals : null;
  if (!list) return { signals, problems: ['the file has no "signals" list'] };
  const seen = new Set();
  for (const [i, raw] of list.entries()) {
    const where = `signal ${i + 1}${raw?.id ? ` (${raw.id})` : ''}`;
    try {
      if (!ID_RE.test(String(raw?.id ?? ''))) throw new Error(`${where}: the id must be lowercase letters, digits and _, 2 to 41 characters`);
      if (builtinIds.includes(raw.id)) throw new Error(`${where}: "${raw.id}" is a built-in signal; pick another id`);
      if (seen.has(raw.id)) throw new Error(`${where}: the id is used twice`);
      const roles = asList(raw.role);
      if (!roles.length || roles.some((r) => !ROLES.includes(r))) throw new Error(`${where}: role must be ${ROLES.join(', ')} (or a list of them)`);
      const patterns = asList(raw.patterns).map((p) => compile(p, where));
      if (!patterns.length) throw new Error(`${where}: it needs at least one pattern`);
      const previous = asList(raw.requires_previous_assistant).map((p) => compile(p, where));
      const needles = asList(raw.needles).filter((n) => typeof n === 'string' && n.length >= 3);
      seen.add(raw.id);
      signals.push({
        id: raw.id,
        label: String(raw.label ?? raw.id).slice(0, 200),
        role: roles.length === 1 ? roles[0] : roles,
        patterns,
        ...(previous.length ? { requiresPreviousAssistant: previous } : {}),
        ...(raw.requires_following_list ? { requiresFollowingList: true } : {}),
        ...(needles.length ? { needles } : {}),
        private: true,
      });
    } catch (e) {
      problems.push(e.message);
    }
  }
  return { signals, problems };
}

/** Does this signal look at messages of this role? */
export const watches = (signal, role) => asList(signal.role).includes(role);

/** Is the line that matched followed (within the next 3 lines) by a list item? */
function listFollows(text, re) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      if (LIST_LINE.test(lines[j])) return true;
      if (lines[j].trim()) break;
    }
  }
  return false;
}

/**
 * The ids of the signals that match one message.
 * `role`: 'user' (words the person typed), 'assistant' (the agent's words) or 'tool_result'.
 * `previousAssistant`: the agent's last words before this message, in the same chat.
 */
export function matchMessage(text, role, signals, { previousAssistant = '' } = {}) {
  if (typeof text !== 'string' || !text) return [];
  if (role === 'user' && text.length > USER_MAX) return [];
  const t = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
  const hits = [];
  for (const s of signals) {
    if (!watches(s, role)) continue;
    const re = s.patterns.find((p) => p.test(t));
    if (!re) continue;
    if (s.requiresPreviousAssistant && !s.requiresPreviousAssistant.some((p) => p.test(previousAssistant.slice(0, MAX_TEXT)))) continue;
    if (s.requiresFollowingList && !s.patterns.some((p) => listFollows(t, p))) continue;
    hits.push(s.id);
  }
  return hits;
}

/** The literal texts that make a tool result line worth parsing, or null when every tool result must be parsed. */
export function toolResultNeedles(signals) {
  const watching = signals.filter((s) => watches(s, 'tool_result'));
  if (watching.some((s) => !s.needles?.length)) return null;
  return [...new Set(watching.flatMap((s) => s.needles))];
}
