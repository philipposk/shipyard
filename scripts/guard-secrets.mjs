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
import { existsSync, opendirSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PLUGIN_SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url))).replace(/\\/g, '/');

// Names the exact commands, so the agent does not have to guess its way around the block.
export const REASON =
  'Shipyard keeps your keys out of the chat, so this did not run: it could show key values. What works instead: ' +
  `save a key with  printf '%s' "$VALUE" | node "${PLUGIN_SCRIPTS}/env-set.mjs" NAME --file .env.local  ` +
  `(Shipyard's own keys: secrets-set.mjs in the same folder); see which names are set with  node "${PLUGIN_SCRIPTS}/env-set.mjs" --list --file .env.local ; ` +
  'use the keys without showing them with  node --env-file=.env.local script.mjs  or  set -a; source .env.local; set +a ; ls, cp .env.example .env.local, git check-ignore and writing with >> all work.';

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Tools besides Bash that run a command line. Any other tool's `command` argument is read the same way.
const SHELL_TOOLS = new Set(['Monitor', 'PowerShell', 'BashOutput']);
const SHELL_KEYS = ['command', 'cmd', 'script'];
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);

const norm = (p) => String(p).replace(/\\/g, '/');
/** Without the slashes at the end. A loop, because a pattern takes seconds on a very long run of slashes. */
const noEndSlash = (s) => {
  let n = s.length;
  while (n > 0 && s[n - 1] === '/') n--;
  return n === s.length ? s : s.slice(0, n);
};
const baseName = (p) => {
  const s = noEndSlash(norm(p));
  return s.slice(s.lastIndexOf('/') + 1);
};
const BACKUPS_REASON =
  'Backups hold your users\' personal data, so Shipyard keeps them out of the chat. You can list the folders and delete old ones. To restore, a script on your computer reads them without printing them.';
const isExampleName = (s) => /\.(example|sample|template)$/i.test(s.replace(/[^A-Za-z0-9]+$/, ''));

/** secrets.env (and backups of it), .env, .env.local, .env.production, .envrc, .dev.vars ... but not .env.example. */
export function isSensitiveName(name) {
  const n = String(name).toLowerCase();
  if (n.startsWith('secrets.env')) return true;
  if (n === '.env' || n === '.envrc') return true;
  if (n === '.dev.vars' || n.startsWith('.dev.vars.')) return !isExampleName(n); // Cloudflare's .env
  if (n.startsWith('.env.')) return !isExampleName(n);
  return false;
}

// ".env" or ".env.something" as a whole name inside free text (a command or a glob).
// "process.env.X" and "foo.env" do not match. Any case: the usual Mac and Windows disks open .ENV as .env.
const ENV_NAME = /(?<![A-Za-z0-9_-])\.(?:env(?:rc)?|dev\.vars)(?:\.[A-Za-z0-9_.*?[\]{},-]*)?(?![A-Za-z0-9_-])/gi;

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
  const a = noEndSlash(expandHome(p));
  return a === dir || a.startsWith(`${dir}/`);
};

// ---------- backups (users' personal data) ----------

const BACKUPS_NAME = /(^|\/)\.shipyard\/+backups(\/|$)/;

/** Is this path (or a `--flag=path` word) the backups folder or something inside it? */
function inBackups(text, env) {
  const home = shipyardHome(env);
  const backups = `${home}/backups`;
  const check = (x) => {
    const p = noEndSlash(path.posix.normalize(expandHome(norm(x).replace(/^file:\/\//i, '').replace(/^\$\{?HOME\}?(?=\/|$)/, '~'))));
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
  return [...roots].map((r) => noEndSlash(r));
}

// ---------- reading a shell command ----------

/**
 * Split a shell command into simple commands. Not a full shell parser, just
 * enough to see which program runs and what it is given. Each segment:
 *   { words: [unquoted words], unsafe: true if it has a redirect or $( ) / backticks,
 *     opens, closes: how many ( ) or $( ) start and end just before it,
 *     sep: what ended it ('|' = its output goes to the next one), sub: it starts a $( ), literals: word numbers with a single-quoted $ }
 * Text after a `#` is a comment: it is left out, and kept in `segments.comments`.
 * `$(...)` and backticks start a new segment for what runs inside them.
 */
export function splitCommand(cmd) {
  const segments = [];
  let words = [];
  let word = '';
  let hasWord = false;
  let unsafe = false;
  let literal = false; // the word has a $ inside single quotes, so nothing is filled in there
  let literals = new Set();
  let sub = false; // this segment starts a $( ) or backtick
  let opens = 0;
  let closes = 0;
  let depth = 0;
  let tick = false;
  const open = () => opens++;
  const close = () => {
    if (opens > 0) opens--;
    else if (closes < depth) closes++;
  };
  segments.comments = '';

  const endWord = () => {
    if (hasWord) {
      if (literal) literals.add(words.length);
      words.push(word);
    }
    word = '';
    hasWord = false;
    literal = false;
  };
  const endSegment = (sep = '') => {
    endWord();
    if (words.length > 0 || unsafe) {
      segments.push({ words, unsafe, sep, sub, literals, opens, closes });
      depth += opens - closes;
      opens = 0;
      closes = 0;
      sub = false;
    }
    words = [];
    unsafe = false;
    literals = new Set();
  };

  const s = String(cmd);
  let quote = null; // ' or "
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else {
        if (c === '$') literal = true;
        word += c;
      }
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
        sub = true;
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
      sub = true;
      if (c === '`' && tick) close();
      else open();
      if (c === '`') tick = !tick;
    } else if (c === '#' && !hasWord && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      const end = s.indexOf('\n', i);
      segments.comments += `${s.slice(i, end === -1 ? s.length : end)}\n`;
      i = (end === -1 ? s.length : end) - 1;
    } else if (c === '<' || c === '>') {
      unsafe = true;
      endWord();
      words.push(c);
    } else if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) {
      word += c; // part of a redirect like 2>&1 or &>file
      hasWord = true;
    } else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')') {
      endSegment(c === '|' && s[i + 1] !== '|' && s[i - 1] !== '|' ? '|' : '');
      if (c === '(') open();
      else if (c === ')') close();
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

const WRAPPERS = new Set(['sudo', 'doas', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'caffeinate', 'timeout', 'gtimeout', 'watch', 'xargs', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '}']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Flags of a wrapper that take the next word, so that word is not mistaken for the program.
const WRAPPER_VALUE_FLAGS = {
  sudo: /^-[ugpCThRDU]$/, doas: /^-[uC]$/, nice: /^-n$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/, caffeinate: /^-[tw]$/, exec: /^-a$/,
  timeout: /^-[ks]$/, gtimeout: /^-[ks]$/, watch: /^-n$/, xargs: /^-[nPILdsaEJR]$/, env: /^-[uCS]$/,
};

/**
 * The program a segment runs, plus its arguments. Skips VAR=x prefixes and wrappers with their flags:
 * `sudo -E env`, `timeout 5 env`, `env X=1 cat f` and `xargs cat` run env, env, cat and cat.
 * `at` is the word number of the program, `via` the wrappers it was reached through.
 */
function programOf(words) {
  let i = 0;
  const via = [];
  while (i < words.length) {
    if (ASSIGNMENT.test(words[i])) {
      i++;
      continue;
    }
    const w = WRAPPERS.has(words[i]) ? words[i] : baseName(words[i]).toLowerCase();
    let next = i + 1;
    if (w === 'env' || (WRAPPERS.has(w) && w !== 'command' && w !== 'builtin')) {
      const takes = WRAPPER_VALUE_FLAGS[w];
      while (next < words.length && (words[next].startsWith('-') || (w === 'env' && ASSIGNMENT.test(words[next])))) next += takes?.test(words[next]) ? 2 : 1;
      if ((w === 'timeout' || w === 'gtimeout') && next < words.length) next++; // the time limit
    }
    // `env` with nothing after it (or only a redirect) prints everything: that is the program itself.
    if (w === 'env' ? next >= words.length || /^[<>&\d]/.test(words[next]) : !WRAPPERS.has(w)) break;
    via.push(w);
    i = next;
  }
  if (i >= words.length) return { name: via.includes('xargs') ? 'echo' : '', args: [], at: i, via };
  const name = baseName(words[i]).toLowerCase().replace(/\.(exe|cmd)$/, '');
  return { name, args: words.slice(i + 1), at: i, via };
}

/** Is this `node <one of Shipyard's own scripts>`? They handle keys themselves and print no values. */
function isPluginScript(prog, env) {
  const script = prog.args[0];
  if (prog.name !== 'node' || !script || script.startsWith('-') || script.includes('\0')) return false;
  const target = expandHome(script);
  if (target.split('/').includes('..')) return false;
  const lower = process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x;
  return pluginRoots(env).some((root) => lower(target).startsWith(`${lower(root)}/scripts/`) && target.endsWith('.mjs'));
}

/** A lone node/npm/npx command that Shipyard trusts to handle keys itself. */
function isTrustedInvocation(segments, env) {
  if (segments.length !== 1 || segments[0].unsafe) return false;
  const { words } = segments[0];
  const first = words[0] ?? '';
  const prog = baseName(first).toLowerCase().replace(/\.(exe|cmd)$/, '');
  if (prog === 'node') return isPluginScript({ name: 'node', args: words.slice(1) }, env);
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

// Programs that only look at a keys file's name or size, make it, or delete it, never its contents.
const NAME_ONLY = new Set(['ls', 'stat', 'test', '[', '[[', 'rm', 'chmod', 'dir', 'touch', 'wc', 'du', 'basename', 'dirname', 'realpath', 'readlink', 'new-item', 'test-path', 'remove-item']);
const NAME_ONLY_GIT = new Set(['check-ignore', 'ls-files', 'rm', 'status', 'mv', 'reset']);
const gitSub = (args) => args.find((a, k) => !a.startsWith('-') && args[k - 1] !== '-C' && args[k - 1] !== '-c');
// Flags that make git show the lines themselves, also next to --stat or --name-only.
const GIT_SHOWS_LINES = /^-([pumWGSL]|U\d*)|^--(patch|cc|unified|word-diff|color-words|binary|function-context|remerge-diff|diff-merges|pickaxe)/;
function onlyTouchesName({ name, args }) {
  if (NAME_ONLY.has(name)) return !args.some((a) => a.startsWith('--files0-from'));
  if (name !== 'git') return false;
  const sub = gitSub(args);
  if (NAME_ONLY_GIT.has(sub)) return !args.some((a) => (sub === 'status' && /^-(v|vv)$|^--verbose$/.test(a)) || a.startsWith('--pathspec-from-file'));
  const own = args.slice(args.indexOf(sub) + 1);
  const showsLines = own.some((a) => GIT_SHOWS_LINES.test(a) || (sub === 'log' && a.startsWith('-c')));
  if (sub === 'diff') return !showsLines && own.some((a) => /^--(name-only|name-status|stat|quiet)$/.test(a));
  return sub === 'log' && !showsLines;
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
  /(^|\/)\.aws\/credentials$/i, // AWS CLI
  /(^|\/)\.pgpass$/i, // psql
  /(^|\/)gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/.*)$/i, // Google Cloud CLI
  /(^|\/)\.docker\/config\.json$/i, // Docker
];

/** Does this path (or a word in a command) name a CLI token file? */
export function isTokenFile(p) {
  const s = noEndSlash(norm(p).replace(/^file:\/\//i, ''));
  if (TOKEN_FILES.some((re) => re.test(s))) return true;
  // npm's login is in the home folder. An app's own .npmrc holds settings.
  return expandHome(s.replace(/^\$\{?HOME\}?(?=\/)/, '~')).toLowerCase() === `${norm(os.homedir())}/.npmrc`.toLowerCase();
}

// Inline scripts that print the whole environment: node -p process.env, python3 -c "print(os.environ)".
// Reading one named value (process.env.X, os.environ['X'], os.environ.get) or only the names is fine.
const INLINE_FLAGS = { node: ['-e', '-p', '--eval', '--print', '-pe'], bun: ['-e', '-p', '--eval', '--print'], deno: ['eval'], python: ['-c'], python3: ['-c'], ruby: ['-e'], perl: ['-e', '-E'] };
const WHOLE_ENV = {
  js: /(?<!Object\.keys\(\s*)\b(process\.env|Bun\.env)\b(?!\s*(\.|\[|\?\.))|\bDeno\.env\.toObject\(\)/,
  python: /(?<!keys\(\s*|\benv\s*=\s*)\bos\.environ\b(?!\s*(\.|\[))|\bos\.environ\.(items|copy|values)\b/,
  ruby: /\bENV\b(?!\s*(\[|\.fetch|\.key\?|\.keys))/,
  perl: /%ENV\b/,
};
// One named key printed: console.log(process.env.OPENAI_API_KEY). Its length, or whether it is there, is fine.
const PRINTS_NAMED_KEY = /(?:console\.(?:log|error|info|warn|dir)|process\.stdout\.write|\bprint|\bputs|\bp|JSON\.stringify)\s*\(?\s*(?:process\.env(?:\.|\[\s*['"])|Bun\.env\.|os\.environ\[\s*['"]|os\.(?:environ\.get|getenv)\(\s*['"]|ENV\[\s*['"]|\$ENV\{)(\w+)['"\])}]*\s*(?:[),;]|$)/g;
const printsNamedKey = (code) => [...code.matchAll(PRINTS_NAMED_KEY)].some((m) => isKeyVariable(m[1]));
const isKeyVariable = (name) => /(^|_)(\w*KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS)S?(_|$)/i.test(name) && !/^(NEXT_PUBLIC|VITE|EXPO_PUBLIC|PUBLIC)_|PUBLISHABLE|(^|_)MONKEY/i.test(name);

const TOKEN_MENTION = /\.config\/(gh\/hosts\.ya?ml|stripe\/config\.toml)|\.netrc\b|com\.vercel\.cli|\.supabase\/access-token|\.aws\/credentials|\.pgpass|\.shipyard\b/;
function inlineScriptPrintsEnv({ name: program, args }) {
  const name = /^python/.test(program) ? 'python' : program === 'tsx' ? 'node' : program;
  const flags = INLINE_FLAGS[name];
  if (!flags) return false;
  const kind = name === 'node' || name === 'bun' || name === 'deno' ? 'js' : name.startsWith('python') ? 'python' : name;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const joined = flags.find((f) => f.startsWith('-') && a.startsWith(f) && a.length > f.length && f.length === 2);
    const code = flags.includes(a) ? args[k + 1] : joined ? a.slice(2) : null;
    if (typeof code === 'string' && (WHOLE_ENV[kind].test(code) || printsNamedKey(code))) return true;
    if (typeof code === 'string' && /^-(p|pe|-print)/.test(a) && isKeyVariable(/^\s*process\.env\.(\w+)\s*;?\s*$/.exec(code)?.[1] ?? '')) return true;
  }
  return false;
}

function printsEnvironment(prog, segmentWords) {
  let { name, args } = prog;
  // `npx supabase ...`, `pnpm dlx stripe ...`, `npm exec printenv`: look at the tool being run.
  for (let n = 0; n < 3; n++) {
    const manager = ['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['dlx', 'exec', 'x'].includes(args[0]);
    // `dotenv -e .env.local -- printenv` loads the keys, then runs what follows.
    const loader = name === 'dotenv' || name === 'dotenv-cli' || name === 'dotenvx';
    if (!manager && !loader && !['npx', 'pnpx', 'bunx'].includes(name)) break;
    let rest = manager ? args.slice(1) : args;
    if (loader) {
      if (rest[0] === 'run') rest = rest.slice(1);
      while (rest.length && rest[0].startsWith('-')) rest = rest.slice(/^-[efcvp]$/.test(rest[0]) ? 2 : 1);
    }
    const k = rest.findIndex((a) => !a.startsWith('-'));
    if (k !== -1) {
      name = baseName(rest[k]).replace(/@[^/]*$/, '').toLowerCase();
      args = rest.slice(k + 1);
    } else break;
  }
  if (name === 'printenv') return true;
  // PowerShell's list of variables: gci env:, Get-ChildItem Env:, dir env:*
  if (['gci', 'get-childitem', 'dir', 'ls', 'get-item', 'gi'].includes(name) && args.some((a) => /^env:[\\/]?\*?$/i.test(a))) return true;
  // The finished compose file has every value filled in. And a shell in a container prints that container's keys.
  if (name === 'docker' || name === 'docker-compose' || name === 'podman') {
    const compose = name === 'docker-compose' || args.includes('compose');
    if (compose && args.includes('config') && !args.some((a) => /^(-q|--quiet|--services|--volumes|--images|--profiles|--no-interpolate|--hash)/.test(a))) return true;
    if (args.some((a) => a === 'exec' || a === 'run') && /^(env|printenv)$/.test(args.at(-1) ?? '')) return true;
  }
  if (name === 'jq' && args.some((a) => /(^|[^.\w"$])env(?!\s*\.|\w)|\$ENV(?!\s*\.|\w)/.test(a) && !/^[\w./-]+\.\w+$/.test(a))) return true;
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
  return dir !== null && dir !== home && home.startsWith(`${noEndSlash(dir)}/`);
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

// Flags of each search program that take the next word, so what is left are the pattern and the folders.
const SEARCH_VALUE_FLAGS = {
  grep: { short: 'efmABCdD', long: /^--(regexp|file|max-count|after-context|before-context|include|exclude|exclude-dir|exclude-from|directories|devices|label|binary-files)$/ },
  rg: { short: 'gefmABCjtTMErd', long: /^--(glob|iglob|regexp|file|max-count|after-context|before-context|context|threads|type|type-not|type-add|max-columns|encoding|replace|max-depth|sort|sortr|ignore-file|color|colors|max-filesize|engine)$/ },
  ag: { short: 'ABCGgmp', long: /^--(ignore|ignore-dir|after|before|context|file-search-regex|max-count|path-to-ignore|depth|pager)$/ },
};

/** The words of a search command that are neither flags nor flag values, and which of them is the pattern (null = given by -e or -f). */
function searchOperands(prog) {
  const f = SEARCH_VALUE_FLAGS[GREP_NAMES.has(prog.name) ? 'grep' : prog.name];
  const out = [];
  let own = false;
  let flags = true;
  for (let k = 0; k < prog.args.length; k++) {
    const a = prog.args[k];
    if (a === '>' || a === '<') {
      k++;
      continue;
    }
    if (flags && a === '--') flags = false;
    else if (flags && a.startsWith('--')) {
      if (/^--(regexp|file)(=|$)/.test(a)) own = true;
      if (f.long.test(a)) k++;
    } else if (flags && a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (!f.short.includes(a[j])) continue;
        if (a[j] === 'e' || (a[j] === 'f' && prog.name !== 'ag')) own = true;
        if (j === a.length - 1) k++;
        break;
      }
    } else if (!/^\d$/.test(a) || prog.args[k + 1] !== '>') out.push(k);
  }
  const pattern = own || prog.args.includes('--files') ? null : (out.shift() ?? null);
  return { pattern, folders: out };
}

const matchesGlob = (name, glob) => {
  try {
    return expandBraces(String(glob).slice(String(glob).lastIndexOf('/') + 1)).some((g) => globToRegex(g).test(name));
  } catch {
    return true;
  }
};

const WALK_MAX = 30_000;
const WALK_MS = 1500;

/**
 * Is there really a keys file (or a CLI login file) somewhere below this folder? Looks at names only.
 * node_modules and .git are skipped: they hold no keys of yours and are most of the files.
 * Too much to look through counts as yes. `only`: the file names the command would open ([] = all), `skip`: the ones it leaves out.
 * `follow`: the command also goes through links to other folders (grep -R, rg -L, find -L).
 */
export function keysBelow(root, { only = [], skip = [], skipDirs = [], follow = false } = {}, home = null) {
  // The whole disk: the home folder is in there somewhere, also on Windows, where `/` is not written as its parent.
  if (/^(?:[A-Za-z]:)?\/*$/.test(root)) return true;
  if (home && (root === home || aboveHome(root, home))) return true;
  const hit = (dir, name) => (isSensitiveName(name) || isTokenFile(`${dir}/${name}`)) && (only.length === 0 || only.some((g) => matchesGlob(name, g))) && !skip.some((g) => matchesGlob(name, g));
  try {
    if (!statSync(root).isDirectory()) return hit(noEndSlash(root).slice(0, root.lastIndexOf('/')), baseName(root));
  } catch {
    return false; // nothing there
  }
  const end = Date.now() + WALK_MS;
  let left = WALK_MAX;
  const queue = [root];
  const been = new Set(); // links can go round in circles
  while (queue.length) {
    const dir = queue.pop();
    let d;
    try {
      d = opendirSync(dir);
    } catch {
      continue; // not ours to read, so the command cannot read it either
    }
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        if (--left <= 0 || (left % 256 === 0 && Date.now() > end)) return true;
        const link = follow && e.isSymbolicLink() ? linkTarget(`${dir}/${e.name}`) : null;
        if (link) {
          if (been.has(link.path)) continue;
          been.add(link.path);
          if (link.folder && home && (link.path === home || aboveHome(link.path, home))) return true;
        }
        if (e.isDirectory() || link?.folder) {
          if (e.name !== 'node_modules' && e.name !== '.git' && !skipDirs.some((g) => matchesGlob(e.name, g))) queue.push(`${dir}/${e.name}`);
        } else if (hit(dir, e.name) || (link && (isSensitiveName(baseName(link.path)) || isTokenFile(link.path)))) return true;
      }
    } finally {
      d.closeSync();
    }
  }
  return false;
}

/** Where a link leads: { path, folder }, or null when it leads nowhere. */
function linkTarget(p) {
  try {
    return { path: norm(realpathSync(p)), folder: statSync(p).isDirectory() };
  } catch {
    return null;
  }
}

/** The values of plain variables in a command: `D=src; grep -r x $D`, `for d in src app; do ...`. Null for one that cannot be known. */
function plainVariables(segments) {
  const vars = new Map();
  if (segments.some((s) => s.words.some((w) => /^(read|eval|IFS=.*|mapfile|readarray)$/.test(w)) || (s.words[0] === 'printf' && s.words[1] === '-v'))) return vars;
  const add = (name, value) => vars.set(name, /[$`*?[{~:]/.test(value) || vars.get(name) === null ? null : [...(vars.get(name) ?? []), value]);
  for (const { words } of segments) {
    if (words[0] === 'for' && words[2] === 'in') for (const v of words.slice(3)) add(words[1], v);
    for (const w of words) {
      const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(w);
      if (m) add(m[1], m[2]);
    }
  }
  return vars;
}

/**
 * Would this search command print lines from a keys file? Looks at the folders it really names.
 * `been`: every folder the shell may have been in, for a `cd` that did not happen or did not last.
 */
function searchesKeysFiles(prog, here, home, { been = [], vars = new Map() } = {}) {
  const { name, args } = prog;
  let only = [];
  let skip = [];
  let skipDirs = [];
  let follow = false;
  if (GREP_NAMES.has(name)) {
    const recursive =
      args.some((a) => a === '--recursive' || a === '--dereference-recursive' || a === '--directories=recurse') ||
      clusterHas(args, 'rR', 'efmABCdD') ||
      optionValues(args, ['--directories'], ['-d']).includes('recurse');
    if (!recursive) return false;
    follow = args.includes('--dereference-recursive') || clusterHas(args, 'R', 'efmABCdD');
    skip = optionValues(args, ['--exclude'], []);
    only = optionValues(args, ['--include'], []);
    skipDirs = optionValues(args, ['--exclude-dir'], []);
  } else if (name === 'rg') {
    const wide =
      args.some((a) => a === '--hidden' || a === '--unrestricted' || a === '-.' || /^--no-ignore/.test(a)) ||
      clusterHas(args, 'u.', 'egfmABCjtTMErd');
    const globs = optionValues(args, ['--glob', '--iglob'], ['-g']);
    if (!wide || args.includes('--files')) return false;
    follow = args.includes('--follow') || clusterHas(args, 'L', 'egfmABCjtTMErd');
    skip = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
    only = globs.filter((g) => !g.startsWith('!'));
    if (optionValues(args, ['--type'], ['-t']).length > 0) return false; // no file type covers .env
  } else if (name === 'ag') {
    const wide = args.some((a) => a === '--unrestricted' || a === '--hidden') || clusterHas(args, 'u', 'ABCGgmpQ');
    if (!wide) return false;
    follow = args.includes('--follow') || clusterHas(args, 'f', 'ABCGgmpQ');
    skip = optionValues(args, ['--ignore'], []);
  } else {
    return name === 'git' && gitSub(args) === 'grep' && args.includes('--no-exclude-standard');
  }
  if (printsNoLines(prog)) return false;
  const folders = searchOperands(prog).folders.map((k) => args[k]);
  const named = (folders.length ? folders : ['.']).flatMap((f) => {
    const m = /^\$\{?([A-Za-z_]\w*)\}?(?=\/|$)/.exec(f);
    return (m && vars.get(m[1])?.map((v) => v + f.slice(m[0].length))) || [f];
  });
  return named.some((f) => {
    const dir = resolveDir(f, here, home);
    const look = (d) => keysBelow(d || '/', { only, skip, skipDirs, follow }, home);
    if (dir !== null) return existsSync(dir || '/') ? look(dir) : been.map((b) => resolveDir(f, b, home)).some((d) => d && look(d));
    if (skip.some(hidesEnvFiles)) return false;
    // A wildcard or a variable in the name, or the folder is unknown: be careful, unless only other files are opened.
    return only.length === 0 || only.some((g) => globMatchesSecret(g) || mentionsSecretFile(g) || /^\*+$/.test(g));
  });
}

/** grep -q, -c, -l: says whether or where, never a line of the file. */
function printsNoLines({ name, args }) {
  if (!GREP_NAMES.has(name) && name !== 'rg') return false;
  return args.some((a) => /^--(quiet|silent|count|files-with-matches|files-without-match)$/.test(a)) || clusterHas(args, name === 'rg' ? 'qcl' : 'qclL', SEARCH_VALUE_FLAGS[name === 'rg' ? 'rg' : 'grep'].short);
}

// Programs that take names from a list (`| xargs cat`, `| while read f`), and programs that print what a file holds.
const takesNames = (prog) => prog.via.some((v) => v === 'xargs' || v === 'while') || ['parallel', 'read', 'sh', 'bash', 'zsh'].includes(prog.name);
const PRINTERS = new Set(['cat', 'bat', 'head', 'tail', 'less', 'more', 'nl', 'tac', 'strings', 'base64', 'xxd', 'od', 'hexdump', 'sed', 'awk', 'gawk', 'cut', 'sort', 'uniq', 'jq', 'tee', 'type', 'get-content', 'gc', 'cp', 'diff', 'paste', 'column', ...['grep', 'egrep', 'fgrep', 'rg', 'ag']]);

/** Are the names this segment prints handed to a program that opens them? `cat $(ls .env*)`, `find . | xargs cat` */
function namesAreOpened(segments, k) {
  let first = k;
  while (first > 0 && !segments[first].sub && segments[first - 1].sep === '|') first--;
  if (segments[first].sub && first > 0 && PRINTERS.has(programOf(segments[first - 1].words).name)) return true;
  for (let i = k; segments[i]?.sep === '|' && segments[i + 1]; i++) {
    const next = programOf(segments[i + 1].words);
    if (!takesNames(next)) continue;
    if (next.via.includes('xargs') && (onlyTouchesName(next) || printsNoLines(next) || next.name === 'echo')) continue;
    return true;
  }
  return false;
}

/** `find . -type f -exec cat {} +`, `find . | xargs grep KEY`: does it print a keys file it would really come across? */
function findPrintsKeys(prog, segments, k, here, home) {
  const { args } = prog;
  const roots = [];
  const follow = args.includes('-L') || args.includes('-follow');
  for (const a of args) {
    if (/^-[HLP]$/.test(a)) continue;
    if (a.startsWith('-') || a === '!' || a === '(') break;
    roots.push(a);
  }
  const e = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
  const run = e === -1 ? null : programOf(args.slice(e + 1));
  const opens = (run && !onlyTouchesName(run) && !printsNoLines(run) && run.name !== 'echo') || namesAreOpened(segments, k);
  if (!opens) return false;
  const only = [];
  const skip = []; // leaving out .env files does not leave out secrets.env or a login file
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-name' && args[i] !== '-iname') continue;
    const not = args[i - 1] === '!' || args[i - 1] === '-not';
    if (not && args[i + 1] !== undefined && !args.includes('-o') && !args.includes('-or')) skip.push(args[i + 1]);
    if (!not && args[i + 1] !== undefined) only.push(args[i + 1]);
  }
  // `find -name '*'` does match names that start with a dot.
  return (roots.length ? roots : ['.']).some((r) => {
    const dir = resolveDir(r, here, home);
    return dir !== null && keysBelow(dir || '/', { only, skip, follow }, home);
  });
}

const TIP = ' There is a keys file below the folder you search: add --exclude=\'.env*\' (rg: -g \'!.env*\'), or name a folder without one, like src/.';

// Programs that open a file on the screen of the person, not in the chat.
const OPENERS = new Set(['open', 'code', 'cursor', 'xdg-open', 'subl', 'zed', 'idea', 'start', 'invoke-item']);
const COPIERS = new Set(['cp', 'mv', 'copy', 'move', 'copy-item', 'move-item', 'install']);
const TEXT_FLAGS = /^(-m|-am|-b|-t|-n|-d|--message|--body|--title|--notes|--description|--subject)$/;
// The same flags mean something else in `git diff -b` or `git show -m`.
const GIT_TEXT = new Set(['commit', 'tag', 'merge', 'stash', 'notes']);
const TEXT_FIELD = /^(body|title|message|description|name|notes|text|labels?)(\[\])?=(?!@)/;
const EXCLUDES = /^--(exclude|exclude-dir|ignore|ignore-pattern)$/;
const ENV_FILE_FLAG = /^--env-file(-if-exists)?$/;

/**
 * The words of a segment that could make it show a keys file. Words that only mention one are left out: text for echo or a
 * commit message, a search pattern, an exclude rule, a file that is only written, listed, made or loaded.
 * Everything not known to be harmless stays in.
 */
function riskyWords(segments, k, env, home, loud) {
  const { words } = segments[k];
  const prog = programOf(words);
  const { name, args, at } = prog;
  const drop = new Set();
  const own = (w) => writableEnvFile(w, home);
  const dropArgs = (test = () => true) => args.forEach((a, i) => {
    if (words[at + i] !== '<' && words[at + i] !== '>' && test(a, i)) drop.add(at + 1 + i);
  });

  words.forEach((w, i) => {
    const flag = /^(--?[A-Za-z][\w-]*)=(.*)$/s.exec(w);
    const before = words[i - 1] ?? '';
    // Written to, not read. (In `>> f` the second > is a word of its own.)
    if (before === '>' && own(w)) drop.add(i);
    // A helper's output flag: `save-key --output .env.local`, `--dest=.env.local`.
    if (i > at && (flag ? WRITE_FLAGS.has(flag[1]) && own(flag[2]) : WRITE_FLAGS.has(before) && own(w) && !(name === 'grep' && before === '-o'))) drop.add(i);
    // The program loads the keys: `node --env-file=.env.local`, `docker compose --env-file .env.local up`.
    if (flag ? ENV_FILE_FLAG.test(flag[1]) && own(flag[2]) : ENV_FILE_FLAG.test(before) && own(w)) drop.add(i);
    // Left out of a search, a copy or an archive.
    if (flag ? EXCLUDES.test(flag[1]) || (/^--i?glob$/.test(flag[1]) && flag[2].startsWith('!')) : EXCLUDES.test(before)) drop.add(i);
    if (/^-g!/.test(w) || (/^(-g|--i?glob)$/.test(before) && w.startsWith('!'))) drop.add(i);
  });

  if (['git', 'gh', 'glab'].includes(name)) {
    const text = name !== 'git' || GIT_TEXT.has(gitSub(args));
    args.forEach((a, i) => {
      const flag = /^(--[a-z-]+)=/.exec(a);
      const before = args[i - 1] ?? '';
      if ((text && (TEXT_FLAGS.test(before) || (flag && TEXT_FLAGS.test(flag[1])))) || (/^(-f|-F|--field|--raw-field)$/.test(before) && TEXT_FIELD.test(a))) drop.add(at + 1 + i);
      if (name === 'git' && /^:([!^]|\(exclude\))/.test(a)) drop.add(at + 1 + i);
    });
    if (name === 'gh' && args[0] === 'secret' && args[1] === 'set') dropArgs(own);
  }
  if (name === 'zip') {
    const x = args.findIndex((a) => a === '-x' || a === '--exclude');
    if (x !== -1) dropArgs((a, i) => i > x);
  }

  const opened = namesAreOpened(segments, k);
  if (['echo', 'printf', 'write-output', 'write-host'].includes(name) && !opened) dropArgs();
  if ((onlyTouchesName(prog) || name === 'find') && !opened) dropArgs(); // what find runs is looked at by findPrintsKeys
  if (OPENERS.has(name) || isPluginScript(prog, env)) dropArgs((a) => !secretsEnvName(a));

  if (GREP_NAMES.has(name) || name === 'rg' || name === 'ag') {
    const { pattern } = searchOperands(prog);
    // `git ls-files | grep .env | xargs cat` picks the keys file by name (grep -v leaves it out).
    const picks = opened && !args.some((a) => a === '--invert-match') && !clusterHas(args, 'v', 'efmABCdDg');
    if (pattern !== null && !picks) drop.add(at + 1 + pattern);
    if (!picks) args.forEach((a, i) => (args[i - 1] === '-e' || args[i - 1] === '--regexp') && drop.add(at + 1 + i));
    if (printsNoLines(prog)) dropArgs();
  }
  const plain = args.map((a, i) => i).filter((i) => !args[i].startsWith('-'));
  if (name === 'jq' || name === 'sed') {
    // The first plain word is the program: `jq .env package.json`, `sed -n '/.env/p' README.md`.
    const own1 = args.some((a) => /^-(e|f)$|^--(expression|file|from-file)/.test(a));
    if (!own1 && plain.length > 0 && !/(^|[;\s/])[rRwW]\s+\S/.test(args[plain[0]])) drop.add(at + 1 + plain[0]);
    // `sed -i` prints nothing: everything goes back into the file. Only its `w` command writes elsewhere.
    const inPlace = args.some((a) => /^(-[nErsuz]*i|--in-place)/.test(a));
    if (name === 'sed' && inPlace && !args.some((a) => /(^|[;{}/\d\s])w\s*[/.~\w-]*\/|\/dev\/|(^|[;{}/])w\s+\S/.test(a) && !own(a))) dropArgs(own);
  }
  // Only the names, not the values: `cut -d= -f1 .env.local`.
  const flags = args.filter((a) => a.startsWith('-')).join(' ');
  if (name === 'cut' && /^(-d=|-d) -f ?1$/.test(flags.replace(/^-d -f/, '-d -f')) && (args.includes('-d=') || args[args.indexOf('-d') + 1] === '=')) dropArgs(own);
  if ((name === 'awk' || name === 'gawk') && args[0] === '-F=' && /^\s*\{\s*print \$1;?\s*\}\s*$/.test(args[1] ?? '')) dropArgs(own);

  if (COPIERS.has(name)) {
    const files = plain.filter((i) => args[i] !== '>' && args[i] !== '<');
    const dest = args[files.at(-1)];
    const sources = files.slice(0, -1).map((i) => args[i]);
    // Into a keys file, or into a folder under the same name: the copy is protected just like the original.
    const kept = own(dest ?? '') || /(^|\/)\.{0,2}\/?$/.test(dest ?? 'x');
    if (kept && !/\/dev\//.test(dest) && sources.every((x) => own(x) || !(mentionsSecretFile(x) || globMatchesSecret(x)))) dropArgs();
  }
  // Loads the keys into this shell and shows nothing, unless the shell repeats every line it reads.
  if ((name === 'source' || name === '.') && !loud) dropArgs(own);
  if (/^(dotenv|dotenv-cli|dotenvx)$/.test(name) || (['npx', 'pnpm', 'bunx'].includes(name) && args.some((a) => /^(dotenv|dotenv-cli|dotenvx)(@|$)/.test(a)))) {
    dropArgs((a, i) => own(/^-[ef].+/.test(a) ? a.slice(2) : a) && /^-[ef]/.test(/^-[ef].+/.test(a) ? a : (args[i - 1] ?? '')));
  }
  // Checked by printsEnvironment: it has to name a protected file.
  if (words.some((w, i) => w === 'env' && words[i + 1] === 'pull')) dropArgs(own);
  // `... | tee -a .env.local > /dev/null`: tee also repeats what it writes, so its output has to be thrown away.
  if (name === 'tee' && words.some((w, i) => w === '/dev/null' && words[i - 1] === '>')) {
    const end = args.findIndex((a) => a === '>' || a === '<');
    dropArgs((a, i) => i < end && own(a));
  }
  return words.filter((w, i) => !drop.has(i));
}

const secretsEnvName = (w) => /secrets\.env/i.test(w);

// Programs that run what they are given on stdin, so a heredoc for them is a script and not text.
const RUNS_STDIN = /^(|<|\$.*|sh|bash|zsh|dash|ksh|fish|done|osascript|pwsh|powershell|ssh|docker|podman|eval|source|\.|psql|make|at|crontab)$/;
const READS_CODE = /^(node|bun|deno|tsx|python[\d.]*|ruby|perl|php)$/;

/**
 * The command without the text of its heredocs: a README or a commit message that talks about .env.local reads nothing.
 * The text stays when a shell runs it (`bash <<EOF`), when the shell fills in $( ) inside it, or when the file it
 * goes into is used again in the same command.
 */
export function withoutHeredocText(command, code = []) {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const m = /(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))/.exec(line);
    if (!m || /^\s*#/.test(line) || /\(\(/.test(line)) continue;
    const mark = m[2] ?? m[3] ?? m[4];
    const end = lines.findIndex((l, j) => j > i && (m[1] ? l.replace(/^\t+/, '') : l) === mark);
    if (end === -1) continue;
    const body = lines.slice(i + 1, end).join('\n');
    const quoted = m[2] !== undefined || m[3] !== undefined || m[0].includes('\\');
    const segs = splitCommand(line);
    const target = segs.flatMap((s) => s.words.filter((w, n) => s.words[n - 1] === '>' || (n > 0 && baseName(s.words[0]) === 'tee'))).map((w) => baseName(w)).find((w) => w && w !== 'null' && !/^[-<>]/.test(w));
    const rest = `${lines.slice(0, i).join('\n')}\n${lines.slice(end + 1).join('\n')}`;
    const script = segs.some((s) => {
      const p = programOf(s.words);
      return RUNS_STDIN.test(p.name) || p.via.includes('xargs');
    });
    const lang = segs.map((s) => programOf(s.words)).find((p) => READS_CODE.test(p.name));
    if (lang && !script) code.push([lang.name, body]);
    else if (script || (!quoted && /\$\(|`/.test(body)) || (target && rest.includes(target)) || /\|\s*$/.test(line)) out.push(body);
    i = end;
    out.push(mark);
  }
  return out.join('\n');
}

/** `bash -lc "..."`, `eval "..."`, `watch "..."`: the command lines inside a command, and the word numbers they came from. */
function innerCommands(prog) {
  const { name, args, at } = prog;
  const num = (i) => at + 1 + i;
  if (/^(sh|bash|zsh|dash|ksh|fish|su|pwsh|powershell)$/.test(name)) {
    const c = args.findIndex((a) => /^-[a-z]*c$/i.test(a) || /^-command$/i.test(a));
    return c !== -1 && typeof args[c + 1] === 'string' ? [[args[c + 1], num(c + 1)]] : [];
  }
  if (name === 'eval') return [[args.join(' '), ...args.map((a, i) => num(i))]];
  return [];
}

/** echo "$OPENAI_API_KEY" on the screen. Into a pipe, a file or another command it stays out of the chat. */
function echoesKey(segments, k, raw) {
  const seg = segments[k];
  const { name, args, at } = programOf(seg.words);
  if (!['echo', 'printf', 'write-output', 'write-host'].includes(name) || seg.sub || seg.words.includes('>')) return false;
  const next = segments[k + 1]?.words ?? [];
  if (seg.sep === '|' && (next.includes('>') || !['cat', 'head', 'tail', 'less', 'more', 'tee', 'fold', 'nl'].includes(programOf(next).name))) return false;
  return args.some((a, i) => {
    if (seg.literals?.has(at + 1 + i)) return false;
    return [...a.matchAll(/\$(?:\{([A-Za-z_]\w*)(?::[-=:0-9][^}]*)?\}|env:([A-Za-z_]\w*)|([A-Za-z_]\w*))/g)].some((m) => {
      const v = m[1] ?? m[2] ?? m[3];
      // A loop variable or something this command set itself is not a stored key.
      return isKeyVariable(v) && !new RegExp(`\\b(for|read)\\s+(-\\w+\\s+)*${v}\\b|(^|[\\s;&])${v}=`).test(raw);
    });
  });
}

/** Resolve a path the way `cd` would, without touching the disk. Returns null if it cannot be known. */
function resolveDir(target, from, home) {
  let t = norm(target).replace(/\$\{?HOME\}?/g, '~');
  if (/[$`*?[{]/.test(t)) return home && reachesHome(t, home, from) === 'at' ? home : null;
  t = expandHome(t);
  const absolute = t.startsWith('/') || /^[A-Za-z]:\//.test(t);
  if (!absolute && !from) return null;
  return noEndSlash(path.posix.normalize(absolute ? t : `${from}/${t}`));
}

/**
 * Returns false (fine), true (deny), or a string (deny, with a more specific reason).
 * `cwd` is the folder the shell is in when the command starts (Claude Code sends it).
 */
function bashDenies(command, env, cwd, depth = 0) {
  const whole = String(command);
  if (depth === 0 && setsSwitch(splitCommand(whole))) return true;
  const code = [];
  const raw = withoutHeredocText(whole, code);
  if (code.some(([name, text]) => mentionsSecretFile(text) || inlineScriptPrintsEnv({ name, args: [INLINE_FLAGS[name.replace(/[\d.]+$/, '')]?.[0] ?? '-e', text] }) || /['"`](printenv|env)['"`]/.test(text) || TOKEN_MENTION.test(text))) return true;
  if (/\/proc\/[^\s'"]*\/environ/.test(raw)) return true;

  const segments = splitCommand(raw);
  // One plain `node <plugin script>` / `npm run` / `npx next` is trusted: those handle keys
  // themselves and print no values. Anything chained or redirected is not.
  if (isTrustedInvocation(segments, env)) return false;
  // `set -x` and `bash -x` repeat every line, with the values filled in.
  const loud = /\bset\s+-[a-z]*[xv]|\bset\s+-o\s+(xtrace|verbose)|\b(ba|z|da|k)?sh\s+-[a-z]*[xv]/.test(raw);
  const home = shipyardHome(env);
  const insideHome = (d) => d !== null && (d === home || d.startsWith(`${home}/`) || /(^|\/)\.shipyard(\/|$)/.test(d));

  // The Bash tool keeps its folder between calls, and `cd` changes it inside one command.
  // While the shell is in ~/.shipyard, only folder-level commands are fine: `cat *` would show secrets.env.
  let here = cwd ? resolveDir(cwd, null, home) : null;

  let seen = 0;
  const vars = plainVariables(segments);
  const been = here === null ? [] : [here]; // folders the shell was in before a `cd`
  const outer = []; // a `cd` inside ( ) or $( ) ends with it. A `case` has loose ) signs, so there the last folder stays.
  const scoped = !segments.some((s) => s.words.includes('case'));
  for (let k = 0; k < segments.length; k++) {
    const seg = segments[k];
    if (scoped) {
      for (let n = seg.closes; n > 0; n--) here = outer.pop();
      for (let n = seg.opens; n > 0; n--) outer.push(here);
    }
    const prog = programOf(seg.words);
    if (printsEnvironment(prog, seg.words) || echoesKey(segments, k, raw)) return true;
    const inner = depth < 4 ? innerCommands(prog) : [];
    for (const [text] of inner) {
      const verdict = bashDenies(text, env, here, depth + 1);
      if (verdict) return verdict;
    }
    const insideNumbers = new Set(inner.flatMap(([, ...n]) => n));
    seen += seg.words.reduce((n, w) => n + countNames(w), 0);
    const risky = insideNumbers.size ? seg.words.filter((w, i) => !insideNumbers.has(i)) : riskyWords(segments, k, env, home, loud);
    // A CLI login file, named whole or relative to the folder the shell is in (`cd ~/.config/gh && cat hosts.yml`).
    if (!onlyTouchesName(prog) && risky.some((w) => isTokenFile(expandHome(w)) || (here !== null && !w.startsWith('-') && isTokenFile(resolveDir(w, here, home) ?? '')))) return true;

    if (prog.name === 'cd' || prog.name === 'pushd') {
      const target = prog.args.find((a) => !a.startsWith('-') || a === '-');
      const next = target === undefined ? norm(os.homedir()) : resolveDir(target, here, home);
      here = target === '-' ? here : next;
      if (here !== null) been.push(here);
      continue;
    }

    if (harmsKeysFile(prog, here, home)) return true;
    if (insideHome(here) && !DIR_OK.has(prog.name)) return true;

    // Backups hold users' personal data: no program that could print or copy them may be pointed at that folder.
    if (!BACKUP_OK.has(prog.name) && !isNodeScriptRun(prog, env) && seg.words.some((w) => inBackups(w, env))) return BACKUPS_REASON;

    // The whole keys folder, or a wildcard inside it, would show secrets.env.
    const pointsAtFolder = seg.words.some((w) => {
      const x = noEndSlash(expandHome(w));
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
      const hit = risky.some((w) => !/^(\[|\[\[|\]|\]\]|\{|\})$/.test(w) && globMatchesSecret(w, inShipyard || insideHome(resolveDir(w.slice(0, w.lastIndexOf('/') + 1) || '.', here, home))));
      if (hit) return true;
    }

    // `find . -type f -exec cat {} +` (or `| xargs cat`) opens the keys files it comes across.
    if (prog.name === 'find' && findPrintsKeys(prog, segments, k, here, home)) return true;

    // Recursive searches ignore .gitignore and walk straight into .env files.
    if (searchesKeysFiles(prog, here, home, { been, vars })) return REASON + TIP;

    if (risky.some(mentionsSecretFile)) return true;
  }

  // Every name of a keys file has to be in a word looked at above. One the splitter could not see is refused.
  return countNames(raw) - countNames(segments.comments) > seen;
}

/** How many times a text names a keys file. */
function countNames(t) {
  const s = norm(t);
  return [...s.matchAll(ENV_NAME)].filter((m) => !isExampleName(m[0])).length + (s.match(/secrets\.env/gi)?.length ?? 0);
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
  if (paths.some((p) => /guard\.off$/i.test(noEndSlash(norm(p))))) return true;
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
const MCP_SKIP_KEYS = /^(content|contents|text|\w*_?text|body|data|html|markdown\w*|new_?str(ing)?|old_?str(ing)?|new_?text|old_?text|new_source|message|description|title|subject|summary|prompt|question|comment|note|notes|instructions)$/i;
// A question for a docs search, or a line of SQL: a sentence is only words. A bare file name there still counts.
const MCP_PROSE_KEYS = /^(query|q|search|search_?query|libraryName|topic|sql|statement)$/i;
// Tools that only write a file, by name: their `path` is a destination.
const MCP_WRITERS = /(^|_)(write|create|save|put|append)(_?(to|text|new))?_?(file|contents?)?$/i;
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
function mcpValueDenies(key, value, env, cwd, home, writer = false) {
  const v = value.slice(0, 20_000);
  const p = norm(v).replace(/^file:\/\//i, '').replace(/^\$\{?HOME\}?(?=\/|$)/, '~');
  if (isTokenFile(p)) return true;
  // A destination an MCP tool writes to (OpenAI's key setup asks for {targetPath: ".env.local"}): an app's own
  // .env file is fine there, just as the Write tool may create one. Reading it stays blocked.
  if ((MCP_DEST_KEYS.test(key) || (writer && /^(file_?)?path$|^file(name)?$/i.test(key))) && writableEnvFile(p, home)) return false;
  if (MCP_PROSE_KEYS.test(key) && /\s/.test(v.trim())) return false;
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

function mcpDenies(toolInput, env, cwd, home, tool = '') {
  try {
    if (mcpSearchesHidden(toolInput)) return true;
    for (const [key, value] of mcpStrings(toolInput)) {
      try {
        if (mcpValueDenies(key, value, env, cwd, home, MCP_WRITERS.test(tool))) return true;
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

  if (tool.startsWith('mcp__')) return mcpDenies(ti, env, cwd, home, tool) ? deny : allow;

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
 * This runs before the person approves the write; if they refuse it, one harmless ignore rule is left behind.
 * Returns, for files git already tracks (an ignore rule does not help those), { name, command that takes it out }.
 * Loaded only when needed, so the guard itself still runs from built-ins alone. Never throws.
 */
export async function keepEnvWritesOutOfGit(input) {
  const tracked = [];
  try {
    if (!mentionsSecretFile(JSON.stringify(input?.tool_input ?? {}))) return tracked;
    const { envWriteTargets, ensureIgnored, untrackCommand } = await import('./lib/env-write.mjs');
    for (const file of envWriteTargets(input, splitCommand, programOf)) {
      if (ensureIgnored(file).tracked) tracked.push({ name: baseName(file), command: untrackCommand(file, input.cwd) });
    }
  } catch {
    // never block or break the call
  }
  return tracked;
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
      else {
        const tracked = await keepEnvWritesOutOfGit(input);
        if (tracked.length > 0) out(JSON.stringify({ systemMessage: `${tracked.map((t) => t.name).join(', ')} is already in git, so the key would go into the next commit. Take it out first: ${tracked.map((t) => t.command).join('; ')}` }));
      }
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
