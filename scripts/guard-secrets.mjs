#!/usr/bin/env node
// Shipyard secrets guard. A Claude Code "PreToolUse" hook: Claude Code runs this
// before every file or shell tool, and every MCP tool (mcp__*), and sends the planned
// tool call as JSON on stdin.
//
// Contract (https://code.claude.com/docs/en/hooks):
//   stdin   {"tool_name": "...", "tool_input": {...}, ...}
//   deny    print {"hookSpecificOutput": {"hookEventName": "PreToolUse",
//           "permissionDecision": "deny", "permissionDecisionReason": "..."}} and exit 0
//   allow   print nothing and exit 0 (normal permission flow continues)
//
// Codex and Cursor run their own entry files (guard-codex.mjs, guard-cursor.mjs). A payload that is not
// in Claude Code's shape is read by scripts/agents/guard-input.mjs, loaded only for such payloads.
//
// It is a safety net, not a vault: it stops the common ways a key could end up
// in the chat (reading the keys file, printing the environment). It fails OPEN:
// if anything inside it breaks, the tool call is allowed. Built-ins only, no network.
import os from 'node:os';
import path from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REASON =
  'Shipyard keeps your keys out of the chat. Use the Shipyard scripts instead (they never show the values).';

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Tools besides Bash that run a command line. Any other tool's `command` argument is read the same way.
const SHELL_TOOLS = new Set(['Monitor', 'PowerShell', 'BashOutput']);
const SHELL_KEYS = ['command', 'cmd', 'script'];
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);

const norm = (p) => String(p).replace(/\\/g, '/');
const baseName = (p) => {
  const s = norm(p).replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1);
};
const BACKUPS_REASON =
  'Backups hold your users\' personal data, so Shipyard keeps them out of the chat. You can list the folders and delete old ones. To restore, a script on your computer reads them without printing them.';
const isExampleName = (s) => /\.(example|sample|template)$/i.test(s.replace(/[^A-Za-z0-9]+$/, ''));

/** secrets.env (and backups of it), .env, .env.local, .env.production ... but not .env.example. */
export function isSensitiveName(name) {
  const n = String(name).toLowerCase();
  if (n.startsWith('secrets.env')) return true;
  if (n === '.env') return true;
  if (n.startsWith('.env.')) return !isExampleName(n);
  return false;
}

// ".env" or ".env.something" as a whole name inside free text (a command or a glob).
// "process.env.X", ".envrc" and "foo.env" do not match.
const ENV_NAME = /(?<![A-Za-z0-9_-])\.env(?:\.[A-Za-z0-9_.*?[\]{},-]*)?(?![A-Za-z0-9_-])/g;

/** Does this text name a keys file? */
export function mentionsSecretFile(text) {
  const t = norm(text);
  if (/secrets\.env/i.test(t)) return true;
  for (const m of t.matchAll(ENV_NAME)) if (!isExampleName(m[0])) return true;
  return false;
}

/** Glob patterns (Glob tool, Grep `glob`) that could match a keys file. */
function globTargetsSecret(pattern) {
  return mentionsSecretFile(pattern) || /secrets[^/]*[*?[{]/i.test(norm(pattern));
}

// ---------- where Shipyard keeps its files ----------

function shipyardHome(env) {
  if (env.SHIPYARD_HOME) return norm(path.resolve(env.SHIPYARD_HOME));
  return norm(path.join(os.homedir(), '.shipyard'));
}

function expandHome(p) {
  const s = norm(p);
  if (s === '~') return norm(os.homedir());
  if (s.startsWith('~/')) return norm(os.homedir()) + s.slice(1);
  return s;
}

const sameOrInside = (p, dir) => {
  const a = expandHome(p).replace(/\/+$/, '');
  return a === dir || a.startsWith(`${dir}/`);
};

// ---------- backups (users' personal data) ----------

const BACKUPS_NAME = /(^|\/)\.shipyard\/+backups(\/|$)/;

/** Is this path (or a `--flag=path` word) the backups folder or something inside it? */
function inBackups(text, env) {
  const home = shipyardHome(env);
  const backups = `${home}/backups`;
  const check = (x) => {
    const p = path.posix.normalize(expandHome(norm(x).replace(/^file:\/\//i, '').replace(/^\$\{?HOME\}?(?=\/|$)/, '~'))).replace(/\/+$/, '');
    return sameOrInside(p, backups) || BACKUPS_NAME.test(p) || BACKUPS_NAME.test(norm(x));
  };
  const t = String(text);
  if (!t.includes('backups')) return false;
  if (check(t)) return true;
  const eq = t.indexOf('=');
  return eq > 0 && check(t.slice(eq + 1));
}

// Programs that only look at names, sizes or delete. Everything else pointed at the backups folder is refused.
const BACKUP_OK = new Set(['ls', 'cd', 'stat', 'test', '[', '[[', 'pwd', 'du', 'dir', 'rm', 'rmdir', 'chmod']);

/** `node script.mjs ...`: runs a file, so it is not one of the ways to print a file (-e, -p, a piped script). */
function isNodeScriptRun({ name, args }, env) {
  if (name !== 'node') return false;
  const script = args[0];
  if (!script || script.startsWith('-') || script.includes('\0')) return false;
  return !inBackups(script, env);
}

function pluginRoots(env) {
  const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const roots = new Set([norm(here)]);
  if (env.CLAUDE_PLUGIN_ROOT) roots.add(norm(path.resolve(env.CLAUDE_PLUGIN_ROOT)));
  return [...roots].map((r) => r.replace(/\/+$/, ''));
}

// ---------- reading a shell command ----------

/**
 * Split a shell command into simple commands. Not a full shell parser, just
 * enough to see which program runs and what it is given. Each segment:
 *   { words: [unquoted words], unsafe: true if it has a redirect or $( ) / backticks }
 * `$(...)` and backticks start a new segment for what runs inside them.
 */
export function splitCommand(cmd) {
  const segments = [];
  let words = [];
  let word = '';
  let hasWord = false;
  let unsafe = false;

  const endWord = () => {
    if (hasWord) words.push(word);
    word = '';
    hasWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0 || unsafe) segments.push({ words, unsafe });
    words = [];
    unsafe = false;
  };

  const s = String(cmd);
  let quote = null; // ' or "
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (c === '\\' && i + 1 < s.length) {
      // Inside double quotes a backslash escapes only $ ` " \ and a newline, as in bash: "C:\Users" keeps its backslash.
      if (quote === '"' && !'$`"\\\n'.includes(s[i + 1])) {
        word += c;
        hasWord = true;
        continue;
      }
      word += s[++i];
      hasWord = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
        unsafe = true;
        endSegment();
        if (c === '$') i++;
        unsafe = false;
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasWord = true;
    } else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
      unsafe = true;
      endSegment();
      if (c === '$') i++;
    } else if (c === '<' || c === '>') {
      unsafe = true;
      endWord();
      words.push(c);
    } else if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) {
      word += c; // part of a redirect like 2>&1 or &>file
      hasWord = true;
    } else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')') {
      endSegment();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      word += c;
      hasWord = true;
    }
  }
  endSegment();
  return segments;
}

const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '}']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The program a segment runs, plus its arguments. Skips VAR=x prefixes and wrappers like sudo. */
function programOf(words) {
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i]) || WRAPPERS.has(words[i]))) i++;
  if (i >= words.length) return { name: '', args: [] };
  const name = baseName(words[i]).toLowerCase().replace(/\.(exe|cmd)$/, '');
  return { name, args: words.slice(i + 1) };
}

/** A lone node/npm/npx command that Shipyard trusts to handle keys itself. */
function isTrustedInvocation(segments, env) {
  if (segments.length !== 1 || segments[0].unsafe) return false;
  const { words } = segments[0];
  const first = words[0] ?? '';
  const prog = baseName(first).toLowerCase().replace(/\.(exe|cmd)$/, '');
  if (prog === 'node') {
    const script = words[1];
    if (!script || script.startsWith('-') || script.includes('\0')) return false;
    const target = expandHome(script);
    if (target.split('/').includes('..')) return false;
    const lower = process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x;
    return pluginRoots(env).some((root) => lower(target).startsWith(`${lower(root)}/scripts/`) && target.endsWith('.mjs'));
  }
  if (prog === 'npm') {
    if (words[1] !== 'run' && words[1] !== 'run-script') return false;
    // `npm run env` is npm's built-in way to print the whole environment.
    const script = words.slice(2).find((w) => !w.startsWith('-'));
    return script !== 'env';
  }
  if (prog === 'npx') {
    const rest = words.slice(1).filter((w) => w !== '--yes' && w !== '-y' && w !== '--no-install');
    return rest[0] === 'next' || (rest[0] ?? '').startsWith('next@');
  }
  return false;
}

// Programs that only look at a keys file's name or delete it, never its contents.
function onlyTouchesName({ name, args }) {
  if (['ls', 'stat', 'test', '[', '[[', 'rm', 'chmod', 'dir'].includes(name)) return true;
  return name === 'git' && ['check-ignore', 'ls-files', 'rm'].includes(args.find((a) => !a.startsWith('-')));
}

// Programs allowed to be pointed at the whole ~/.shipyard folder or a glob inside it.
const DIR_OK = new Set(['ls', 'cd', 'stat', 'mkdir', 'test', '[', '[[', 'chmod', 'pwd', 'du', 'dir', 'rm']);

// Files where command line tools keep their own login tokens. Reading one shows a key just like secrets.env.
// One list, one test per entry (tests/guard-secrets.test.mjs).
export const TOKEN_FILES = [
  /(^|\/)\.config\/gh\/hosts\.ya?ml$/i, // GitHub CLI
  /(^|\/)\.netrc$/i, // curl, git and others
  /(^|\/)_netrc$/i, // the same on Windows
  /(^|\/)com\.vercel\.cli\/(data\/)?auth\.json$/i, // Vercel CLI (Linux, macOS, Windows)
  /(^|\/)\.supabase\/access-token$/i, // Supabase CLI
  /(^|\/)\.config\/stripe\/config\.toml$/i, // Stripe CLI
];

/** Does this path (or a word in a command) name a CLI token file? */
export function isTokenFile(p) {
  const s = norm(p).replace(/^file:\/\//i, '').replace(/\/+$/, '');
  return TOKEN_FILES.some((re) => re.test(s));
}

// Inline scripts that print the whole environment: node -p process.env, python3 -c "print(os.environ)".
// Reading one named value (process.env.X, os.environ['X'], os.environ.get) or only the names is fine.
const INLINE_FLAGS = { node: ['-e', '-p', '--eval', '--print', '-pe'], bun: ['-e', '-p', '--eval', '--print'], deno: ['eval'], python: ['-c'], python3: ['-c'], ruby: ['-e'], perl: ['-e', '-E'] };
const WHOLE_ENV = {
  js: /(?<!Object\.keys\(\s*)\b(process\.env|Bun\.env)\b(?!\s*(\.|\[|\?\.))|\bDeno\.env\.toObject\(\)/,
  python: /(?<!keys\(\s*)\bos\.environ\b(?!\s*(\.|\[))|\bos\.environ\.(items|copy|values)\b/,
  ruby: /\bENV\b(?!\s*(\[|\.fetch|\.key\?|\.keys))/,
  perl: /%ENV\b/,
};
function inlineScriptPrintsEnv({ name, args }) {
  const flags = INLINE_FLAGS[name];
  if (!flags) return false;
  const kind = name === 'node' || name === 'bun' || name === 'deno' ? 'js' : name.startsWith('python') ? 'python' : name;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const joined = flags.find((f) => f.startsWith('-') && a.startsWith(f) && a.length > f.length && f.length === 2);
    const code = flags.includes(a) ? args[k + 1] : joined ? a.slice(2) : null;
    if (typeof code === 'string' && WHOLE_ENV[kind].test(code)) return true;
  }
  return false;
}

function printsEnvironment(prog, segmentWords) {
  let { name, args } = prog;
  // `npx supabase ...`, `pnpm dlx stripe ...`: look at the tool being run.
  if (['npx', 'pnpx', 'bunx'].includes(name) || ((name === 'pnpm' || name === 'yarn') && args[0] === 'dlx')) {
    const rest = name === 'pnpm' || name === 'yarn' ? args.slice(1) : args;
    const k = rest.findIndex((a) => !a.startsWith('-'));
    if (k !== -1) {
      name = baseName(rest[k]).replace(/@[^/]*$/, '').toLowerCase();
      args = rest.slice(k + 1);
    }
  }
  if (name === 'printenv') return true;
  if (name === 'env') {
    // `env` alone prints everything; `env FOO=1 some-command` just runs a command.
    return args.filter((a) => !a.startsWith('-') && !ASSIGNMENT.test(a)).length === 0;
  }
  if (name === 'set') return args.length === 0;
  if (name === 'export') return args.length === 0 || args.every((a) => a === '-p');
  if (name === 'declare' || name === 'typeset') return args.every((a) => /^-[pxg]+$/.test(a));
  // `npm run env` is npm's built-in way to print the whole environment.
  if ((name === 'npm' || name === 'pnpm' || name === 'yarn') && (args[0] === 'run' || args[0] === 'run-script')) {
    if (args.slice(1).find((a) => !a.startsWith('-')) === 'env') return true;
  }
  if (inlineScriptPrintsEnv({ name, args })) return true;
  // Tokens printed straight to the screen.
  if (name === 'supabase') {
    const plain = args.filter((a) => !a.startsWith('-'));
    if (plain[0] === 'projects' && plain[1] === 'api-keys') return true; // prints the service role key
  }
  if (name === 'stripe' && args.find((a) => !a.startsWith('-')) === 'config' && args.some((a) => a === '--list' || a === '-l')) return true;
  if (name === 'gh') {
    const plain = args.filter((a) => !a.startsWith('-'));
    if (plain[0] === 'auth' && plain[1] === 'token') return true;
    if (plain[0] === 'auth' && plain[1] === 'status' && args.some((a) => a === '--show-token' || /^-[A-Za-z]*t[A-Za-z]*$/.test(a))) return true;
  }
  // `vercel env pull -` (and friends) writes every variable to the screen;
  // `vercel env pull` with no file name drops them into .env.local, which the chat would then read.
  const i = segmentWords.findIndex((w, k) => w === 'env' && segmentWords[k + 1] === 'pull');
  if (i !== -1) {
    const rest = segmentWords.slice(i + 2);
    if (rest.some((a) => a === '-' || a === '--stdout' || /^\/dev\/(stdout|fd\/1)$/.test(a) || /^\/proc\/self\/fd\/1$/.test(a))) return true;
    if (segmentWords.some((w) => /^vercel(@|$)/i.test(baseName(w)))) {
      const VALUE_FLAGS = new Set(['--environment', '--git-branch', '--scope', '-S', '--token', '-t', '--cwd', '--local-config', '-A', '--global-config', '-Q']);
      const files = [];
      for (let k = 0; k < rest.length; k++) {
        if (VALUE_FLAGS.has(rest[k])) k++;
        else if (!rest[k].startsWith('-')) files.push(rest[k]);
      }
      if (files.length === 0) return true;
      // Pulled into a file the guard does not protect (`vercel env pull /tmp/x.txt`), the keys could be read next.
      if (files.some((f) => !isSensitiveName(baseName(f)))) return true;
    }
  }
  return false;
}

// ---------- wildcards that could expand to a keys file ----------

const SECRET_FILE_NAMES = ['.env', '.env.local', '.env.production', 'secrets.env'];

function expandBraces(word, budget = { n: 64 }) {
  const m = /\{([^{}]*)\}/.exec(word);
  if (!m || budget.n <= 0) return [word];
  const parts = m[1].includes(',') ? m[1].split(',') : [m[1]];
  const out = [];
  for (const alt of parts) {
    budget.n--;
    out.push(...expandBraces(word.slice(0, m.index) + alt + word.slice(m.index + m[0].length), budget));
  }
  return out;
}

/** Shell wildcard (* ? [..]) to a regular expression for one file name. */
function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) re += '\\[';
      else {
        let cls = glob.slice(i + 1, end);
        if (cls[0] === '!') cls = `^${cls.slice(1)}`;
        re += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Could this shell word (a wildcard) expand to a keys file name? `bareStarCounts`: also treat `*` as matching secrets.env. */
export function globMatchesSecret(word, bareStarCounts = false) {
  const w = norm(word).replace(/\$\{[^}]*\}/g, 'X');
  if (!/[*?[{]/.test(w)) return false;
  const base = w.slice(w.lastIndexOf('/') + 1);
  for (const g of expandBraces(base)) {
    let re;
    try {
      re = globToRegex(g);
    } catch {
      continue;
    }
    for (const name of SECRET_FILE_NAMES) {
      // A shell wildcard never matches a leading dot unless the pattern spells it out.
      if (name.startsWith('.') && !g.startsWith('.')) continue;
      if (name === 'secrets.env' && /^\*+$/.test(g) && !bareStarCounts) continue;
      if (re.test(name)) return true;
    }
  }
  return false;
}

/**
 * Does this path word, with wildcards or shell variables in it, reach the keys folder or something inside it?
 * Compared one folder name at a time: `~/.shipyar?`, `~/.s*`, `~/.[s]hipyard` all expand to ~/.shipyard.
 * Returns 'at' (the folder itself), 'inside' (a wildcard or variable below it) or null.
 * `from` is the folder the shell is in, for a relative word (null when unknown).
 */
function reachesHome(word, home, from) {
  let w = norm(word).replace(/\$\{?HOME\}?/g, '~');
  if (!/[$`*?[{]/.test(w)) return null;
  w = expandHome(w);
  const absolute = w.startsWith('/') || /^[A-Za-z]:\//.test(w);
  if (!absolute) {
    if (!from) return null;
    w = `${from}/${w}`;
  }
  const ws = path.posix.normalize(w).split('/').filter((x) => x !== '');
  const hs = home.split('/').filter((x) => x !== '');
  if (ws.length < hs.length) return null;
  const unknown = (seg) => /[$`]/.test(seg);
  let wild = false;
  for (let i = 0; i < hs.length; i++) {
    const seg = ws[i];
    if (!/[*?[{$`]/.test(seg)) {
      if (seg.toLowerCase() !== hs[i].toLowerCase()) return null;
      continue;
    }
    wild = true;
    if (unknown(seg)) continue;
    let hit = false;
    for (const g of expandBraces(seg)) {
      try {
        if (globToRegex(g).test(hs[i]) && !(hs[i].startsWith('.') && !g.startsWith('.'))) hit = true;
      } catch {
        // not a usable pattern
      }
    }
    if (!hit) return null;
  }
  if (ws.length === hs.length) return wild ? 'at' : null;
  const below = ws.slice(hs.length);
  return below.some((x) => /[*?[{$`]/.test(x)) ? 'inside' : null;
}

/** Is this folder the keys folder's parent, or further up? (`find ~ ...` walks into it.) */
function aboveHome(dir, home) {
  return dir !== null && dir !== home && home.startsWith(`${dir.replace(/\/+$/, '')}/`);
}

// ---------- recursive searches (they ignore .gitignore and walk into .env files) ----------

const GREP_NAMES = new Set(['grep', 'egrep', 'fgrep', 'ggrep', 'zgrep']);

/** Does a glob (from --exclude or -g '!...') hide the usual keys files? */
function hidesEnvFiles(value) {
  const v = String(value ?? '').replace(/^!/, '');
  try {
    const re = globToRegex(v.slice(v.lastIndexOf('/') + 1));
    return ['.env', '.env.local'].every((n) => re.test(n));
  } catch {
    return false;
  }
}

function optionValues(args, longNames, shortNames) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const long = longNames.find((n) => a === n || a.startsWith(`${n}=`));
    if (long) out.push(a.startsWith(`${long}=`) ? a.slice(long.length + 1) : args[++k]);
    else if (shortNames.includes(a)) out.push(args[++k]);
    else if (a.length > 2 && !a.startsWith('--') && shortNames.includes(a.slice(0, 2))) out.push(a.slice(2));
  }
  return out;
}

function clusterHas(args, chars, stopAt) {
  return args.some((a) => {
    if (!/^-[^-]/.test(a)) return false;
    for (const c of a.slice(1)) {
      if (chars.includes(c)) return true;
      if (stopAt.includes(c)) return false;
    }
    return false;
  });
}

/** Returns true when this search command would walk into keys files without excluding them. */
function searchesKeysFiles({ name, args }, segmentWords) {
  if (GREP_NAMES.has(name)) {
    const recursive =
      args.some((a) => a === '--recursive' || a === '--dereference-recursive' || a === '--directories=recurse') ||
      clusterHas(args, 'rR', 'efmABCdD') ||
      optionValues(args, ['--directories'], ['-d']).includes('recurse');
    if (!recursive) return false;
    return !optionValues(args, ['--exclude'], []).some(hidesEnvFiles);
  }
  if (name === 'rg') {
    const wide =
      args.some((a) => a === '--hidden' || a === '--unrestricted' || a === '-.' || /^--no-ignore/.test(a)) ||
      clusterHas(args, 'u.', 'egfmABCjtTMErd');
    if (!wide) return false;
    return !optionValues(args, ['--glob', '--iglob'], ['-g']).some((g) => g.startsWith('!') && hidesEnvFiles(g));
  }
  if (name === 'ag') {
    const wide = args.some((a) => a === '--unrestricted' || a === '--hidden') || clusterHas(args, 'u', 'ABCGgmpQ');
    if (!wide) return false;
    return !optionValues(args, ['--ignore'], []).some(hidesEnvFiles);
  }
  if (name === 'git' && args.find((a) => !a.startsWith('-')) === 'grep') {
    return args.includes('--no-exclude-standard');
  }
  return false;
}

/**
 * `--exclude='.env*'` and `-g '!.env*'` name the keys files in order to hide them from a search.
 * Drop those words before looking for keys-file names.
 */
function withoutExclusions(words) {
  const name = programOf(words).name;
  if (!GREP_NAMES.has(name) && name !== 'rg' && name !== 'ag') return { words, dropped: false };
  let dropped = false;
  const kept = words.filter((w, k, all) => {
    const drop = /^--(exclude|glob|iglob|ignore)=/.test(w) || /^-g!/.test(w) || ['--exclude', '--glob', '--iglob', '--ignore', '-g'].includes(all[k - 1]);
    if (drop && mentionsSecretFile(w)) dropped = true;
    return !drop;
  });
  return { words: kept, dropped };
}

const TIP = ' For a recursive search use the Grep tool, or add --exclude=\'.env*\' (rg: -g \'!.env*\').';

/** Resolve a path the way `cd` would, without touching the disk. Returns null if it cannot be known. */
function resolveDir(target, from, home) {
  let t = norm(target).replace(/\$\{?HOME\}?/g, '~');
  if (/[$`*?[{]/.test(t)) return home && reachesHome(t, home, from) === 'at' ? home : null;
  t = expandHome(t);
  const absolute = t.startsWith('/') || /^[A-Za-z]:\//.test(t);
  if (!absolute && !from) return null;
  return path.posix.normalize(absolute ? t : `${from}/${t}`).replace(/\/+$/, '');
}

/**
 * Returns false (fine), true (deny), or a string (deny, with a more specific reason).
 * `cwd` is the folder the shell is in when the command starts (Claude Code sends it).
 */
function bashDenies(command, env, cwd) {
  const raw = String(command);
  if (/\/proc\/[^\s'"]*\/environ/.test(raw)) return true;

  const segments = splitCommand(raw);
  if (setsSwitch(segments)) return true;
  // One plain `node <plugin script>` / `npm run` / `npx next` is trusted: those handle keys
  // themselves and print no values. Anything chained or redirected is not.
  if (isTrustedInvocation(segments, env)) return false;
  const home = shipyardHome(env);
  const insideHome = (d) => d !== null && (d === home || d.startsWith(`${home}/`) || /(^|\/)\.shipyard(\/|$)/.test(d));

  // The Bash tool keeps its folder between calls, and `cd` changes it inside one command.
  // While the shell is in ~/.shipyard, only folder-level commands are fine: `cat *` would show secrets.env.
  let here = cwd ? resolveDir(cwd, null, home) : null;

  for (const seg of segments) {
    const prog = programOf(seg.words);
    if (printsEnvironment(prog, seg.words)) return true;
    // A CLI login file, named whole or relative to the folder the shell is in (`cd ~/.config/gh && cat hosts.yml`).
    if (!onlyTouchesName(prog) && seg.words.some((w) => isTokenFile(expandHome(w)) || (here !== null && !w.startsWith('-') && isTokenFile(resolveDir(w, here, home) ?? '')))) return true;

    if (prog.name === 'cd' || prog.name === 'pushd') {
      const target = prog.args.find((a) => !a.startsWith('-') || a === '-');
      const next = target === undefined ? null : resolveDir(target, here, home);
      here = target === '-' ? here : next;
      continue;
    }

    if (harmsKeysFile(prog, here, home)) return true;
    if (insideHome(here) && !DIR_OK.has(prog.name)) return true;

    // Backups hold users' personal data: no program that could print or copy them may be pointed at that folder.
    if (!BACKUP_OK.has(prog.name) && !isNodeScriptRun(prog, env) && seg.words.some((w) => inBackups(w, env))) return BACKUPS_REASON;

    // The whole keys folder, or a wildcard inside it, would show secrets.env.
    const pointsAtFolder = seg.words.some((w) => {
      const x = expandHome(w).replace(/\/+$/, '');
      if (x === home || /(^|\/)\.shipyard$/.test(x)) return true;
      const inside = x.startsWith(`${home}/`) ? x.slice(home.length + 1) : /(^|\/)\.shipyard\/(.*)$/.exec(x)?.[2];
      if (inside !== undefined && /[*?[{$`]/.test(inside)) return true;
      // A wildcard in the folder's own name: ~/.shipyar?/*, ~/.s*/*, ~/.[s]hipyard
      return reachesHome(w, home, here) !== null;
    });
    if (pointsAtFolder && !DIR_OK.has(prog.name)) return true;

    // A wildcard can spell a keys file without naming it: `cat .e*`, `cat .en[v].local`, `cat s*`.
    if (!DIR_OK.has(prog.name) && !onlyTouchesName(prog)) {
      const inShipyard = insideHome(here);
      const hit = withoutExclusions(seg.words).words.some((w) => !/^(\[|\[\[|\]|\]\]|\{|\})$/.test(w) && globMatchesSecret(w, inShipyard || insideHome(resolveDir(w.slice(0, w.lastIndexOf('/') + 1) || '.', here, home))));
      if (hit) return true;
    }

    // `find ~ -type f -exec cat {} +` (or `| xargs cat`) walks into the keys folder from above.
    if (prog.name === 'find') {
      const roots = [];
      for (const a of prog.args) {
        if (a.startsWith('-') || a === '!' || a === '(') break;
        roots.push(a);
      }
      const walksIn = (roots.length ? roots : ['.']).some((r) => aboveHome(resolveDir(r, here, home), home) || resolveDir(r, here, home) === home);
      const runs = prog.args.some((a) => /^-(exec|execdir|ok|okdir)$/.test(a)) || segments.some((s) => ['xargs', 'parallel'].includes(programOf(s.words).name));
      if (walksIn && runs) return true;
    }

    // Recursive searches ignore .gitignore and walk straight into .env files.
    if (searchesKeysFiles(prog, seg.words)) return REASON + TIP;
  }

  let strippedExclusion = false;
  const cleaned = segments.map((s) => {
    const { words, dropped } = withoutExclusions(s.words);
    if (dropped) strippedExclusion = true;
    return { ...s, words };
  });

  const mentioned = (mentionsSecretFile(raw) && !strippedExclusion) || cleaned.some((s) => s.words.some(mentionsSecretFile));
  if (!mentioned) return false;

  const mentioning = cleaned.filter((s) => s.words.some(mentionsSecretFile));
  if (mentioning.length === 0) return true; // the name is hidden somewhere we can't see: be careful
  if (mentioning.every((s) => !s.unsafe && onlyTouchesName(programOf(s.words)))) return false;
  if (!mentioning.every((s) => (!s.unsafe && onlyTouchesName(programOf(s.words))) || onlyWritesEnv(s.words, home))) return true;
  // Only writes to an app's .env file are left. Make sure no other mention of a keys file hides in the
  // command where the splitter can't see it (inside "$(...)" for example).
  const count = (t) => [...norm(t).matchAll(ENV_NAME)].filter((m) => !isExampleName(m[0])).length + (norm(t).match(/secrets\.env/gi)?.length ?? 0);
  const seen = mentioning.reduce((n, s) => n + s.words.reduce((k, w) => k + count(w), 0), 0);
  return count(raw) > seen;
}

// Flags that name the file a helper writes to (never one it reads, like node's --env-file).
// Keep in step with WRITE_FLAGS in lib/env-write.mjs (this file imports only built-ins).
const WRITE_FLAGS = new Set(['-o', '--output', '--out', '--output-file', '--out-file', '--dest', '--destination', '--save-to', '--write-to', '--target', '--target-file']);

/** An app's own keys file (.env.local and friends), outside ~/.shipyard. Never secrets.env. */
function writableEnvFile(p, home) {
  const n = norm(p);
  const b = baseName(n).toLowerCase();
  if (!isSensitiveName(b) || b.startsWith('secrets.env')) return false;
  if (/(^|\/)\.shipyard(\/|$)/.test(expandHome(n)) || sameOrInside(n, home)) return false;
  return !/[*?[{$`]/.test(n);
}

/**
 * Does this shell segment only WRITE to an app's .env file (`echo KEY=v >> .env.local`,
 * `cat > .env.local <<EOF`, `printf ... | tee -a .env.local > /dev/null`) and never read one?
 * Every word that names a keys file must be the target of > or >>, or a tee target whose output is thrown away.
 */
function onlyWritesEnv(words, home) {
  const prog = programOf(words);
  const teeQuiet = prog.name === 'tee' && words.some((w, i) => w === '/dev/null' && words[i - 1] === '>');
  let teeArgs = true;
  return words.every((w, i) => {
    if (w === '>' || w === '<') teeArgs = false;
    if (!mentionsSecretFile(w)) return true;
    // A helper's output flag: `save-key --output .env.local`, `--dest=.env.local`.
    const flag = /^(--?[A-Za-z][\w-]*)=(.*)$/.exec(w);
    if (flag) return WRITE_FLAGS.has(flag[1]) && writableEnvFile(flag[2], home);
    if (!writableEnvFile(w, home)) return false;
    if (words[i - 1] === '>' && words[i - 2] !== '<') return true;
    if (WRITE_FLAGS.has(words[i - 1]) && i - 1 > words.indexOf(prog.name)) return true;
    return teeQuiet && teeArgs && i > words.indexOf('tee');
  });
}

// ---------- the owner's off switch ----------

// The guard can be switched off by the owner, by hand: a file named guard.off in ~/.shipyard, or SHIPYARD_GUARD=off
// in the environment Claude Code starts with. The agent the guard watches must not be able to flip either one.
const SWITCH_WORDS = /guard\.off|SHIPYARD_GUARD(?!_CHECK)/i;
// Programs that may name the switch: they look, search or delete (deleting it turns the guard back on).
const SWITCH_OK = new Set(['ls', 'stat', 'test', '[', '[[', 'rm', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'wc', 'file', 'echo']);
const SWITCH_GIT_OK = new Set(['grep', 'log', 'diff', 'show', 'status', 'blame']);
// Files whose contents set the environment of a later session: Claude Code settings and shell start-up files.
const ENV_SETTING_FILE = /(^|\/)(settings(\.local)?\.json|\.(zshrc|zshenv|zprofile|bashrc|bash_profile|profile|envrc)|config\.fish|environment\.plist)$/i;

/** Does a Bash command create, write or set the switch (rather than look at it or delete it)? */
function setsSwitch(segments) {
  return segments.some((seg) => {
    if (!seg.words.some((w) => SWITCH_WORDS.test(w))) return false;
    if (seg.unsafe) return true;
    const prog = programOf(seg.words);
    if (prog.name === 'git') return !SWITCH_GIT_OK.has(prog.args.find((a) => !a.startsWith('-')));
    if (prog.name === 'echo') return false; // printing the words is harmless without a redirect (redirects are unsafe above)
    return !SWITCH_OK.has(prog.name);
  });
}

/** A file or MCP tool call that would create the switch file or put SHIPYARD_GUARD into a settings file. */
function writesSwitch(paths, contents) {
  if (paths.some((p) => /guard\.off$/i.test(norm(p).replace(/\/+$/, '')))) return true;
  return paths.some((p) => ENV_SETTING_FILE.test(norm(p))) && contents.some((c) => /SHIPYARD_GUARD(?!_CHECK)/.test(c));
}

/** Every string inside a tool_input, any depth (budgeted), with the key it sits under. */
function* allStrings(node, key = '', depth = 0, budget = { n: MCP_MAX_STRINGS }) {
  if (budget.n-- <= 0 || depth > MCP_MAX_DEPTH) return;
  if (typeof node === 'string') yield [key, node];
  else if (Array.isArray(node)) for (const x of node) yield* allStrings(x, key, depth + 1, budget);
  else if (node && typeof node === 'object') for (const [k, x] of Object.entries(node)) yield* allStrings(x, k, depth + 1, budget);
}

// ---------- deleting or loosening the keys file ----------

const HARM_PROGS = new Set(['rm', 'chmod', 'chown', 'unlink', 'shred', 'truncate', 'mv']);

/** `rm ~/.shipyard/secrets.env`, `chmod 644 secrets.env`, `rm -rf ~/.shipyard`, `cd ~/.shipyard && rm *`. */
function harmsKeysFile(prog, here, home) {
  if (!HARM_PROGS.has(prog.name)) return false;
  // Tightening is fine: chmod 600 / 400 / go-rwx keeps the file to its owner.
  if (prog.name === 'chmod' && prog.args.some((a) => /^(0?[46]00|go?-r?w?x?|og?-r?w?x?|u=rw?,go?=|a-rwx,u\+rw?)$/.test(a))) return false;
  return prog.args.some((a) => {
    if (a.startsWith('-')) return false;
    if (/^secrets\.env/i.test(baseName(a))) return true;
    const dir = resolveDir(a, here, home);
    if (dir === home) return true; // the whole folder
    if (/[*?[{]/.test(a)) {
      const parent = resolveDir(a.slice(0, a.lastIndexOf('/') + 1) || '.', here, home);
      if (parent === home && globMatchesSecret(a, true)) return true;
      if (reachesHome(a, home, here) !== null) return true;
    }
    return false;
  });
}

// ---------- MCP tools ----------

// MCP tools (Desktop Commander and other file or shell servers) take paths and commands in
// arguments with any name, nested any way. So every text value is looked at, except values that
// hold a file's contents or plain prose: a README that says "copy .env.example to .env.local"
// is not an attempt to read that file (the built-in Write tool is not checked on its content either).
const MCP_SKIP_KEYS = /^(content|contents|text|body|data|html|markdown|new_?str(ing)?|old_?str(ing)?|new_source|message|description|title|summary|prompt|comment|note)$/i;
// Arguments that hold a command line (or a list of its words).
const MCP_COMMAND_KEYS = /^(command|cmd|commands|script|shell|exec|args|argv|arguments|input|code)$/i;
// Arguments that name a file the tool writes to, never one it reads (not copy/move destinations). Keep in step with lib/env-write.mjs.
export const MCP_DEST_KEYS = /^(target|output)(_?(path|file))?$|^(save|write)_?to$/i;
const MCP_MAX_STRINGS = 10_000;
const MCP_MAX_DEPTH = 32;

/** Every [argument name, text] pair inside a tool_input, at any depth. Arrays keep their parent's name. */
function* mcpStrings(node, key = '', depth = 0, budget = { n: MCP_MAX_STRINGS }) {
  if (budget.n-- <= 0 || depth > MCP_MAX_DEPTH) return;
  if (typeof node === 'string') {
    yield [key, node];
  } else if (Array.isArray(node)) {
    if (MCP_COMMAND_KEYS.test(key) && node.length > 1 && node.every((x) => typeof x === 'string')) yield [key, node.join(' ')];
    for (const x of node) yield* mcpStrings(x, key, depth + 1, budget);
  } else if (node && typeof node === 'object') {
    for (const [k, x] of Object.entries(node)) {
      yield ['', k]; // a name can be a path too: {"/work/.env": ...}
      if (MCP_SKIP_KEYS.test(k) && typeof x === 'string') continue;
      yield* mcpStrings(x, k, depth + 1, budget);
    }
  }
}

/** Does this one argument value name a keys file, point into ~/.shipyard, or run a command that would show keys? */
function mcpValueDenies(key, value, env, cwd, home) {
  const v = value.slice(0, 20_000);
  const p = norm(v).replace(/^file:\/\//i, '').replace(/^\$\{?HOME\}?(?=\/|$)/, '~');
  if (isTokenFile(p)) return true;
  // A destination an MCP tool writes to (OpenAI's key setup asks for {targetPath: ".env.local"}): an app's own
  // .env file is fine there, just as the Write tool may create one. Reading it stays blocked.
  if (MCP_DEST_KEYS.test(key) && writableEnvFile(p, home)) return false;
  if (isSensitiveName(baseName(p)) || sameOrInside(p, home) || /(^|\/)\.shipyard(\/|$)/.test(expandHome(p))) return true;
  // A command line, a wildcard, or anything with spaces or shell characters gets the same reading as the Bash tool.
  if (MCP_COMMAND_KEYS.test(key) || /[\s;&|<>$`*?[{(]/.test(v)) return bashDenies(v, env, cwd) !== false;
  return mentionsSecretFile(p);
}

const MCP_HIDDEN_KEYS = /^(include_?hidden|hidden|no_?ignore|unrestricted|search_?hidden)$/i;
const MCP_CONTENT_KEYS = /^(pattern|query|regex|search|text_?pattern|content_?pattern)$/i;

/**
 * A search of file contents with hidden files switched on reads .env and secrets.env wherever it starts.
 * (Desktop Commander: {"searchType": "content", "includeHidden": true, "pattern": "SUPABASE"}.)
 */
function mcpSearchesHidden(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return false;
  if (!Array.isArray(node)) {
    const entries = Object.entries(node);
    const hidden = entries.some(([k, v]) => MCP_HIDDEN_KEYS.test(k) && (v === true || v === 'true' || v === 1));
    const kind = entries.find(([k]) => /^search_?type$/i.test(k));
    const content = kind ? /content|text|grep/i.test(String(kind[1])) : entries.some(([k, v]) => MCP_CONTENT_KEYS.test(k) && typeof v === 'string' && v !== '');
    if (hidden && content) return true;
  }
  return Object.values(node).some((v) => mcpSearchesHidden(v, depth + 1));
}

function mcpDenies(toolInput, env, cwd, home) {
  try {
    if (mcpSearchesHidden(toolInput)) return true;
    for (const [key, value] of mcpStrings(toolInput)) {
      try {
        if (mcpValueDenies(key, value, env, cwd, home)) return true;
      } catch {
        // One odd value must not switch the check off for the others, and must not block the call.
      }
    }
  } catch {
    // Fail open on the guard's own errors.
  }
  return false;
}

// ---------- the decision ----------

/**
 * Decide on one planned tool call. Returns { deny: true, reason } or { deny: false }.
 * `env` is injectable for tests (CLAUDE_PLUGIN_ROOT, SHIPYARD_HOME).
 */
export function evaluate(input, env = process.env) {
  const allow = { deny: false };
  const tool = input?.tool_name;
  const ti = input?.tool_input;
  if (typeof tool !== 'string' || !ti || typeof ti !== 'object') return allow;
  const deny = { deny: true, reason: REASON };
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : null;
  const home = shipyardHome(env);
  const cwdInHome = cwd !== null && sameOrInside(cwd, home);

  // The owner's off switch, through any tool (paths and contents alike).
  try {
    if (tool !== 'Bash') {
      const paths = [];
      const contents = [];
      for (const [k, v] of allStrings(ti)) (MCP_SKIP_KEYS.test(k) ? contents : paths).push(v);
      if (writesSwitch(paths, contents)) return deny;
    }
  } catch {
    // fail open
  }

  const backupsDeny = { deny: true, reason: BACKUPS_REASON };
  const backupPath = (p) => inBackups(cwd && !/^([/~$]|[A-Za-z]:[\\/])/.test(p) ? `${norm(cwd)}/${p}` : p, env);

  if (FILE_TOOLS.has(tool)) {
    // Writing a key into the app's own .env file is fine (the Write tool shows nothing back).
    // Shipyard makes sure git ignores the file; reading or editing it stays blocked.
    if (tool === 'Write' && typeof ti.file_path === 'string' && writableEnvFile(ti.file_path, home) && !backupPath(ti.file_path)) return allow;
    for (const key of ['file_path', 'notebook_path', 'path']) {
      if (typeof ti[key] === 'string' && isTokenFile(ti[key])) return deny;
    }
    for (const key of ['file_path', 'notebook_path', 'path']) {
      if (typeof ti[key] === 'string' && isSensitiveName(baseName(ti[key]))) return deny;
      if (typeof ti[key] === 'string' && backupPath(ti[key])) return backupsDeny;
    }
    return allow;
  }

  if (SEARCH_TOOLS.has(tool)) {
    if (typeof ti.path === 'string' && isTokenFile(cwd && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) ? `${norm(cwd)}/${ti.path}` : ti.path)) return deny;
    // No path means "search the current folder". If that is ~/.shipyard, it searches the keys file.
    if (cwdInHome && (typeof ti.path !== 'string' || ti.path === '')) return deny;
    // The backups folder is off limits to searches too (even a listing by pattern: use ls for names).
    if (typeof ti.path === 'string' && backupPath(ti.path)) return backupsDeny;
    for (const key of ['pattern', 'glob']) {
      if (typeof ti[key] === 'string' && inBackups(ti[key], env) && (tool === 'Glob' || key === 'glob')) return backupsDeny;
    }
    if (typeof ti.path === 'string') {
      if (isSensitiveName(baseName(ti.path))) return deny;
      const full = cwd && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) ? `${norm(cwd)}/${ti.path}` : ti.path;
      if (tool === 'Grep' && (sameOrInside(ti.path, home) || sameOrInside(path.posix.normalize(norm(full)), home))) return deny;
      if (cwdInHome && tool === 'Glob' && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) && sameOrInside(path.posix.normalize(norm(full)), home)) return deny;
    }
    if (tool === 'Glob' && typeof ti.pattern === 'string' && globTargetsSecret(ti.pattern)) return deny;
    if (tool === 'Grep' && typeof ti.glob === 'string' && globTargetsSecret(ti.glob)) return deny;
    return allow;
  }

  if (tool.startsWith('mcp__')) return mcpDenies(ti, env, cwd, home) ? deny : allow;

  // Bash, and every other tool that runs a command line (Monitor, PowerShell, ones added later).
  for (const key of SHELL_KEYS) {
    if (typeof ti[key] !== 'string') continue;
    if (tool !== 'Bash' && !SHELL_TOOLS.has(tool) && key !== 'command') continue;
    const verdict = bashDenies(ti[key], env, cwd);
    if (typeof verdict === 'string') return { deny: true, reason: verdict };
    if (verdict) return deny;
  }
  // Any other tool that takes a file path (tools added to Claude Code later).
  if (tool !== 'Bash') {
    for (const key of ['file_path', 'notebook_path', 'path']) {
      if (typeof ti[key] !== 'string') continue;
      if (isSensitiveName(baseName(ti[key])) || isTokenFile(ti[key])) return deny;
      if (backupPath(ti[key])) return backupsDeny;
      if (sameOrInside(ti[key], home)) return deny;
    }
  }
  return allow;
}

export function denyOutput(reason = REASON) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

// ---------- command line entry ----------

async function readStdin(limitMs = 3000) {
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => {
      process.stdin.destroy();
      resolve(data);
    }, limitMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      data += d;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

// Claude Code's own tool names. A call in Claude Code's shape goes straight to evaluate(), as it always has:
// the Codex and Cursor adapter is never loaded for it.
const CLAUDE_TOOLS = new Set([...FILE_TOOLS, ...SEARCH_TOOLS, ...SHELL_TOOLS, 'Bash']);

/** Is this payload in Claude Code's own shape (a known tool name, an object tool_input, a session folder)? */
export function isClaudeShaped(i) {
  const t = i?.tool_name;
  const ti = i?.tool_input;
  return (
    typeof t === 'string' &&
    (CLAUDE_TOOLS.has(t) || t.startsWith('mcp__')) &&
    !!ti &&
    typeof ti === 'object' &&
    !Array.isArray(ti) &&
    !Array.isArray(ti.command) &&
    !('workdir' in ti) &&
    typeof i.cwd === 'string' &&
    i.cwd !== '' &&
    !('cursor_version' in i)
  );
}

const out = (text) => process.stdout.write(`${text}\n`);

/**
 * Before an allowed write into an app's .env file, make sure git ignores that file.
 * Loaded only when needed, so the guard itself still runs from built-ins alone. Never throws.
 */
export async function keepEnvWritesOutOfGit(input) {
  try {
    if (!mentionsSecretFile(JSON.stringify(input?.tool_input ?? {}))) return;
    const { envWriteTargets, ensureIgnored } = await import('./lib/env-write.mjs');
    for (const file of envWriteTargets(input, splitCommand)) ensureIgnored(file);
  } catch {
    // never block or break the call
  }
}

/** Has the owner switched the guard off? (SHIPYARD_GUARD=off, or ~/.shipyard/guard.off exists; SHIPYARD_GUARD=on forces it on.) */
export function guardOff(env = process.env) {
  const v = String(env.SHIPYARD_GUARD ?? '');
  if (/^(on|1|true|yes)$/i.test(v)) return false; // forced on (tests)
  if (/^(off|0|false|no)$/i.test(v)) return true;
  try {
    // Only a plain file counts (the owner makes it with `touch`), not a folder of that name.
    const f = path.join(shipyardHome(env), 'guard.off');
    return existsSync(f) && statSync(f).isFile();
  } catch {
    return false;
  }
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(
      'Shipyard secrets guard (a Claude Code hook, not run by hand).\n' +
        'Reads a planned tool call as JSON on stdin. Prints a deny decision if it would expose your keys,\n' +
        'otherwise prints nothing. Exit code is 0 (when Cursor runs it, a deny also exits 2).\n',
    );
    return;
  }
  // Owner opt-out: SHIPYARD_GUARD=off, or a file named guard.off in ~/.shipyard, switches the guard off.
  if (guardOff(process.env)) return;
  try {
    const text = await readStdin();
    const input = JSON.parse(text);
    if (isClaudeShaped(input)) {
      const result = evaluate(input);
      if (result.deny) out(denyOutput(result.reason));
      else await keepEnvWritesOutOfGit(input);
      return;
    }
    // Not Claude Code's shape (for example Cursor running this hook from an imported Claude plugin).
    // The adapter reads other agents' tool calls. If it cannot load, the old check still runs.
    let adapter = null;
    try {
      adapter = await import('./agents/guard-input.mjs');
    } catch {
      adapter = null;
    }
    try {
      adapter?.logShape(input, process.env, 'claude-hook');
    } catch {
      // The debug log never matters for the decision.
    }
    const result = adapter ? adapter.decide(input, process.env, 'claude-hook') : evaluate(input);
    if (!result.deny && adapter) {
      for (const c of adapter.normalizeInput(input).calls ?? []) await keepEnvWritesOutOfGit(c);
    }
    if (result.deny) {
      out(denyOutput(result.reason));
      if (adapter?.looksLikeCursor(input)) {
        process.stderr.write(`${result.reason}\n`);
        process.exitCode = 2;
      }
    }
  } catch {
    // Fail open: a bug in the guard must never block the session.
  }
}

// Compare real paths: Node gives import.meta.url with symlinks resolved, argv[1] as typed.
// Through a symlinked plugin folder the two differ, and a guard that silently does
// nothing is worse than none. So if the check cannot say yes, still run when the
// file we were started as is named guard-secrets.mjs (fail safe, not fail silent).
function startedAsGuard() {
  if (!process.argv[1]) return false;
  try {
    if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) return true;
  } catch {
    // fall through to the name check
  }
  return baseName(process.argv[1]) === 'guard-secrets.mjs';
}

if (startedAsGuard()) {
  main().catch(() => {});
}
