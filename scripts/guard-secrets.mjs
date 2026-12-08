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
import { existsSync, realpathSync, lstatSync, readdirSync, statSync } from 'node:fs';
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
// .env.example, .env.sample, .env.template (and .env-example, .env_sample ...): made to be read and shared.
const isExampleName = (s) => /[._-](example|sample|template)$/i.test(s.replace(/[^A-Za-z0-9]+$/, ''));

/**
 * secrets.env (and backups of it), .env, .env.local, .env.production ... but not .env.example.
 * direnv's .envrc (and .envrc.local ...) holds keys just as often: it counts too, and so do copies kept under a
 * name like .env-backup, .env_old or .env-prod. Any case: on macOS and Windows .ENV is the same file as .env.
 */
export function isSensitiveName(name) {
  const n = String(name).toLowerCase();
  if (n.startsWith('secrets.env')) return true;
  if (n === '.env' || n === '.envrc') return true;
  if (/^\.env(rc)?[._-]/.test(n)) return !isExampleName(n);
  return false;
}

// ".env", ".envrc", or one of them followed by ".", "-" or "_" and more (".env.local", ".env-backup", ".env_old"), as a
// whole name inside free text (a command or a glob), in any case (".ENV"). "process.env.X", ".environment" and "foo.env"
// do not match.
const ENV_NAME = /(?<![A-Za-z0-9_-])\.env(?:rc)?(?:[._-][A-Za-z0-9_.*?[\]{},-]*)?(?![A-Za-z0-9_-])/gi;

/** Does this text name a keys file? */
export function mentionsSecretFile(text) {
  const t = norm(text);
  if (/secrets\.env/i.test(t)) return true;
  for (const m of t.matchAll(ENV_NAME)) if (!isExampleName(m[0])) return true;
  return false;
}

/**
 * Is a file of this name a keys file, wherever the guard meets it (a search walking a folder, a link, a file tool)?
 * The same names a command may not read directly: isSensitiveName, and any name that mentions one, such as the
 * copies editors and file managers leave (`.env~`, `.env copy`, `#.env#`, `old secrets.env`).
 */
export function isKeysFileName(name) {
  const n = baseName(name);
  return isSensitiveName(n) || mentionsSecretFile(n);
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

/** Where a file or folder really is, with every link on the way followed. null when it does not exist. */
function realOf(p) {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return null;
  try {
    // The system's own reading: `link/..` is the folder above where the link leads, as grep and cat see it
    // (the plain realpathSync tidies `link/..` away before it looks at the link). Windows tidies it away too.
    return norm(process.platform === 'win32' ? realpathSync(p) : realpathSync.native(p));
  } catch {
    return null;
  }
}

/** Is nothing at all at this path (not even a broken link)? */
function missing(p) {
  try {
    lstatSync(p);
    return false;
  } catch (e) {
    return e?.code === 'ENOENT' || e?.code === 'ENOTDIR';
  }
}

function isFolder(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The keys folder as Shipyard names it, and where it really is when a link leads there. */
function keysFolders(home) {
  const real = realOf(home);
  return real && real !== home ? [home, real] : [home];
}

// macOS and Windows treat File and file as one name.
const fold = process.platform === 'linux' ? (x) => x : (x) => x.toLowerCase();

/** Where a path stands to the keys folder: 'inside' (the folder itself or something in it), 'above' (a folder it sits in) or null. */
function keysPlace(p, homes) {
  if (typeof p !== 'string' || p === '') return null;
  const a = fold(p.replace(/\/+$/, '') || '/');
  if (/(^|\/)\.shipyard(\/|$)/i.test(a)) return 'inside';
  for (const h of homes) {
    const b = fold(h);
    if (a === b || a.startsWith(`${b}/`)) return 'inside';
  }
  for (const h of homes) {
    const b = fold(h);
    if (a === '/' || b.startsWith(`${a}/`)) return 'above';
  }
  return null;
}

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
 *   { words: [unquoted words], unsafe: true if it has a redirect or $( ) / backticks,
 *     raws: [each word as typed, quotes kept], sep: what ended it ('&&', '||', ';', '|', '&', '\n', '(', ')',
 *     '$(' or '`'; undefined at the end), depth: how many ( ) it sits in, glued: words typed right against a < or > }
 * `$(...)` and backticks start a new segment for what runs inside them.
 * The text of a heredoc (`cat > README.md <<'EOF' ... EOF`) becomes segments marked `heredoc: true`
 * (words to look at, not commands the shell runs) only when readHeredocs is sure it is data.
 * `heredocs: false` reads heredoc text as commands, as the guard did before it knew heredocs.
 */
export function splitCommand(cmd, { heredocs = true } = {}) {
  const segments = [];
  let words = [];
  let raws = [];
  let glued = null;
  let word = '';
  let hasWord = false;
  let wordStart = 0;
  let unsafe = false;
  let depth = 0;
  const pending = []; // heredocs started on the current line, read after its newline
  const s = String(cmd);
  let i = 0;

  const mark = () => {
    if (!hasWord) wordStart = i;
    hasWord = true;
  };
  const endWord = () => {
    if (hasWord) {
      words.push(word);
      raws.push(s.slice(wordStart, i));
    }
    word = '';
    hasWord = false;
  };
  const endSegment = (sep) => {
    endWord();
    if (words.length > 0 || unsafe) {
      const seg = { words, unsafe, raws, sep, depth };
      if (glued) seg.glued = glued;
      segments.push(seg);
    }
    words = [];
    raws = [];
    glued = null;
    unsafe = false;
  };

  let quote = null; // ' or "
  for (; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (c === '\\' && i + 1 < s.length) {
      // Inside double quotes a backslash escapes only $ ` " \ and a newline, as in bash: "C:\Users" keeps its backslash.
      if (quote === '"' && !'$`"\\\n'.includes(s[i + 1])) {
        mark();
        word += c;
        continue;
      }
      mark();
      word += s[++i];
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
        unsafe = true;
        endSegment(c === '$' ? '$(' : '`');
        if (c === '$') i++;
        unsafe = false;
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      mark();
      quote = c;
    } else if (c === '`' || (c === '$' && s[i + 1] === '(')) {
      unsafe = true;
      endSegment(c === '$' ? '$(' : '`');
      if (c === '$') {
        i++;
        depth++;
      }
    } else if (c === '<' || c === '>') {
      if (heredocs && c === '<' && s[i + 1] === '<' && s[i - 1] !== '<' && s[i + 2] !== '<') {
        const doc = heredocStart(s, i, words);
        if (doc) pending.push(doc);
      }
      unsafe = true;
      if (hasWord) (glued ??= new Set()).add(words.length);
      endWord();
      words.push(c);
      raws.push(c);
    } else if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) {
      mark();
      word += c; // part of a redirect like 2>&1 or &>file
    } else if (heredocs && c === '\n' && pending.length > 0) {
      endSegment('\n');
      i = readHeredocs(s, i + 1, pending.splice(0), segments) - 1;
    } else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')') {
      const pair = (c === '&' || c === '|') && (s[i + 1] === c || s[i - 1] === c);
      endSegment(pair ? c + c : c === '\r' ? '\n' : c);
      if (c === '(') depth++;
      else if (c === ')') depth--;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      mark();
      word += c;
    }
  }
  endSegment(undefined);
  return segments;
}

// Programs whose heredoc text is data they read, never shell commands they run. Anything else (a shell,
// sudo -s, $SHELL, make -f -, a `while read` loop, a `{ ... }` group) keeps its text read as commands.
// The interpreters, git and gh count only in the forms heredocData allows.
const HEREDOC_READERS = new Set(['cat', 'tee', 'head', 'tail', 'wc', 'sort', 'jq', 'git', 'gh', 'psql', 'python', 'python3', 'node', 'ruby', 'perl']);
// Other commands that may share the heredoc's command line (`mkdir -p docs && cat > docs/a.md <<'EOF'`).
const HEREDOC_LINE_OK = new Set([...HEREDOC_READERS, 'cd', 'mkdir', 'touch', 'echo', 'printf', 'ls', 'chmod', 'true', 'test', '[']);
// A script fed to one of these that prints the whole environment is refused, as `python3 -c` is.
const HEREDOC_SCRIPTS = { python: 'python', python3: 'python', node: 'js', ruby: 'ruby', perl: 'perl' };
// Options an interpreter may get and still read its script from the heredoc (`python3 -I -`, `node --input-type=module -`).
const STDIN_SCRIPT_FLAGS = {
  python: /^-[uBEIsSOqbRdv]+$/,
  js: /^--(input-type=(module|commonjs)|no-warnings|no-deprecation|enable-source-maps|experimental-[a-z-]+|max-old-space-size=\d+|stack-size=\d+)$/,
  ruby: /^-[wWd]+$/,
  perl: /^-[wWXTt]+$/,
};
// Script code that runs shell commands, or builds code while it runs: its text is read as commands, as it was before.
const RUNS_COMMANDS = {
  python: /\b(os\s*\.\s*(system|popen|exec\w*|spawn\w*|posix_spawn\w*)|subprocess|pty|pexpect|plumbum|create_subprocess_\w+|exec|eval|__import__|importlib)\b/,
  // require() and import() count unless given one plain name: require('child_' + 'process') is a way around.
  js: /child_process|\b(execSync|spawnSync|execFileSync|eval|Function|binding|dlopen|worker_threads|Bun\s*\.\s*(spawn|spawnSync)|Deno\s*\.\s*(run|Command))\b|\$`|\b(require|import)\s*\(\s*(?!(?<q>['"])[^'"`$\\]*\k<q>\s*\))/,
  ruby: /`|%x|\b(system|exec|spawn|fork|popen\w*|Open3|PTY|eval|instance_eval|class_eval|send|public_send|__send__|Kernel|syscall|load|require)\b/,
  perl: /`|\b(qx|system|exec|fork|eval|open|pipe|readpipe|do|require|use|syscall)\b/,
};
// git and gh commands that read a heredoc as data. Others may be an alias that runs it (`git -c alias.x='!sh' x`).
const GIT_STDIN_DATA = new Set([
  'commit', 'tag', 'notes', 'apply', 'am', 'hash-object', 'mktree', 'mktag', 'stripspace', 'interpret-trailers', 'check-ignore',
  'check-attr', 'check-mailmap', 'cat-file', 'rev-list', 'log', 'update-index', 'update-ref', 'mailinfo', 'mailsplit', 'patch-id',
]);
const GH_STDIN_DATA = new Set(['api', 'pr', 'issue', 'release', 'gist', 'repo', 'secret', 'variable', 'label', 'search', 'auth', 'project', 'ruleset']);

/** The words a heredoc's command gives its program, redirects (`< file`, `> out`, `2>&1`, `<<EOF`) left out. */
function ownerArgs(words) {
  const out = [];
  for (let j = words.findIndex((x) => !ASSIGNMENT.test(x)) + 1; j > 0 && j < words.length; j++) {
    if (words[j] !== '<' && words[j] !== '>') {
      out.push(words[j]);
      continue;
    }
    if (/^(\d+|&)$/.test(out[out.length - 1] ?? '')) out.pop(); // 2>err.txt, &>log
    while (words[j + 1] === '<' || words[j + 1] === '>') j++;
    j++; // the file, stream or end word it points at
  }
  return out;
}

/** Does an interpreter run the heredoc as its own script (`python3 - <<'EOF'`, `node <<'EOF'`), not -c code or a file? */
function scriptFromStdin(kind, args) {
  for (const a of args) {
    if (a === '-') return true; // the words after it are the script's own arguments
    if (!STDIN_SCRIPT_FLAGS[kind].test(a)) return false; // -c / -e code, -m module, a script file, or an option not known here
  }
  return true;
}

/** Does a script's text name a command that prints the environment, as a bare word or in a string (`os.system("env")`)? */
function scriptNamesEnvPrinter(body) {
  for (const seg of splitCommand(body, { heredocs: false })) {
    const { name, args } = programOf(seg.words);
    if (name === 'printenv' || (name === 'env' && args.every((a) => a.startsWith('-') || ASSIGNMENT.test(a)))) return true;
    for (let j = 0; j < seg.words.length; j++) {
      if (!/^['"]/.test(seg.raws?.[j] ?? '')) continue;
      for (const part of splitCommand(seg.words[j], { heredocs: false })) if (printsEnvironment(programOf(part.words), part.words)) return true;
    }
  }
  return false;
}

/**
 * Is a heredoc's text only data for its program? An interpreter must read it as its own script, a script that
 * neither runs commands nor names a command that prints the environment; git and gh must be one of their own
 * commands that read data.
 */
function heredocData(owner, ownerWords, body) {
  const args = ownerArgs(ownerWords);
  const kind = HEREDOC_SCRIPTS[owner];
  if (kind !== undefined) return scriptFromStdin(kind, args) && !RUNS_COMMANDS[kind].test(body) && !scriptNamesEnvPrinter(body);
  if (owner === 'git') {
    const git = gitCommand(args);
    return git !== null && GIT_STDIN_DATA.has(git.sub);
  }
  if (owner === 'gh') return GH_STDIN_DATA.has(args.find((a) => !a.startsWith('-')) ?? '');
  return true;
}

/** The first program word of a word list (VAR=x prefixes skipped, wrappers like sudo kept), as a lower-case base name. */
const firstProgram = (words) => {
  const w = words.find((x) => !ASSIGNMENT.test(x));
  return w === undefined ? '' : baseName(w).toLowerCase().replace(/\.(exe|cmd)$/, '');
};

/**
 * `<<EOF`, `<<-EOF`, `<<'EOF'`, `<< "EOF"` just started at `s[i]`.
 * Returns { delim, dash, quoted, owner } or null when the end word cannot be read, or when the `<<` may not
 * start a heredoc at all (inside `$(( ))` / `(( ))`, or after a `#` that starts a comment).
 * `owner` is the word list of the command the heredoc is fed to (filled in as it is read).
 */
function heredocStart(s, i, owner) {
  const before = s.slice(s.lastIndexOf('\n', i - 1) + 1, i);
  if (before.includes('((') || /(^|[\s;&|()])#/.test(before)) return null;
  const m = /^(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|<>()'"\\])+)/.exec(s.slice(i + 2));
  if (!m) return null;
  const raw = m[2];
  return { delim: raw.replace(/\\(.)/g, '$1').replace(/['"]/g, ''), dash: m[1] === '-', quoted: /['"\\]/.test(raw), owner };
}

/**
 * Read the heredoc texts that start at `start` (just after the newline that ends their command line).
 * Their lines become `heredoc: true` segments, and the position after the last end word is returned, only
 * when all of this holds: every command on that line is a known data reader or a harmless command, no word
 * there holds `$` or a backtick, the line does not go on to the next one (`|`, `&&`, `||`, `\`), each text
 * is fed to a known data reader (heredocData) and ends with its end word, and the shell runs nothing inside it
 * (no `$( )` or backticks in an unquoted heredoc). Otherwise `start` is returned, and the text
 * is read as commands, as before.
 */
function readHeredocs(s, start, docs, segments) {
  const lineStart = s.lastIndexOf('\n', start - 2) + 1;
  const line = s.slice(lineStart, start - 1).replace(/\r$/, '');
  if (/(\||&|\\)\s*$/.test(line)) return start;
  for (const seg of splitCommand(line)) {
    if (!HEREDOC_LINE_OK.has(firstProgram(seg.words))) return start;
    if (seg.words.some((w) => /[$`]/.test(w))) return start;
  }
  const found = [];
  let p = start;
  for (const doc of docs) {
    const owner = firstProgram(doc.owner);
    if (!HEREDOC_READERS.has(owner) || doc.owner.some((w) => /[$`]/.test(w))) return start;
    let end = -1;
    let q = p;
    while (q <= s.length) {
      const nl = s.indexOf('\n', q);
      const lineEnd = nl === -1 ? s.length : nl;
      let text = s.slice(q, lineEnd).replace(/\r$/, '');
      if (doc.dash) text = text.replace(/^\t+/, '');
      if (text === doc.delim) {
        end = q;
        q = nl === -1 ? s.length : nl + 1;
        break;
      }
      if (nl === -1) break;
      q = nl + 1;
    }
    if (end === -1) return start; // no end word: read it as before
    const body = s.slice(p, end);
    if (!doc.quoted && (body.includes('`') || body.includes('$('))) return start;
    // psql runs `\! cmd`, pipes `\o | cmd` and `\g | cmd`, and `\copy ... program 'cmd'`; backticks in a meta-command run too.
    if (owner === 'psql' && /^[ \t]*\\(.*[!|`]|copy\b.*\bprogram\b)/im.test(body)) return start;
    // `jq -f /dev/stdin` runs the heredoc as a jq program, and `env` there prints the whole environment.
    if (owner === 'jq' && doc.owner.some((w) => w === '-f' || w.startsWith('--from-file') || /^-[^-]*f/.test(w))) return start;
    // `python3 -c '...' <<EOF`, a script that shells out, `git -c alias.x='!sh' x <<EOF`: the text may run as commands.
    if (!heredocData(owner, doc.owner, body)) return start;
    const kind = HEREDOC_SCRIPTS[owner];
    // ownerAt: the segment of the command the text is fed to (`cat > x.sh <<'EOF'`), so later steps can be told apart.
    found.push({ body, owner, ownerAt: segments.findIndex((x) => x.words === doc.owner), printsEnv: kind !== undefined && scriptPrintsEnv(kind, codeOnly(body, kind)) });
    p = q;
  }
  for (const { body, owner, ownerAt, printsEnv } of found) {
    if (printsEnv) segments.push({ words: [], unsafe: true, heredoc: true, printsEnv: true, reader: owner, ownerAt });
    for (const seg of splitCommand(body)) segments.push({ ...seg, heredoc: true, reader: owner, ownerAt });
  }
  return p;
}

/**
 * A script's code without its comments and plain strings, so `os.environ` named inside a string the script
 * writes to a file is not read as the script printing the environment. f-strings and `${ }` templates keep
 * their text, since code runs inside them. Ruby and Perl lose only their '...' strings (no code runs there).
 */
function codeOnly(body, kind) {
  let out = '';
  let i = 0;
  const n = body.length;
  while (i < n) {
    const c = body[i];
    if (kind === 'python' || kind === 'js') {
      if ((kind === 'python' && c === '#') || (kind === 'js' && c === '/' && body[i + 1] === '/')) {
        while (i < n && body[i] !== '\n') i++;
        continue;
      }
      if (kind === 'js' && c === '/' && body[i + 1] === '*') {
        const end = body.indexOf('*/', i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
      if (c === "'" || c === '"' || (kind === 'js' && c === '`')) {
        // Python string prefixes: f'..' / rf'..' run code, b'..' / r'..' / u'..' do not.
        const prefix = kind === 'python' ? /[A-Za-z]{0,2}$/.exec(body.slice(Math.max(0, i - 2), i))[0].toLowerCase() : '';
        const keep = c === '`' || prefix.includes('f');
        const triple = kind === 'python' && body.startsWith(c.repeat(3), i);
        const close = triple ? c.repeat(3) : c;
        let j = i + close.length;
        while (j < n && !body.startsWith(close, j)) {
          if (body[j] === '\\') j++;
          else if (!triple && c !== '`' && body[j] === '\n') break; // an unclosed one-line string ends at the line
          j++;
        }
        const end = Math.min(n, j + close.length);
        out += keep ? body.slice(i, end) : ' ';
        i = end;
        continue;
      }
    } else if (c === "'") {
      const end = body.indexOf("'", i + 1);
      i = end === -1 ? n : end + 1;
      out += ' ';
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '{', '}']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The program a segment runs, plus its arguments and where it stands in the words. Skips VAR=x prefixes and wrappers like sudo. */
function programOf(words) {
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i]) || WRAPPERS.has(words[i]))) i++;
  if (i >= words.length) return { name: '', args: [], at: words.length };
  const name = baseName(words[i]).toLowerCase().replace(/\.(exe|cmd)$/, '');
  return { name, args: words.slice(i + 1), at: i };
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

// Where those tools keep the files, under the home folder: a search that starts above one walks into it.
const TOKEN_PLACES = [
  '.netrc', '_netrc', '.config/gh/hosts.yml', '.config/gh/hosts.yaml', '.supabase/access-token', '.config/stripe/config.toml',
  'Library/Application Support/com.vercel.cli/auth.json', 'Library/Application Support/com.vercel.cli/data/auth.json',
  '.local/share/com.vercel.cli/auth.json', '.local/share/com.vercel.cli/data/auth.json',
  'AppData/Roaming/com.vercel.cli/auth.json', 'AppData/Roaming/com.vercel.cli/Data/auth.json',
];
// Their names: filters that may let a search read one of these, where the guard cannot look, are not safe.
const TOKEN_NAMES = [...new Set(TOKEN_PLACES.map(baseName))];

/** The login files there now, each by its home-folder path (and by the real one, when the home folder is a link). */
function tokenFilesNow() {
  const home = norm(os.homedir()).replace(/\/+$/, '');
  const real = realOf(home);
  const out = [];
  for (const h of real && real !== home ? [home, real] : [home]) {
    for (const rel of TOKEN_PLACES) if (!missing(`${h}/${rel}`)) out.push(`${h}/${rel}`);
  }
  return out;
}

// Inline scripts that print the whole environment: node -p process.env, python3 -c "print(os.environ)".
// Reading one named value (process.env.X, os.environ['X'], os.environ.get) or only the names is fine.
const INLINE_FLAGS = { node: ['-e', '-p', '--eval', '--print', '-pe'], bun: ['-e', '-p', '--eval', '--print'], deno: ['eval'], python: ['-c'], python3: ['-c'], ruby: ['-e'], perl: ['-e', '-E'] };
const WHOLE_ENV = {
  js: /(?<!Object\.keys\(\s*)\b(process\.env|Bun\.env)\b(?!\s*(\.|\[|\?\.))|\bDeno\.env\.toObject\(\)/,
  python: /(?<!keys\(\s*)\bos\.environ\b(?!\s*(\.|\[))|\bos\.environ\.(items|copy|values)\b/,
  ruby: /\bENV\b(?!\s*(\[|\.fetch|\.key\?|\.keys))/,
};
// A whole script fed through a heredoc prints the environment only in these plain ways: print(os.environ),
// console.log(process.env), puts ENV. Other uses (`if "X" in os.environ`, `list(os.environ)`, `env=os.environ`)
// read names or hand it on.
const PRINTS_WHOLE_ENV = {
  js: /\b(log|dir|error|info|warn|debug|table|write|stringify)\s*\(\s*(JSON\.stringify\s*\(\s*)?(process\.env|Bun\.env)\b(?!\s*(\.|\[|\?\.))|\$\{\s*(process\.env|Bun\.env)\s*\}|\bDeno\.env\.toObject\(\)/,
  python: /\b(print|pprint|pp|dumps?|write|info|debug|warning|error|repr|str)\s*\(\s*(dict\s*\(\s*)?os\.environ\b(?!\s*[.[])|\{\s*os\.environ\s*[}!:]/,
  ruby: /\b(p|pp|puts|print)\b\s*\(?\s*ENV\b(?!\s*(\[|\.fetch|\.key\?|\.keys))|\bENV\.(to_h|to_hash|inspect)\b/,
};

/**
 * Perl that can show the environment's values: %ENV used as a whole (printed, copied, `values %ENV`, `each %ENV`,
 * `Dumper(\%ENV)`), a value looked up by a name the code works out (`$ENV{$_}` for every name), or several at once
 * (`@ENV{keys %ENV}`). Perl prints without a print word too (`perl -pe`), so any such use counts. Names alone
 * (`print for sort keys %ENV`) and a value by its written name (`$ENV{HOME}`) are fine.
 */
function perlPrintsEnv(code) {
  // $::ENV, %main::ENV and ${ENV} are the same hash.
  const c = code.replace(/(?:\bmain)?::(?=ENV\b)/g, '').replace(/([$@%])\{\s*ENV\s*\}/g, '$1ENV');
  if (!/%ENV\b/.test(c)) return false;
  // %ENV itself, but not `keys %ENV`, `local %ENV` or `%ENV = (...)`.
  if (/(?<!\b(keys|local)\s*\(?\s*)%ENV\b(?!\s*=(?![=~]))/.test(c)) return true;
  // A name that is not written out (`$ENV{$_}`, `$ENV{lc $k}`). Empty braces: a quoted name codeOnly blanked.
  if (/\$ENV\s*\{(?!\s*(\w+|'[^'$@\\]*'|"[^"$@\\]*")?\s*\})/.test(c)) return true;
  return /@ENV\s*[{[]/.test(c);
}

/** Does a script of this kind (js, python, ruby, perl) print the whole environment? `whole`: any use of it as a whole counts. */
function scriptPrintsEnv(kind, code, whole = false) {
  if (kind === 'perl') return perlPrintsEnv(code);
  return (whole ? WHOLE_ENV : PRINTS_WHOLE_ENV)[kind].test(code);
}

function inlineScriptPrintsEnv({ name, args }) {
  // Object.hasOwn: a program named `constructor` or `toString` (a line of code read as a command) is not a key here.
  const flags = Object.hasOwn(INLINE_FLAGS, name) ? INLINE_FLAGS[name] : undefined;
  if (!flags) return false;
  const kind = name === 'node' || name === 'bun' || name === 'deno' ? 'js' : name.startsWith('python') ? 'python' : name;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const joined = flags.find((f) => f.startsWith('-') && a.startsWith(f) && a.length > f.length && f.length === 2);
    // perl takes its switches together, -e last: `perl -lne '...'`, `perl -le '...'`.
    const bundled = kind === 'perl' && /^-[A-Za-z0-9]+[eE]$/.test(a);
    const code = flags.includes(a) || bundled ? args[k + 1] : joined ? a.slice(2) : null;
    if (typeof code === 'string' && scriptPrintsEnv(kind, code, true)) return true;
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

const SECRET_FILE_NAMES = ['.env', '.env.local', '.env.production', '.envrc', 'secrets.env', '.env-backup', '.env_old'];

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

// grep options that take a value (`-m 5`, `--include *.ts`). Their value is never a folder to search.
const GREP_SHORT_VALUE = 'efmABCdD';
const GREP_LONG_VALUE = new Set([
  '--regexp', '--file', '--max-count', '--after-context', '--before-context', '--directories', '--devices',
  '--include', '--exclude', '--exclude-dir', '--exclude-from', '--label', '--binary-files', '--group-separator',
  '--include-dir', '--include-from', '--glob', '--iglob', '--file-extension', '--file-type', '--file-magic',
]);
// On macOS grep the context count is optional (-C, --context): the next word is its value only when it is a number.
const GREP_OPTIONAL_NUMBER = new Set(['C', '--context']);
// Long options of GNU and macOS grep that do not change which files are read.
const GREP_PLAIN_LONG = new Set([
  'extended-regexp', 'fixed-strings', 'fixed-regexp', 'basic-regexp', 'perl-regexp', 'regexp', 'file', 'ignore-case',
  'no-ignore-case', 'word-regexp', 'line-regexp', 'null-data', 'no-messages', 'invert-match', 'version', 'help',
  'max-count', 'byte-offset', 'line-number', 'line-buffered', 'with-filename', 'no-filename', 'label', 'only-matching',
  'quiet', 'silent', 'binary-files', 'text', 'devices', 'recursive', 'dereference-recursive', 'files-without-match',
  'files-with-matches', 'count', 'initial-tab', 'null', 'before-context', 'after-context', 'context', 'group-separator',
  'no-group-separator', 'color', 'colour', 'binary', 'unix-byte-offsets', 'mmap', 'bz2decompress', 'decompress', 'lzma', 'xz',
]);
// File filters only some greps have (ugrep, macOS grep), or kept in a file: the guard cannot read them.
const GREP_OPAQUE_FILTERS = new Set(['include-from', 'glob', 'iglob', 'file-extension', 'file-type', 'file-magic']);
// Options that print only file names or counts, never a line of a file.
const GREP_NAMES_ONLY = new Set(['files-with-matches', 'files-without-match', 'count', 'quiet', 'silent']);
// Every long option above. grep takes any start of one that fits no other (--recurs is --recursive).
const GREP_LONG_ALL = [...new Set([...[...GREP_LONG_VALUE].map((o) => o.slice(2)), ...GREP_PLAIN_LONG, 'context'])];

/** A long option's full name: the name itself, or the one option a shortened name can stand for. null: none or several. */
function grepLongName(name) {
  if (GREP_LONG_ALL.includes(name)) return name;
  const fits = GREP_LONG_ALL.filter((n) => name !== '' && n.startsWith(name));
  return fits.length === 1 ? fits[0] : null;
}

/** `-d rec` and `--directories=recu` are `recurse` too (GNU grep takes a shortened value). */
const isRecurse = (v) => typeof v === 'string' && v.length >= 3 && 'recurse'.startsWith(v.toLowerCase());

/** Does this grep walk folders (-r, -R, --recursive, -d recurse)? `abbreviated`: also count --recur and the like. */
function grepRecursive(args, abbreviated = false) {
  if (
    args.some((a) => a === '--recursive' || a === '--dereference-recursive' || a === '--directories=recurse') ||
    clusterHas(args, 'rR', 'efmABCdD') ||
    optionValues(args, ['--directories'], ['-d']).includes('recurse')
  ) {
    return true;
  }
  if (!abbreviated) return false;
  if (optionValues(args, ['--directories'], ['-d']).some(isRecurse)) return true;
  // GNU grep takes any unambiguous start of a long option: --recur, --dereference, --dir=recurse.
  const longStart = (a, full, min) => a.length >= min && full.startsWith(a);
  return args.some((a, k) => {
    const [opt, value] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, args[k + 1]];
    if (longStart(opt, '--recursive', 5) || longStart(opt, '--dereference-recursive', 5)) return true;
    return longStart(opt, '--directories', 4) && isRecurse(value);
  });
}

/**
 * Drop redirects from a segment's words: each < or > token, the word it points at, and a stream number typed
 * right against it (`2>/dev/null`, `&>log`). Returns the indexes (into seg.words) of the words left, from `from` on.
 */
function plainArgIndexes(seg, from) {
  const out = [];
  const isRedirect = (j) => (seg.words[j] === '<' || seg.words[j] === '>') && seg.raws?.[j] === seg.words[j];
  for (let j = from; j < seg.words.length; j++) {
    if (!isRedirect(j)) {
      out.push(j);
      continue;
    }
    const prev = out[out.length - 1];
    if (prev !== undefined && seg.glued?.has(prev) && /^(\d+|&|\{[A-Za-z_]\w*\})$/.test(seg.raws?.[prev] ?? '')) out.pop();
    while (j + 1 < seg.words.length && isRedirect(j + 1)) j++;
    j++; // the file the redirect points at
  }
  return out;
}

/**
 * Read a grep command's arguments (given as indexes into `words`, redirects already dropped):
 *   operands: indexes of the files and folders it searches (the pattern left out)
 *   list: its file filters in order, [{ include, glob }]; glob null is one the guard cannot read
 *   dirs: --exclude-dir globs;  opaqueFiles / opaqueDirs: filters it cannot read are present
 *   follow: links are followed (-R);  linesShown: it prints lines of files (not only names or counts)
 */
function readGrepArgs(words, idx) {
  const g = { operands: [], list: [], dirs: [], opaqueFiles: false, opaqueDirs: false, follow: false, linesShown: true };
  const opaque = () => {
    g.list.push({ include: true, glob: null });
    g.opaqueFiles = true;
  };
  let patternGiven = false; // -e or -f gave the pattern, so every operand is a path
  let onlyOperands = false;
  const at = (n) => words[idx[n]];
  for (let n = 0; n < idx.length; n++) {
    const a = at(n);
    if (onlyOperands || a === '-' || !a.startsWith('-')) {
      g.operands.push(idx[n]);
      continue;
    }
    if (a === '--') {
      onlyOperands = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const typed = a.slice(2, eq === -1 ? undefined : eq);
      // A shortened name (--recurs, --incl=*.ts) is the option it stands for; one that fits several stays unknown.
      const name = grepLongName(typed) ?? typed;
      let value = eq === -1 ? undefined : a.slice(eq + 1);
      if (eq === -1 && GREP_LONG_VALUE.has(`--${name}`)) value = at(++n);
      else if (eq === -1 && GREP_OPTIONAL_NUMBER.has(`--${name}`) && /^\d+$/.test(at(n + 1) ?? '')) n++;
      if (name === 'regexp' || name === 'file') patternGiven = true;
      if (name === 'include') g.list.push({ include: true, glob: value ?? null });
      else if (name === 'exclude') g.list.push({ include: false, glob: value ?? null });
      else if (name === 'exclude-dir') g.dirs.push(value ?? null);
      else if (name === 'exclude-from') {
        g.list.push({ include: false, glob: null });
        g.opaqueFiles = true;
      } else if (name === 'include-dir') g.opaqueDirs = true;
      else if (name === 'directories') {
        if (!isRecurse(value)) g.opaqueDirs = true;
      } else if (GREP_OPAQUE_FILTERS.has(name)) opaque();
      else if (!GREP_PLAIN_LONG.has(name)) {
        // A shortened option (--incl=*.ts) or one this guard does not know: it may pick files in any way.
        opaque();
        g.opaqueDirs = true;
      }
      if (name === 'dereference-recursive') g.follow = true;
      if (GREP_NAMES_ONLY.has(name)) g.linesShown = false;
      continue;
    }
    // A cluster of short flags: -rn, -rnA3, -rne PATTERN, -d skip.
    for (let c = 1; c < a.length; c++) {
      const ch = a[c];
      if (ch === 'R' || ch === 'S') g.follow = true;
      if ('lLcq'.includes(ch)) g.linesShown = false;
      if ('gOtM'.includes(ch)) opaque(); // ugrep's file filters (-g GLOB, -O EXT, -t TYPE, -M MAGIC)
      if (!GREP_SHORT_VALUE.includes(ch)) continue;
      if (ch === 'e' || ch === 'f') patternGiven = true;
      const last = c === a.length - 1;
      const value = last ? at(n + 1) : a.slice(c + 1);
      if (ch === 'd' && !isRecurse(value)) g.opaqueDirs = true;
      if (last && (!GREP_OPTIONAL_NUMBER.has(ch) || /^\d+$/.test(at(n + 1) ?? ''))) n++;
      break;
    }
  }
  if (!patternGiven) g.operands.shift();
  return g;
}

/**
 * A shell wildcard as grep's file filters read it (`*` also matches a leading dot there). `wide`: any case.
 * Returns null for a pattern this guard cannot read ([[:alpha:]], a trailing backslash).
 */
function filterRegex(glob, wide) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\') {
      if (i + 1 >= glob.length) return null;
      re += glob[++i].replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
    } else if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) {
        re += '\\[';
        continue;
      }
      let cls = glob.slice(i + 1, end);
      if (/\[[:=.]/.test(cls)) return null;
      const neg = cls[0] === '!' || cls[0] === '^';
      if (neg) cls = cls.slice(1);
      re += `[${neg ? '^' : ''}${cls.replace(/[\\\]^[]/g, '\\$&')}]`;
      i = end;
    } else re += c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`, wide ? 'is' : 's');
  } catch {
    return null;
  }
}

// GNU grep, macOS grep and ugrep match a filter to a name in its own case: --exclude='.env*' does not skip
// `.ENV~` or `.Env.Local`. Some greps on Windows ignore case, so there a filter that fits in any case may skip one.
const FILTER_ANY_CASE = process.platform === 'win32';

/**
 * Does a grep filter glob match this file or folder name? `wide` counts every match some grep may make
 * (brace lists, any case, a pattern the guard cannot read); narrow counts only matches every grep makes.
 * `anyCase` (by default `wide`): count a match in any case.
 */
function globHit(glob, name, wide, anyCase = wide) {
  if (typeof glob !== 'string' || glob.includes('/')) return wide;
  for (const alt of wide ? expandBraces(glob) : [glob]) {
    const re = filterRegex(alt, anyCase);
    if (re === null) {
      if (wide) return true;
      continue;
    }
    if (re.test(name)) return true;
  }
  return false;
}

/**
 * Could some grep read a file of this name? GNU grep: the last filter that matches wins, and with none
 * matching the file is read unless the first filter is an --include. macOS grep and ugrep read less.
 */
function mayRead(g, name) {
  let last = null;
  for (const f of g.list) if (globHit(f.glob, name, f.include)) last = f;
  if (last) return last.include;
  return g.list.length === 0 || !g.list[0].include;
}

/**
 * Would every grep read a file of this name? No exclude may match it, and an --include surely does (if any).
 * An exclude in another case does not skip it (`.ENV~` past --exclude='.env*'), except on Windows.
 */
function surelyRead(g, name) {
  if (g.opaqueFiles) return false;
  if (g.list.some((f) => !f.include && globHit(f.glob, name, true, FILTER_ANY_CASE))) return false;
  const inc = g.list.filter((f) => f.include);
  return inc.length === 0 || inc.some((f) => globHit(f.glob, name, false));
}

const mayWalk = (g, name) => !g.dirs.some((d) => globHit(d, name, false));
const surelyWalks = (g, name) => !g.opaqueDirs && !g.dirs.some((d) => globHit(d, name, true, FILTER_ANY_CASE));

/**
 * A filter glob as steps to follow one character at a time: { ch } that character (any case), { any } one
 * character, { set } one of a class, { star } any run. null for a pattern the guard cannot read.
 */
function globSteps(glob) {
  const steps = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\') {
      if (i + 1 >= glob.length) return null;
      steps.push({ ch: glob[++i].toLowerCase() });
    } else if (c === '*') steps.push({ star: true });
    else if (c === '?') steps.push({ any: true });
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) {
        steps.push({ ch: '[' });
        continue;
      }
      let cls = glob.slice(i + 1, end);
      if (/\[[:=.]/.test(cls)) return null;
      const neg = cls[0] === '!' || cls[0] === '^';
      if (neg) cls = cls.slice(1);
      try {
        steps.push({ set: new RegExp(`[${neg ? '^' : ''}${cls.replace(/[\\\]^[]/g, '\\$&')}]`, 'i') });
      } catch {
        return null;
      }
      i = end;
    } else steps.push({ ch: c.toLowerCase() });
  }
  return steps;
}

/**
 * Could these steps match a name that starts with `text` (that is `text`, when `whole`)? Any case.
 * `from`: the places in the steps to start at (by default the start of the name).
 */
function stepsCanStart(steps, text, whole, from = [0]) {
  const close = (at) => {
    for (let i = 0; i < steps.length; i++) if (at.has(i) && steps[i].star) at.add(i + 1);
    return at;
  };
  let at = close(new Set(from));
  for (const c of text) {
    const next = new Set();
    for (const i of at) {
      const s = steps[i];
      if (s === undefined) continue;
      if (s.star) next.add(i);
      else if (s.any || (s.set ? s.set.test(c) : s.ch === c)) next.add(i + 1);
    }
    at = close(next);
    if (at.size === 0) return false;
  }
  // Every step left can take some character (or none, for *): anything still open can end a name.
  return whole ? at.has(steps.length) : true;
}

// Every character a file name may hold, as far as these checks go (printable ASCII).
const NAME_CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

/** The places in the steps right after some start of a name and then one character that `ok` accepts. */
function stepsAfter(steps, ok) {
  const at = [];
  steps.forEach((s, i) => {
    // Each step can take some character, so some start of a name leads to every place.
    if (s.star) {
      if (NAME_CHARS.some(ok)) at.push(i);
    } else if (s.any ? NAME_CHARS.some(ok) : s.set ? NAME_CHARS.some((c) => ok(c) && s.set.test(c)) : ok(s.ch)) at.push(i + 1);
  });
  return at;
}

/**
 * Could a glob from --include match a keys file's name (isKeysFileName)? Any name that starts with `.env`, holds
 * `secrets.env`, or holds `.env` after a character that is not a letter, digit, _ or - (`#.env#`, `old .env`).
 * So `*.ts` can (`.env.ts`), `src*` too (`src .env`), and `app.json` or `[a-z][a-z].ts` cannot.
 */
function globMaySecret(glob) {
  if (typeof glob !== 'string' || glob.includes('/')) return true;
  const budget = { n: 64 };
  const alts = expandBraces(glob, budget);
  if (budget.n <= 0) return true;
  return alts.some((alt) => {
    const steps = globSteps(alt);
    if (steps === null || stepsCanStart(steps, '.env', false) || stepsCanStart(steps, 'secrets.env', false)) return true;
    if (stepsCanStart(steps, 'secrets.env', false, stepsAfter(steps, () => true))) return true;
    return stepsCanStart(steps, '.env', false, stepsAfter(steps, (c) => !/[A-Za-z0-9_-]/.test(c)));
  });
}

/**
 * Do the filters keep every keys file and CLI login file out of a search, whatever folder it walks? Only then may
 * it go where the guard cannot look at every file. A folder it can look through is checked by its real names.
 */
function hidesKeys(g) {
  // A name no filter matches is read, unless the first filter is an --include.
  if (g.list.length === 0 || !g.list[0].include) return false;
  if (g.list.some((f) => f.include && globMaySecret(f.glob))) return false;
  return TOKEN_NAMES.every((n) => !mayRead(g, n));
}

// Limits for looking inside a folder. Past any of them the answer is "cannot know".
const WALK_MAX_ENTRIES = 5_000;
const WALK_MAX_DEPTH = 12;
const WALK_MAX_MS = 150;
// All the looking one tool call may do. Past it every search left is read the old way (bashDenies).
const SCAN_MAX_MS = 1_000;
let scanUntil = Infinity;
const pastDeadline = () => Date.now() > scanUntil;

/**
 * Look through a folder by names, the way grep -r would walk it. Returns 'clean' (no keys file would be read),
 * 'keys' (one surely would be), 'maybe' (one may be) or 'unknown' (too big, unreadable, or a link the guard does
 * not follow). A CLI login file (~/.config/gh/hosts.yml) counts as a keys file. `keys`: the folder is the keys
 * folder or inside it, where any file read counts. `sure`: every folder on the way here is surely walked.
 */
function walkFolder(start, ctx, { keys = false, sure = true } = {}) {
  const { g, budget, homes } = ctx;
  const canBeSure = g.linesShown && !g.opaqueFiles;
  let found = 'clean';
  const worse = (v) => {
    if (found === 'clean' || (found === 'unknown' && v === 'maybe')) found = v;
  };
  const queue = [{ dir: start, depth: 0, sure }];
  for (let q = 0; q < queue.length; q++) {
    const { dir, depth, sure: onSurePath } = queue[q];
    if (depth > WALK_MAX_DEPTH) return found === 'maybe' ? 'maybe' : 'unknown';
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return found === 'maybe' ? 'maybe' : 'unknown';
    }
    for (const e of entries) {
      budget.entries++;
      if (budget.entries > WALK_MAX_ENTRIES || Date.now() > budget.until) return found === 'maybe' ? 'maybe' : 'unknown';
      const full = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (!mayWalk(g, e.name)) continue;
        if (isKeysFileName(e.name)) worse('unknown'); // a folder named like a keys file: odd
        queue.push({ dir: full, depth: depth + 1, sure: onSurePath && surelyWalks(g, e.name) });
        continue;
      }
      if (e.isSymbolicLink()) {
        // grep -r passes links by, grep -R and some older greps follow them: never certain either way.
        let st = null;
        try {
          st = statSync(full);
        } catch {
          worse('unknown'); // a broken link
          continue;
        }
        if (st.isDirectory()) {
          worse('unknown');
          continue;
        }
        const target = realOf(full);
        const secret = keys || isKeysFileName(e.name) || isTokenFile(full) || target === null || isKeysFileName(target) || isTokenFile(target) || keysPlace(target, homes) !== null;
        if (secret && mayRead(g, e.name)) worse('maybe');
        continue;
      }
      if (!e.isFile()) continue;
      // Every name a direct read is refused for: `.env~`, `.env copy` and `.env.orig` are keys files too.
      const named = isKeysFileName(e.name) || isTokenFile(full);
      if (!keys && !named) continue;
      if (!mayRead(g, e.name)) continue;
      if (named && onSurePath && canBeSure && surelyRead(g, e.name)) return 'keys';
      worse('maybe');
      if (!canBeSure) return 'maybe';
    }
  }
  return found;
}

/** A search that starts in the keys folder, or in a folder inside it. Never safe: the old checks decide the rest. */
function keysFolderVerdict(dir, ctx) {
  return walkFolder(dir, ctx, { keys: true }) === 'keys' ? 'keys' : 'unsure';
}

/** A search that starts in a folder the keys folder sits in (`grep -r x ~`, `cd ~ && grep -r x .`). */
function aboveVerdict(dir, ctx) {
  const top = dir === '/' ? '' : fold(dir);
  for (const h of ctx.homes) {
    if (!fold(h).startsWith(`${top}/`) || !isFolder(h)) continue;
    const below = h.slice(top.length + 1).split('/');
    if (!below.every((name) => mayWalk(ctx.g, name))) continue; // --exclude-dir skips a folder on the way
    // Only real folders all the way down are surely walked: grep -r passes a link by.
    const sure = below.every((name) => surelyWalks(ctx.g, name)) && realOf(h) === h;
    const v = walkFolder(h, ctx, { keys: true, sure });
    if (v === 'keys') return 'keys';
    if (v !== 'clean') return 'unsure';
  }
  // Far too much to look through: only filters that skip every usual keys file name make it safe.
  return !ctx.g.follow && hidesKeys(ctx.g) ? 'safe' : 'unsure';
}

/** A search whose start folder the guard cannot know (an unknown variable, a cd that may not have run). */
function unknownVerdict(ctx) {
  // hidesKeys also keeps out every CLI login file name, wherever the search starts.
  if (ctx.g.follow || !hidesKeys(ctx.g)) return 'unsure';
  // It could be a folder above the keys folder: nothing in there may be read either.
  for (const h of ctx.homes) {
    if (!isFolder(h)) continue;
    if (walkFolder(h, ctx, { keys: true }) !== 'clean') return 'unsure';
  }
  return 'safe';
}

/**
 * A search that starts in a folder with a CLI login file somewhere below (`grep -r x ~/.config/gh`, `grep -r x ~`):
 * 'keys' when grep surely reads one, 'unsure' when it may, 'safe' when none is there or the filters skip them.
 */
function tokenVerdict(dir, ctx) {
  const top = dir === '/' ? '' : fold(dir);
  let out = 'safe';
  for (const t of (ctx.tokens ??= tokenFilesNow())) {
    if (!fold(t).startsWith(`${top}/`)) continue;
    const below = t.slice(top.length + 1).split('/');
    const name = below.pop();
    if (!below.every((n) => mayWalk(ctx.g, n)) || !mayRead(ctx.g, name)) continue;
    // Only real folders and a real file all the way down are surely read: grep -r passes a link by.
    const real = realOf(t);
    const plain = real !== null && fold(real) === fold(`${top}/${[...below, name].join('/')}`);
    const sure = plain && ctx.trustDisk && ctx.g.linesShown && !ctx.g.opaqueFiles && below.every((n) => surelyWalks(ctx.g, n)) && surelyRead(ctx.g, name);
    if (sure) return 'keys';
    out = 'unsure';
  }
  return out;
}

/** A folder neither in nor above the keys folder: what grep -r would read there, by the names on disk. */
function folderVerdict(dir, ctx) {
  const v = ctx.trustDisk ? walkFolder(dir, ctx) : 'unknown';
  if (v === 'clean') return 'safe';
  if (v === 'keys') return 'keys';
  if (v === 'maybe') return 'unsure';
  // Too big or odd to look through: only filters that skip every keys file name are enough, unless links are followed.
  return !ctx.g.follow && hidesKeys(ctx.g) ? 'safe' : 'unsure';
}

/** One file or folder a recursive grep starts from: 'safe', 'keys' or 'unsure'. */
function startVerdict(raw, loc, ctx) {
  const r = expandWord(raw, loc.vars);
  if (r === null) return unknownVerdict(ctx);
  let p = r.value;
  if (r.glob) {
    // `src/*`, `{a,b}`: the shell names entries of the folder before the first wildcard, so look at all of it.
    const parts = p.split('/');
    const w = parts.findIndex((x) => /[*?[{]/.test(x));
    p = parts.slice(0, w).join('/') || (p.startsWith('/') ? '/' : '.');
  }
  // A value that starts with - is read by grep as an option (`D=-r`), not as a folder.
  if (p === '' || p.startsWith('-')) return 'unsure';
  const absolute = p.startsWith('/');
  if (!absolute && (!loc.sure || loc.here === null)) return unknownVerdict(ctx);
  const joined = absolute ? p : `${loc.here}/${p}`;
  // The real path: `link/..` is the folder above where the link leads, as the system reads it.
  const real = realOf(joined);
  if (real === null) {
    if (!missing(joined)) return 'unsure'; // a broken link, or a folder the guard may not open
    // Not there: with no other step that may add it before the search runs, grep reads nothing from it.
    // A step that may make it could put anything in it, like a folder the guard cannot know.
    return ctx.trustDisk ? 'safe' : unknownVerdict(ctx);
  }
  const logical = norm(path.posix.normalize(joined));
  const place = keysPlace(real, ctx.homes) ?? keysPlace(logical, ctx.homes);
  let st;
  try {
    st = statSync(real);
  } catch {
    return 'unsure';
  }
  if (st.isFile()) {
    // A file named on the command line is read whatever its name, unless a filter surely skips it.
    const secret = isKeysFileName(logical) || isKeysFileName(real) || isTokenFile(logical) || isTokenFile(real);
    if (!secret) return place === 'inside' ? 'unsure' : 'safe';
    return ctx.trustDisk && ctx.g.linesShown && surelyRead(ctx.g, baseName(logical)) ? 'keys' : 'unsure';
  }
  if (!st.isDirectory()) return 'unsure';
  // A CLI login file below the start (~/.config/gh/hosts.yml under ~ or ~/.config) is read like a keys file.
  const t = tokenVerdict(real, ctx);
  if (t === 'keys') return 'keys';
  const v = place === 'inside' ? keysFolderVerdict(real, ctx) : place === 'above' ? aboveVerdict(real, ctx) : folderVerdict(real, ctx);
  return v === 'safe' && t === 'unsure' ? 'unsure' : v;
}

/**
 * Where a recursive grep reads: 'safe' (it cannot read a keys file), 'keys' (it surely reads one, or the keys
 * folder) or 'unsure'. `loc` is { here, sure, vars } from commandStart. `trustDisk`: no other step of the
 * command may add files before the search runs, so what is on disk now is what grep will see.
 */
function grepSearch(seg, prog, loc, homes, trustDisk) {
  // The command goes on inside $( ) or backticks: more folders may be named there. ugrep's --filter (and the like)
  // runs a command of its own before it reads a file.
  if (seg.sep === '$(' || seg.sep === '`' || !seg.raws || pastDeadline() || runsViaOption(prog.name, prog.args)) return 'unsure';
  const g = readGrepArgs(seg.words, plainArgIndexes(seg, prog.at + 1));
  const ctx = { g, homes, trustDisk, budget: { entries: 0, until: Math.min(Date.now() + WALK_MAX_MS, scanUntil) } };
  const starts = g.operands.length > 0 ? g.operands.map((j) => seg.raws[j]) : ['.'];
  let verdict = 'safe';
  for (const raw of starts) {
    if (raw === '-') continue; // standard input
    const v = startVerdict(raw, loc, ctx);
    if (v === 'keys') return ctx.g.linesShown ? 'keys' : 'unsure';
    if (v === 'unsure') verdict = 'unsure';
  }
  // Out of time for the whole tool call: a walk may have stopped short, so read it the old way.
  return pastDeadline() ? 'unsure' : verdict;
}

/** The old reading of a search: true when it would walk into keys files without excluding them (rg, ag, git grep; grep before). */
function searchesKeysFiles({ name, args }) {
  if (GREP_NAMES.has(name)) {
    if (!grepRecursive(args)) return false;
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

// The same words for every agent: it names only flags of the command the agent just ran.
const TIP = " Add --exclude='.env*' and run it again (rg: -g '!.env*'), or search named folders.";

/** Resolve a path the way `cd` would, without touching the disk. Returns null if it cannot be known. */
function resolveDir(target, from, home) {
  let t = norm(target).replace(/\$\{?HOME\}?/g, '~');
  if (/[$`*?[{]/.test(t)) return home && reachesHome(t, home, from) === 'at' ? home : null;
  t = expandHome(t);
  const absolute = t.startsWith('/') || /^[A-Za-z]:\//.test(t);
  if (!absolute && !from) return null;
  return path.posix.normalize(absolute ? t : `${from}/${t}`).replace(/\/+$/, '');
}

// For a search that would read a keys file even though it already hides the .env files.
const TIP_KEYS =
  " This search would still read a keys file or your keys folder, even with --exclude='.env*'. Search your app's own folders by name instead.";

// ---------- where the shell is when a command runs ----------

/**
 * A word's value after the shell's quote removal and $NAME / ~ expansion, or null when the guard cannot know it
 * ($( ), backticks, a variable it was not given, $1, ~user, an unclosed quote, a value the shell would split).
 * `glob` tells whether an unquoted wildcard or brace list is left (the shell turns it into a list of paths).
 * `assign`: the right side of NAME=value, where the shell neither splits nor expands wildcards.
 */
function expandWord(raw, vars, assign = false) {
  if (typeof raw !== 'string') return null;
  let out = '';
  let glob = false;
  let i = 0;
  if (raw === '~' || raw.startsWith('~/')) {
    if (!vars.has('HOME')) return null;
    out = vars.get('HOME');
    i = 1;
  } else if (raw.startsWith('~') || (!assign && raw.startsWith('='))) {
    return null; // ~user, and zsh's =command
  }
  const variable = (at, quoted) => {
    const m = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/.exec(raw.slice(at, at + 260));
    if (!m) return null;
    const end = at + m[0].length;
    // zsh reads `$D:h` (a modifier) and `$D[1]` (a part of the value) as one expansion, and an unquoted `$D{a,b}`
    // is `$Da $Db` to bash: the guard follows none of these.
    if (m[1] !== undefined && (raw[end] === ':' || raw[end] === '[' || (!quoted && raw[end] === '{'))) return null;
    const name = m[1] ?? m[2];
    return vars.has(name) ? { value: vars.get(name), end } : null;
  };
  while (i < raw.length) {
    const c = raw[i];
    if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end === -1) return null;
      out += raw.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= raw.length) return null;
        const d = raw[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d === '`') return null;
        if (d === '\\' && i + 1 < raw.length && '$`"\\\n'.includes(raw[i + 1])) {
          if (raw[i + 1] !== '\n') out += raw[i + 1];
          i += 2;
        } else if (d === '$') {
          const v = variable(i, true);
          if (!v) return null;
          out += v.value;
          i = v.end;
        } else {
          out += d;
          i++;
        }
      }
    } else if (c === '\\') {
      if (i + 1 >= raw.length) return null;
      if (raw[i + 1] !== '\n') out += raw[i + 1];
      i += 2;
    } else if (c === '`') {
      return null;
    } else if (c === '$') {
      const v = variable(i, assign);
      if (!v) return null;
      // Split into several words: on blanks, or on any character once the command may set IFS (`IFS=:; D=a:b`).
      if (!assign && (vars.split || /\s/.test(v.value))) return null;
      if (!assign && /[*?[]/.test(v.value)) glob = true;
      out += v.value;
      i = v.end;
    } else {
      if (!assign && /\s/.test(c)) return null;
      if (!assign && /[*?[{]/.test(c)) glob = true;
      out += c;
      i++;
    }
  }
  return { value: out, glob };
}

/** A word's plain value (no wildcard left in it), or null. */
function wordValue(raw, vars) {
  const r = expandWord(raw, vars);
  return r && !r.glob ? r.value : null;
}

/** `cd [-P|-L] [--] <folder>` with one folder word, alone at the top level. Returns { raw, physical } or null. */
function plainCd(seg) {
  // `"cd"`, `c\d`, `$'cd'`: only the plain word is trusted.
  if (seg.heredoc || seg.depth !== 0 || !seg.raws || seg.raws[0] !== 'cd') return null;
  // `cd x 2>/dev/null`, `cd x >/dev/null 2>&1`: hiding its messages does not change where it goes.
  let n = seg.words.length;
  let hushed = false;
  while (n >= 4 && seg.words[n - 2] === '>' && seg.raws[n - 2] === '>' && /^(\/dev\/null|&[12])$/.test(seg.raws[n - 1])) {
    n -= 2;
    hushed = true;
    if (seg.glued?.has(n - 1) && /^[12]$/.test(seg.words[n - 1])) n--;
  }
  const w = seg.words.slice(0, n);
  // On a line that ends in ; && || or a new line, only a redirect makes it unsafe: any one left is more than a cd.
  if ((seg.unsafe && !hushed) || w.some((x, j) => (x === '<' || x === '>') && seg.raws[j] === x)) return null;
  let k = 1;
  let physical = false;
  for (; k < w.length; k++) {
    if (w[k] === '--') {
      k++;
      break;
    }
    if (!/^-[LP]+$/.test(w[k])) break;
    physical = w[k].endsWith('P');
  }
  if (k !== w.length - 1 || w[k] === '' || /^[-+]/.test(w[k])) return null; // cd - and cd +1 use the folder stack
  return { raw: seg.raws[k], physical };
}

const STEP_ENDS = [';', '\n', '&&', undefined];

/** `NAME=value ...` or `export NAME=value ...` alone, ended by ; && or a new line. Returns [[name, raw value]] or null. */
function plainAssignments(seg) {
  if (seg.heredoc || seg.unsafe || seg.depth !== 0 || !seg.raws || !STEP_ENDS.includes(seg.sep)) return null;
  const from = seg.words[0] === 'export' && seg.raws[0] === 'export' ? 1 : 0;
  if (seg.words.length <= from) return null;
  const out = [];
  for (let j = from; j < seg.words.length; j++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(seg.raws[j]); // a quoted name is not an assignment
    if (!m) return null;
    out.push([m[1], seg.raws[j].slice(m[0].length)]);
  }
  return out;
}

// Commands that change the shell's folder, and ones that run code in this shell (which may change anything).
const SHELL_MOVERS = new Set(['cd', 'pushd', 'popd', 'chdir']);
const SHELL_CODE = new Set(['eval', 'source', '.', 'trap', 'alias']);

/** 'code' (it may run anything in this shell), 'move' (it may change the folder) or null. */
function shellEffect(seg) {
  const prog = programOf(seg.words);
  const word = seg.raws?.[prog.at] ?? '';
  // `$'cd' x`, `{cd,x}`, `c*`: the program the shell runs is not the word as written.
  if (/[$`*?[{]/.test(word) || SHELL_CODE.has(prog.name)) return 'code';
  return SHELL_MOVERS.has(prog.name) ? 'move' : null;
}

/** May these words set the variable `name` (NAME=, NAME+=, read NAME, for NAME in, ${NAME:=x}, zsh's ${NAME::=x})? */
function setsName(words, name) {
  return words.some((w) => (w.startsWith(name) && !/[A-Za-z0-9_]/.test(w.charAt(name.length))) || [`\${${name}=`, `\${${name}:=`, `\${${name}::=`].some((s) => w.includes(s)));
}

// Builtins that set the variables they name.
const NAME_SETTERS = new Set(['printf', 'read', 'declare', 'typeset', 'local', 'export', 'readonly', 'let', 'mapfile', 'readarray', 'getopts', 'unset']);

/** Does this step set a variable whose name the guard cannot read (`printf -v "$N"`, `read "$N"`, `declare -n ref=D`)? */
function setsUnknownName(seg) {
  const { name, args, at } = programOf(seg.words);
  if (!NAME_SETTERS.has(name)) return false;
  const raws = seg.raws ? seg.raws.slice(at + 1) : args;
  if (['declare', 'typeset', 'local'].includes(name) && args.some((a) => /^[-+][A-Za-z]*n/.test(a))) return true; // a name that points at another
  if (name === 'printf') {
    const v = args.findIndex((a) => /^-v/.test(a));
    return v !== -1 && /[$`]/.test(args[v] === '-v' ? (raws[v + 1] ?? '$') : raws[v]);
  }
  return raws.some((r) => !r.startsWith('-') && /[$`]/.test(r.split('=')[0]));
}

// Words that open and close a compound command: steps inside one may run never, once or many times.
const OPEN_WORDS = new Set(['if', 'while', 'until', 'for', 'select', 'case', '{']);
const CLOSE_WORDS = new Set(['fi', 'done', 'esac', '}']);

/** How many compound commands a step opens (+) or closes (-) where it starts: `if x`, `while read l`, `done`, `}`. */
function nesting(words) {
  let n = 0;
  for (const w of words) {
    if (OPEN_WORDS.has(w)) n++;
    else if (CLOSE_WORDS.has(w)) n--;
    else if (!['then', 'do', 'else', 'elif', '!', 'time'].includes(w)) break;
  }
  return n;
}

/**
 * The variables a step at segment k can count on: those the command starts with, and each later `NAME=value;`
 * step that surely ran before it (not inside an if, a loop, a function, ( ) or after `&&` / `||` / `|`) and that
 * no other step after it may change.
 */
function varsAt(segments, start, k) {
  const vars = new Map(start.vars);
  vars.split = start.vars.split;
  if (start.code) return vars;
  let level = 0;
  let prev;
  for (let j = 0; j < k && level >= 0; j++) {
    const seg = segments[j];
    if (seg.heredoc) continue;
    const top = level === 0 && seg.depth === 0 && (prev === undefined || prev === ';' || prev === '\n');
    level += nesting(seg.words);
    prev = seg.sep;
    const set = j >= start.end && top ? plainAssignments(seg) : null;
    if (!set) continue;
    for (const [name, value] of set) {
      const changed = segments.some((s, i) => i > j && !s.heredoc && setsName(s.words, name));
      const r = changed ? null : expandWord(value, vars, true);
      if (r === null) vars.delete(name);
      else vars.set(name, r.value);
    }
  }
  return vars;
}

/**
 * The plain steps a command starts with, which the shell runs first and in order: `cd <folder> &&`,
 * `cd <folder> || exit 1;`, `cd <folder>;` and `NAME=value;`. Returns
 *   places: where the shell may be once they ran, the first one when every cd worked; each { here, sure }
 *     (sure: that folder holds for the rest of the command: it exists, and nothing later may move the shell)
 *   after: where it may be from segment `breakAt + 1` on, where the steps run even when a `cd x &&` failed
 *   vars: the variables they set (and HOME) that nothing later may change;  cds: each cd's folder when it worked
 *   end: the first segment after them;  code: a later step may set any variable (eval, source, `read "$N"`)
 */
function commandStart(segments, cwdDir, env, raw) {
  const vars = new Map([['HOME', norm(os.homedir())]]);
  // The command may set IFS: the shell may then split a $NAME on any character, so none is known as one word.
  if (/\bIFS\b/.test(raw)) vars.split = true;
  const cds = new Map();
  const same = (a, b) => a.here === b.here && a.sure === b.sure;
  const merge = (...lists) => lists.flat().filter((x, i, all) => all.findIndex((y) => same(x, y)) === i);
  let places = [{ here: cwdDir, sure: cwdDir !== null && isFolder(cwdDir) }];
  // Where the shell stays when a `cd x &&` fails: the steps after the next `;` still run there.
  let stayed = [];
  // With CDPATH set, `cd name` may go to a folder of that name somewhere else.
  const cdpath = Boolean(env.CDPATH) || /cdpath/i.test(raw);
  let k = 0;
  while (k < segments.length) {
    const seg = segments[k];
    const cd = plainCd(seg);
    if (cd) {
      let skip = 1;
      let sep = seg.sep;
      if (sep === '||') {
        const ex = segments[k + 1];
        const exits = ex && !ex.heredoc && !ex.unsafe && ex.depth === 0 && ex.words[0] === 'exit' && ex.words.length <= 2 && /^\d*$/.test(ex.words[1] ?? '') && STEP_ENDS.includes(ex.sep);
        if (!exits) break;
        skip = 2;
        sep = 'exit';
      } else if (!STEP_ENDS.includes(sep) || sep === undefined) {
        break;
      }
      const value = wordValue(cd.raw, vars);
      if (value === null || value === '') break;
      const absolute = value.startsWith('/');
      const viaCdpath = cdpath && !absolute && !/^\.\.?(\/|$)/.test(value);
      const moved = places.map((p) => {
        const joined = absolute ? value : p.here === null ? null : `${p.here}/${value}`;
        if (joined === null) return { here: null, sure: false };
        let to = norm(path.posix.normalize(joined)).replace(/(.)\/+$/, '$1');
        if (cd.physical) {
          // `cd -P link/..` goes to the folder above where the link leads, not back to where the link is. When the
          // system's own reading and the tidied path differ, where the shell lands is not known.
          if (/(^|\/)\.\.(\/|$)/.test(joined) && (process.platform === 'win32' || realOf(joined) !== realOf(to))) return { here: null, sure: false };
          to = realOf(to) ?? to;
        }
        return { here: to, sure: (absolute || p.sure) && !viaCdpath && isFolder(to) };
      });
      // A failed `cd x;` goes on where the shell was, a failed `cd x &&` only after the chain it starts, and
      // `|| exit` ends the shell when this cd, or one chained before it, failed.
      const next = sep === '&&' || sep === 'exit' ? moved : merge(moved, places, stayed);
      const nextStayed = sep === '&&' ? merge(stayed, places) : [];
      if (next.length + nextStayed.length > 6) break;
      places = next;
      stayed = nextStayed;
      cds.set(k, moved[0].here);
      k += skip;
      continue;
    }
    const set = plainAssignments(seg);
    if (!set) break;
    for (const [name, value] of set) {
      const r = expandWord(value, vars, true);
      if (r === null) vars.delete(name);
      else vars.set(name, r.value);
    }
    if (seg.sep !== '&&') {
      places = merge(places, stayed);
      stayed = [];
    }
    k++;
  }
  const end = k;
  // Later steps that may move the shell: any at all, and those outside ( ) and $( ), which move only a subshell.
  let moves = false;
  let movesTop = false;
  let code = false;
  let breakAt = Infinity;
  for (let j = end; j < segments.length; j++) {
    const seg = segments[j];
    if (seg.heredoc) continue;
    // `a && b; c`, `a || c`, `a & c`: c runs even when a cd at the start failed. The separator after `)` or a
    // backtick is not kept, so those count too.
    if (breakAt === Infinity && ((seg.depth === 0 && [';', '\n', '||', '&'].includes(seg.sep)) || seg.sep === ')' || seg.sep === '`')) breakAt = j;
    const effect = shellEffect(seg);
    if (effect !== null) {
      moves = true;
      if (seg.depth <= 0) movesTop = true;
    }
    if (effect === 'code' || setsUnknownName(seg)) {
      vars.clear();
      code = true;
    }
    for (const name of [...vars.keys()]) if (setsName(seg.words, name)) vars.delete(name);
  }
  const settle = (list) => list.map((p) => ({ here: p.here, sure: p.sure && p.here !== null }));
  // `( )` counted right: no `)` closes more than was opened (a `case` pattern does).
  const balanced = segments.every((x) => x.depth >= 0);
  return { end, places: settle(places), after: settle(merge(places, stayed)), breakAt, vars, cds, moves, movesTop: movesTop || !balanced, code };
}

// Steps that read and print but never add or change files: with only these before a search, what is on disk
// now is what the search will see.
const READ_ONLY = new Set([
  '', 'echo', 'printf', 'ls', 'pwd', 'cd', 'pushd', 'popd', 'true', 'false', ':', 'test', '[', '[[', 'exit', 'wc', 'head', 'tail', 'sort', 'uniq',
  'cut', 'tr', 'nl', 'cat', 'less', 'more', 'column', 'diff', 'cmp', 'comm', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'jq',
  'date', 'which', 'type', 'sleep', 'basename', 'dirname', 'realpath', 'readlink', 'stat', 'file', 'du', 'df', 'wait',
  'tac', 'rev', 'fold', 'paste', 'join', 'od', 'strings', 'seq', 'tree', 'fd', 'expr', 'whoami', 'id', 'uname', 'hostname',
  'ps', 'pgrep', 'lsof', 'md5', 'md5sum', 'shasum', 'sha1sum', 'sha256sum', 'cksum', 'dig', 'host', 'nslookup', 'mdfind', 'mdls',
  // Loop words and shell settings: they touch no file (the steps inside a loop are looked at one by one).
  'for', 'select', 'done', 'fi', 'case', 'esac', 'read', 'break', 'continue', 'shift', 'set', 'export', 'unset', 'local', 'return',
]);
const GIT_READ_ONLY = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'ls-remote', 'grep', 'blame', 'branch', 'remote', 'describe',
  'shortlog', 'fetch', 'tag', 'config', 'cat-file', 'rev-list', 'merge-base', 'symbolic-ref', 'for-each-ref', 'reflog', 'show-ref',
  'show-branch', 'count-objects', 'check-ignore', 'check-attr', 'var', 'version', 'help', 'name-rev', 'cherry', 'range-diff',
  'whatchanged', 'diff-tree', 'diff-files', 'diff-index', 'add',
]);
// `gh <group> <action>` that only print (gh api, gh search and gh status print whatever they are asked).
const GH_READ_ONLY = {
  pr: ['view', 'list', 'diff', 'checks', 'status'], issue: ['view', 'list', 'status'], run: ['view', 'list', 'watch'],
  workflow: ['view', 'list'], repo: ['view', 'list'], release: ['view', 'list'], gist: ['view', 'list'], label: ['list'],
  cache: ['list'], secret: ['list'], variable: ['list'], ruleset: ['view', 'list', 'check'], auth: ['status'],
};

/** A sed script that only prints, deletes or edits lines on the way out: no w/W (write), e (run), or s///w, s///e. */
function sedScriptPrintsOnly(s) {
  let i = 0;
  const n = s.length;
  const blanks = () => {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
  };
  // Past a delimited part (/re/, s/a/b/): false when it never ends.
  const delimited = (d) => {
    while (i < n && s[i] !== d) i += s[i] === '\\' ? 2 : 1;
    if (i >= n) return false;
    i++;
    return true;
  };
  // An address: a line number, first~step, $, /re/ or \cREc. Returns true, false (none there) or null (broken).
  const address = () => {
    if (/[0-9]/.test(s[i] ?? '')) {
      while (/[0-9~]/.test(s[i] ?? '')) i++;
      return true;
    }
    if (s[i] === '$') {
      i++;
      return true;
    }
    if (s[i] === '/' || (s[i] === '\\' && i + 1 < n)) {
      if (s[i] === '\\') i++;
      const d = s[i++];
      if (!delimited(d)) return null;
      while (/[IM]/.test(s[i] ?? '')) i++;
      return true;
    }
    return false;
  };
  while (i < n) {
    blanks();
    if (i >= n) break;
    if (';\n}'.includes(s[i])) {
      i++;
      continue;
    }
    const first = address();
    if (first === null) return false;
    if (first) {
      blanks();
      if (s[i] === ',') {
        i++;
        blanks();
        if (s[i] === '+' || s[i] === '~') {
          i++;
          while (/[0-9]/.test(s[i] ?? '')) i++;
        } else if (address() !== true) return false;
      }
    }
    blanks();
    while (s[i] === '!') {
      i++;
      blanks();
    }
    const c = s[i++];
    if (c === undefined) return false;
    if ('=dDgGhHlLnNpPqQxzF{'.includes(c)) {
      while (/[0-9 \t]/.test(s[i] ?? '')) i++; // q5, l 70
    } else if ('aic'.includes(c)) {
      while (i < n && s[i] !== '\n') i += s[i] === '\\' ? 2 : 1; // text to print, to the end of the line
    } else if ('btT:rR'.includes(c)) {
      while (i < n && s[i] !== '\n' && s[i] !== ';') i++; // a label, or a file it reads
    } else if (c === 's' || c === 'y') {
      const d = s[i++];
      if (d === undefined || d === '\n' || d === '\\' || !delimited(d) || !delimited(d)) return false;
      while (c === 's' && /[gpiImM0-9]/.test(s[i] ?? '')) i++;
      if (c === 's' && /[we]/.test(s[i] ?? '')) return false;
    } else return false; // w, W, e, or something the guard does not know
  }
  return true;
}

/** `sed -n '/a/,/b/p' file`, `sed 's/x/y/' file`: prints only. -i, -f, and scripts that write or run, are not. */
function sedPrintsOnly(args) {
  const scripts = [];
  let fromOption = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--expression' || /^-[nErusz]*e$/.test(a)) {
      scripts.push(args[++i] ?? '');
      fromOption = true;
    } else if (a.startsWith('--expression=')) {
      scripts.push(a.slice(13));
      fromOption = true;
    } else if (/^-[nErusz]+$/.test(a) || ['--quiet', '--silent', '--regexp-extended', '--null-data', '--separate', '--unbuffered', '--posix', '--sandbox', '--debug'].includes(a)) {
      continue;
    } else if (a.startsWith('-')) {
      return false; // -i (in place), -f (a script file), or one the guard does not know
    } else if (!fromOption && scripts.length === 0) scripts.push(a);
  }
  return scripts.length > 0 && scripts.every(sedScriptPrintsOnly);
}

// awk code that runs a command, writes a file, or loads code from a file (`@include "x.awk"`, gawk's `@load "ext"`).
const AWK_DOES_MORE = /\bsystem\s*\(|\|\s*getline|\b(print|printf)\b[^;{}\n]*[>|]|\bclose\s*\(|\bfflush\b|@(load|include)\b/;

/** awk that only prints: no -f, no in-place, no system(), pipes, `print > file` or code loaded from a file. */
function awkPrintsOnly(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-F' || a === '-v') i++;
    else if (/^-[Fv]./.test(a)) continue;
    else if (a === '--') return !AWK_DOES_MORE.test(args[i + 1] ?? '');
    else if (a.startsWith('-')) return false; // -f file, -i inplace, -e and the rest
    else return !AWK_DOES_MORE.test(a);
  }
  return false;
}

/**
 * curl that prints what it fetches: no -o/-O/-D/-c/-K (but -o /dev/null), no --output and friends, no @file, and
 * no `-w '%output{file}'` (curl 8.3 and later write the --write-out text to that file).
 */
function curlPrintsOnly(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('@') || /^[^-][^=]*=@/.test(a) || a.includes('%output{')) return false;
    if (a === '--output=/dev/null') continue;
    if ((a === '--output' || (/^-[A-Za-z]*o$/.test(a) && !/[OKDcJ]/.test(a.slice(1, -1)))) && args[i + 1] === '/dev/null') {
      i++;
      continue;
    }
    if (/^--(output|output-dir|remote-name|remote-name-all|remote-header-name|create-dirs|config|dump-header|cookie-jar|trace|trace-ascii|stderr|libcurl|etag-save|hsts|alt-svc)(=|$)/.test(a)) return false;
    if (/^-[^-]/.test(a) && /[oOKDcJ]/.test(a.slice(1))) return false;
  }
  return true;
}

/** git with its global options passed by (-C dir, --git-dir=x, --no-pager). -c and --exec-path may run anything. */
function gitCommand(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-c' || a.startsWith('--config-env') || a.startsWith('--exec-path')) return null;
    i += ['-C', '--git-dir', '--work-tree', '--namespace'].includes(a) ? 2 : 1;
  }
  return { sub: args[i] ?? '', rest: args.slice(i + 1) };
}

/** `git config` words (after `config`) that only read a setting: `user.name`, `--get x`, `--list`, `get x`. */
function gitConfigReads(rest) {
  // --unset, --add, --replace-all, --remove-section, --rename-section and --edit (an editor) change or run things.
  if (rest.some((a) => /^--(unset|add|replace|remove|rename|edit)/.test(a) || /^-[^-]*e/.test(a))) return false;
  if (rest.some((a) => /^(--get(-all|-regexp|-urlmatch|-color|-colorbool)?|--list|-l)$/.test(a))) return true;
  const plain = rest.filter((a) => !a.startsWith('-'));
  if (['get', 'list'].includes(plain[0])) return true;
  return plain.length === 1 && !['set', 'unset', 'edit', 'rename-section', 'remove-section'].includes(plain[0]);
}

/** A long option typed as any start of one of `names`, at least `min` letters (`--compress=sh` is --compress-program). */
function longOption(a, names, min) {
  if (!a.startsWith('--')) return false;
  const typed = a.slice(2).split('=')[0].toLowerCase();
  return typed.length >= min && names.some((n) => n.startsWith(typed));
}

/**
 * Options that make a program which only reads run another program or write a file: `less '+!sh x'`, a lesskey file
 * (it can set LESSOPEN), `sort --compress-program=sh`, `rg --pre ./x`, `ag --pager`, ugrep's `--filter`, `fd -x sh`,
 * `tree -R` (writes 00Tree.html files), `file -C` (writes a .mgc file). git has its own (gitRunsAnother).
 */
function runsViaOption(name, args) {
  if (name === 'less' || name === 'more') {
    // `+cmd` runs a command as each file opens (`+!cmd` a shell command); less takes any start of a long option.
    return args.some((a) => a.startsWith('+') || /^-[^-]*k/.test(a) || longOption(a, ['lesskey-file', 'lesskey-src', 'lesskey-content', 'log-file'], 1));
  }
  if (name === 'sort') return args.some((a) => longOption(a, ['compress-program'], 2) || longOption(a, ['output'], 1));
  if (name === 'rg') return args.some((a) => /^--(pre|pre-glob|hostname-bin)(=|$)/.test(a));
  if (name === 'ag') return args.some((a) => longOption(a, ['pager'], 3));
  if (GREP_NAMES.has(name)) return args.some((a) => /^(--(filter|pager|view|format-open|config|save-config)(=|$)|---)/.test(a));
  if (name === 'fd') return args.some((a) => /^--exec(-batch)?(=|$)/.test(a) || /^-[^-]*[xX]/.test(a));
  if (name === 'tree') return args.some((a) => /^-[^-]*R/.test(a));
  if (name === 'file') return args.some((a) => /^-[^-]*C/.test(a) || longOption(a, ['compile'], 2));
  return false;
}

// git options that run another program: `fetch --upload-pack='sh x'`, `ls-remote --exec=x`, `grep --open-files-in-pager`,
// `diff --ext-diff`. git takes any start of a long option that fits only one (`--upload`, `--open`).
const GIT_RUNS = ['upload-pack', 'receive-pack', 'exec', 'open-files-in-pager', 'ext-diff'];

/** Does a read-only git command run another program, or change a setting that makes a later one run it? */
function gitRunsAnother({ sub, rest }) {
  if (rest.some((a) => longOption(a, GIT_RUNS, 2))) return true;
  if (sub === 'grep' && rest.some((a) => /^-[^-]*O/.test(a))) return true; // -O[pager]
  if (sub === 'ls-remote' && rest.some((a) => /^-[^-]*u/.test(a))) return true; // -u <upload-pack>
  return sub === 'config' && !gitConfigReads(rest);
}

// Variables that make a program which only reads run another one (`LESSOPEN='|sh x %s' less a`, `GIT_EXTERNAL_DIFF=x
// git diff`, `PATH=.:$PATH ls`, LD_PRELOAD), or take its settings from another file (HOME, XDG_CONFIG_HOME,
// RIPGREP_CONFIG_PATH, GIT_DIR). zsh's `path` and `fpath` arrays are PATH and where functions load from.
const RUNS_VIA_VARIABLE =
  /^(PATH|path|fpath|module_path|ENV|BASH_ENV|ZDOTDIR|HOME|XDG_\w+|PROMPT_COMMAND|PS[0-4]|SHELLOPTS|BASHOPTS|LD_\w+|DYLD_\w+|LESS\w*|MORE|\w*PAGER|\w*EDITOR|VISUAL|\w*BROWSER|GIT_\w+|SSH_\w+|GH_\w+|RIPGREP_CONFIG_PATH|CURL_HOME|GREP_OPTIONS|TAR_OPTIONS)$/;

/** Does this word (`NAME=value`, `NAME+=value`) set such a variable? A pager set to cat or less runs nothing new. */
function setsRunner(word) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=(.*)$/s.exec(word);
  if (!m || !RUNS_VIA_VARIABLE.test(m[1])) return false;
  return !(/PAGER$/.test(m[1]) && /^((cat|less|more)(\s+-[A-Za-z]+)*)?$/.test(m[3]));
}

/** Does a step set a variable that may make a reading program run another: `X=v prog`, `export X=v`, `read X`, `printf -v X`? */
function setsRunnerVariable(before, name, args) {
  if (before.some(setsRunner)) return true;
  if (['export', 'declare', 'typeset', 'local', 'readonly', 'let'].includes(name)) {
    // `declare -n ref=PATH`: a name that points at another variable may set that one later.
    if (['declare', 'typeset', 'local'].includes(name) && args.some((a) => /^[-+][A-Za-z]*n/.test(a))) return true;
    return args.some(setsRunner);
  }
  if (['read', 'mapfile', 'readarray', 'getopts'].includes(name)) return args.some((a) => !a.startsWith('-') && RUNS_VIA_VARIABLE.test(a));
  if (name !== 'printf') return false;
  const v = args.findIndex((a) => /^-v/.test(a));
  return v !== -1 && RUNS_VIA_VARIABLE.test(args[v] === '-v' ? (args[v + 1] ?? '') : args[v].slice(2));
}

// Where output may go and still only be shown or thrown away: the screen, /dev/null, another stream.
const SHOWN_OR_DROPPED = /^(\/dev\/(null|stdout|stderr|tty|fd\/[12])|&[012]?-?)$/;
// Read-only programs that write a file when given -o (`sort -o out.txt`, `tree -o out.txt`, `less -o log`).
const OUTPUT_FILE_FLAG = new Set(['sort', 'tree', 'mdfind', 'less', 'more']);
// `$( )`, backticks, `<( )` and `>( )` run another command, wherever they are typed: in double quotes, in
// `${X:-$(cmd)}`, even in single quotes when a later step reads the value as arithmetic (`N='a[$(cmd)]'; echo ${a[$N]}`).
const SUBSTITUTION = /\$\(|`|[<>]\(/;

/**
 * A step's words that only read and print (see READ_ONLY). One that writes its output to a file is not, nor one
 * that runs another command ($( ), backticks, a process substitution, an option such as `less +!cmd`) or sets a
 * variable that can make a reading program run one (`LESSOPEN=...`, `export GIT_SSH_COMMAND=...`).
 */
function readOnlyWords(words, raws) {
  if ((raws ?? words).some((w) => SUBSTITUTION.test(w))) return false;
  const writesFile = words.some((w, j) => {
    if (w !== '>' || (raws && raws[j] !== '>')) return false;
    let t = j + 1;
    while (words[t] === '>') t++;
    return words[t] === undefined || !SHOWN_OR_DROPPED.test(words[t]);
  });
  if (writesFile) return false;
  const { name, args, at } = programOf(words);
  if (setsRunnerVariable(words.slice(0, at), name, args)) return false;
  if (args.some((a) => /^--(output|output-file|out-file|log-file|logfile)(=|$)/.test(a))) return false;
  if (OUTPUT_FILE_FLAG.has(name) && args.some((a) => /^-[A-Za-z]*[oO]/.test(a))) return false;
  // `uniq in out` writes its second file.
  if (name === 'uniq' && args.filter((a) => !a.startsWith('-')).length > 1) return false;
  // A comment (`# check the routes`): the shell runs nothing there. Anything the splitter cut off it is judged on its own.
  if (name.startsWith('#')) return true;
  if (runsViaOption(name, args)) return false;
  if (name === 'git') {
    const git = gitCommand(args);
    return git !== null && GIT_READ_ONLY.has(git.sub) && !gitRunsAnother(git);
  }
  if (name === 'gh') {
    const plain = args.filter((a) => !a.startsWith('-'));
    if (['api', 'search', 'status'].includes(plain[0])) return true;
    return Object.hasOwn(GH_READ_ONLY, plain[0] ?? '') && GH_READ_ONLY[plain[0]].includes(plain[1]);
  }
  if (name === 'sed') return sedPrintsOnly(args);
  if (['awk', 'gawk', 'mawk', 'nawk'].includes(name)) return awkPrintsOnly(args);
  if (name === 'curl') return curlPrintsOnly(args);
  // `command -v node`: only looks a name up.
  if (name === '-v' || name === '-V') return true;
  // `xargs cat`, `xargs grep -l x`: the program it runs decides.
  if (name === 'xargs') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += /^-[nIPLdEsa]$/.test(args[i]) ? 2 : 1;
    return i < args.length && readOnlyWords(args.slice(i), null);
  }
  // `find . -name x` only lists; -delete, -exec and -fprint change things or run other programs.
  if (name === 'find') return !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(a));
  return READ_ONLY.has(name);
}

/**
 * Does a step run a command inside it? The splitter ends a step where `$(` or a backtick starts (and keeps none of
 * what runs there when it is in double quotes: `echo "$(sh run.sh)"`), and where `<(` or `>(` starts.
 */
function substitutes(seg) {
  if (seg.sep === '$(' || seg.sep === '`') return true;
  const last = seg.words[seg.words.length - 1];
  return seg.sep === '(' && (last === '<' || last === '>');
}

const readOnlyStep = (seg) => !substitutes(seg) && readOnlyWords(seg.words, seg.raws);

// ---------- links into the keys folder ----------

// Programs that only look at a name or a folder listing, and ones that act on a link itself, not where it leads.
const LOOK_ONLY = new Set(['ls', 'stat', 'test', '[', '[[', 'dir', 'du', 'pwd', 'cd', 'file', 'readlink', 'realpath']);
const ON_THE_LINK = new Set(['rm', 'unlink', 'mv']);

/**
 * A link with a harmless name that leads into the keys folder or to a keys file: `cd link && cat *`, `cat link`,
 * `tar cf - link`, `cat link/*`, `chmod 644 link`. Only the real paths show it. Returns false, true or a reason.
 */
function throughLinks(seg, prog, here, homes, home, env) {
  const realHere = here === null ? null : realOf(here);
  if (realHere !== null && keysPlace(realHere, homes) === 'inside' && keysPlace(here, homes) !== 'inside') {
    if (LOOK_ONLY.has(prog.name) || prog.name === 'mkdir') return false;
    if (!HARM_PROGS.has(prog.name)) return true;
    // rm or chmod in the keys folder: read as if the shell stood in it by its own name.
    const at = homes.find((h) => fold(realHere) === fold(h) || fold(realHere).startsWith(`${fold(h)}/`));
    return harmsKeysFile(prog, at === undefined ? home : home + realHere.slice(at.length), home);
  }
  const tightens = prog.name === 'chmod' && prog.args.some((a) => TIGHT_MODE.test(a));
  const backups = homes.map((h) => fold(`${h}/backups`));
  const inBackupsReal = (p) => backups.some((b) => fold(p) === b || fold(p).startsWith(`${b}/`));
  let checked = 0;
  for (let j = prog.at; j < seg.words.length && checked < 64; j++) {
    let w = seg.words[j];
    if (w === '<' || w === '>') continue;
    const flag = /^--?[A-Za-z][\w-]*=(.+)$/.exec(w);
    if (flag) w = flag[1];
    else if (w.startsWith('-')) continue;
    if (w === '' || w.includes('\0') || /[$`]/.test(w) || /^~[^/]/.test(w)) continue;
    const x = expandHome(w);
    const absolute = x.startsWith('/');
    if (!absolute && here === null) continue;
    checked++;
    const wild = x.search(/[*?[{]/);
    if (wild !== -1) {
      // A wildcard names entries of the folder before it: `link/*` lists the keys folder.
      const cut = x.lastIndexOf('/', wild);
      const fixed = cut === -1 ? here : absolute ? x.slice(0, cut) || '/' : `${here}/${x.slice(0, cut)}`;
      const realFixed = realOf(fixed);
      if (realFixed !== null && keysPlace(realFixed, homes) === 'inside' && keysPlace(norm(path.posix.normalize(fixed)), homes) !== 'inside' && !LOOK_ONLY.has(prog.name)) return true;
      continue;
    }
    const joined = absolute ? x : `${here}/${x}`;
    const real = realOf(joined);
    if (real === null) continue;
    const logical = norm(path.posix.normalize(joined));
    if (real === logical) continue; // no link on the way: the name checks see it as it is
    const onLink = LOOK_ONLY.has(prog.name) || (ON_THE_LINK.has(prog.name) && !w.endsWith('/')) || tightens;
    if (keysPlace(logical, homes) === 'inside') continue; // named by its keys-folder path: the folder checks see it
    if (inBackupsReal(real)) {
      if (!BACKUP_OK.has(prog.name) && !isNodeScriptRun(prog, env)) return BACKUPS_REASON;
      continue;
    }
    const isKeysFolder = homes.some((h) => fold(h) === fold(real));
    // A keys file behind another name, or any keys file in the keys folder (`app/.env.local` linked to secrets.env).
    const keysFile = isKeysFileName(real) && (!isKeysFileName(logical) || keysPlace(real, homes) === 'inside');
    const hidden = keysFile || (isTokenFile(real) && !isTokenFile(logical));
    if ((isKeysFolder || hidden) && !onLink) return true;
  }
  return false;
}

// ---------- the Bash verdict ----------

/**
 * Read one command line. Returns { sure, unsure, first }: each false or a refusal (true or a reason).
 * `sure` refusals stand on their own: a keys file, the environment or a login file that would surely be shown.
 * `unsure` ones are refused only when the old reading refuses the command too (see bashDenies).
 * `legacy`: the old reading (no heredocs, the old search rule, no links or cd folders followed), whose every
 * refusal counts as unsure.
 */
// Heredoc readers that write their text out (`cat > run.sh`), and steps that may run a file the command wrote:
// shells, interpreters, make and the like, and SQL clients (psql runs `\! cmd`).
const WRITTEN_BY = new Set(['cat', 'tee']);
const RUNS_FILES = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'source', '.', 'eval', 'exec', 'env', 'xargs', 'timeout', 'watch', 'nohup',
  'python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun', 'tsx', 'ts-node', 'osascript', 'pwsh', 'powershell',
  'make', 'gmake', 'just', 'npm', 'npx', 'pnpm', 'yarn', 'psql', 'sqlite3',
]);
// Programs that run a script file only when given one with -f (`sed -f x.sed`, `jq -f x.jq`).
const RUNS_SCRIPT_FILE = new Set(['sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'jq']);

/** May this step run a script file (`bash run.sh`, `./run.sh`, `source run.sh`, `python3 run.py`, `make`)? */
function runsFile(seg) {
  const prog = programOf(seg.words);
  if (RUNS_SCRIPT_FILE.has(prog.name) && prog.args.some((a) => /^-[A-Za-z]*f/.test(a) || /^--(file|from-file)\b/.test(a))) return true;
  return RUNS_FILES.has(prog.name) || (seg.words[prog.at] ?? '').includes('/') || seg.words.some((w) => w !== '.' && RUNS_FILES.has(baseName(w).toLowerCase()));
}

// Files git (and the ssh it starts) reads settings from or runs as hooks: written there, a later git command (even
// `git status` or `git fetch`) may run what the text says. A repo may keep its hooks outside .git (core.hooksPath):
// in .husky, .githooks or a hooks folder at its top.
const GIT_RUNS_FROM = /(^|\/)(\.git(\/|$)|\.git(config|attributes|modules)$|\.config\/git\/|\.ssh\/|\.husky\/|[^/]*git[^/]*hooks?\/)|^(\.\/)?hooks\//i;
// Steps that change what a later command name runs: after one of these any step may run the written file.
const RENAMES_COMMANDS = new Set(['alias', 'hash', 'enable', 'trap', 'eval', 'source', '.']);
// A word that sets a variable: `PAGER=x`, `PATH+=:.`, `a[1]=x`.
const SETS_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * Does this step set a variable (`PAGER=...`, `export LESSOPEN=...`, `GIT_SSH_COMMAND=... git fetch`) or a git
 * setting (`git config core.fsmonitor ...`)? Either can make a program that only reads run another file.
 */
function changesSettings(seg) {
  const prog = programOf(seg.words);
  if (seg.words.slice(0, prog.at).some((w) => SETS_VARIABLE.test(w))) return true;
  if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(prog.name) && prog.args.some((a) => SETS_VARIABLE.test(a))) return true;
  if (prog.name !== 'git') return false;
  const git = gitCommand(prog.args);
  if (git === null || git.sub !== 'config') return false;
  // Reading a setting (`git config user.name`, `git config --get x`, `git config --list`) changes nothing.
  return !gitConfigReads(git.rest);
}

/** The files a cat or tee step writes: where its `>` redirects point, and the names tee is given. */
function writtenFiles(seg) {
  const { words, raws } = seg;
  const prog = programOf(words);
  const out = [];
  for (let j = prog.at + 1; j < words.length; j++) {
    if ((words[j] === '<' || words[j] === '>') && (!raws || raws[j] === words[j])) {
      const write = words[j] === '>';
      while (words[j + 1] === '<' || words[j + 1] === '>') j++;
      j++; // the file, stream or end word it points at
      if (write && j < words.length) out.push(words[j]);
    } else if (prog.name === 'tee' && !words[j].startsWith('-')) out.push(words[j]);
  }
  return out;
}

/**
 * May text that cat or tee writes to a file from a heredoc run as commands? It is plain data only when nothing
 * follows, or every step that may run after the file is written only reads and prints (readOnlyStep). So
 * `bash x.sh`, `$SHELL x.sh`, `B=bash; $B x.sh`, `PATH=.:$PATH x.sh`, `$0 x.sh`, awk's system() and `git commit`
 * after a hook was written all count, as do any step that may run a file at all (runsFile), a git command after a
 * write where git reads hooks or settings, a step that changes what a command name runs (alias, trap, PATH, a
 * function), and one, anywhere in the command, that sets a variable or a git setting (changesSettings).
 * Text written into a shell start-up or settings file (ENV_SETTING_FILE) runs in a later shell or session: it is
 * read as commands even when nothing follows.
 */
function writtenTextRuns(segments, raw) {
  const owners = new Set();
  for (const s of segments) if (s.heredoc === true && WRITTEN_BY.has(s.reader)) owners.add(s.ownerAt ?? -1);
  if (owners.size === 0) return false;
  const steps = segments.map((s, j) => ({ s, j })).filter(({ s }) => s.heredoc !== true);
  // A program word the guard cannot read (`$SHELL x.sh`, `"$(command -v sh)" x.sh`) may be a shell.
  const unread = (s) => /[$`]/.test(s.raws?.[programOf(s.words).at] ?? '');
  const runsAny = (s) => runsFile(s) || RENAMES_COMMANDS.has(programOf(s.words).name) || unread(s) || changesSettings(s);
  if (steps.some(({ s, j }) => !owners.has(j) && runsAny(s))) return true;
  if (/(^|[\s;&|(])(PATH|path)\+?=/.test(raw)) return true;
  for (const k of owners) {
    if (k < 0) return true; // the command it is fed to is not known: read it the old way
    const written = writtenFiles(segments[k]).map((f) => norm(f));
    if (written.some((f) => ENV_SETTING_FILE.test(f))) return true; // `cat >> ~/.zshrc <<'EOF'`

    const intoGit = written.some((f) => GIT_RUNS_FROM.test(f));
    const names = new Set(written.map((f) => baseName(f).toLowerCase()));
    // A step written before the file may still run after it: in a loop, in the background or in a function.
    const anyOrder = interleaves(segments, raw, k);
    for (const { s, j } of steps) {
      // Another cat or tee that writes its own heredoc text only writes text: it runs nothing.
      if (owners.has(j) || (j < k && !anyOrder)) continue;
      const name = programOf(s.words).name;
      if (!readOnlyStep(s) || names.has(name) || (intoGit && name === 'git')) return true;
    }
  }
  return false;
}

// The shell's own words: `if (cmd)` is not a function named if.
const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'for', 'case', 'esac', 'select', 'time', 'in', 'function', 'coproc']);

/**
 * Can steps written after the search at segment k run before it, or while it runs? They can when it sits in a
 * loop or a { } group (a function body, called later), or when the command defines a function or runs something
 * alongside (a background `&`, a process substitution, a coproc); in a plain chain they cannot.
 */
function interleaves(segments, raw, k) {
  const alongside = segments.some((s) => {
    if (s.heredoc) return false;
    const last = s.words[s.words.length - 1];
    // `name() {`, `function name`, `coproc`, `x & y`, `<(cmd)`
    const defines = s.sep === '(' && s.words.length === 1 && /^[A-Za-z_][\w.:-]*$/.test(s.words[0]) && !RESERVED_WORDS.has(s.words[0]);
    return defines || s.words[0] === 'function' || s.words[0] === 'coproc' || s.sep === '&' || (s.sep === '(' && (last === '<' || last === '>'));
  });
  // `(grep -r x .) & cp ...`: the `&` after a `)` ends no segment of its own.
  if (alongside || /\)\s*&(?![&>])/.test(raw)) return true;
  let level = 0;
  for (let j = 0; j <= k; j++) {
    if (segments[j].heredoc) continue;
    for (const w of segments[j].words) {
      if (['for', 'while', 'until', 'select', '{'].includes(w)) level++;
      else if (w === 'done' || w === '}') level--;
      else if (!['do', 'then', 'else', 'elif', 'if', '!', 'time'].includes(w)) break;
    }
    if (level < 0) return true; // more closed than opened: not a shape this reading knows
  }
  return level > 0;
}

/**
 * `for NAME in a b c; do ... done` right around the search at segment k, with plain words to go through:
 * { name, values }, or null. The loop must be the innermost compound command there, its words must expand to
 * known values that are not options or wildcards, and no other step anywhere may set NAME (a function, `read`).
 */
function forLoopAt(segments, k, vars) {
  const open = [];
  for (let j = 0; j <= k; j++) {
    const s = segments[j];
    if (s.heredoc) continue;
    for (let w = 0; w < s.words.length; w++) {
      const word = s.words[w];
      if (s.raws?.[w] !== word) break; // a quoted or escaped word is not a shell keyword
      if (OPEN_WORDS.has(word)) open.push({ word, j, w });
      else if (CLOSE_WORDS.has(word)) open.pop();
      else if (!['then', 'do', 'else', 'elif', '!', 'time'].includes(word)) break;
    }
  }
  const top = open[open.length - 1];
  if (top === undefined || top.word !== 'for' || top.j === k) return null;
  const head = segments[top.j];
  const name = head.words[top.w + 1] ?? '';
  const after = segments[top.j + 1];
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || head.words[top.w + 2] !== 'in' || head.unsafe || ![';', '\n'].includes(head.sep)) return null;
  if (after === undefined || after.words[0] !== 'do' || after.raws?.[0] !== 'do') return null;
  const raws = head.raws.slice(top.w + 3);
  if (raws.length === 0 || raws.length > 16) return null;
  const values = [];
  for (const raw of raws) {
    const r = expandWord(raw, vars);
    if (r === null || r.glob || r.value === '' || r.value.startsWith('-')) return null;
    values.push(r.value);
  }
  if (segments.some((s, i) => i !== top.j && !s.heredoc && (setsName(s.words, name) || setsUnknownName(s)))) return null;
  return { name, values };
}

/**
 * Is what is on disk now what the search at segment k will see? No step before it may add, change or link files,
 * the plain `cd x &&` and `NAME=value;` steps it starts with included (`N='a[$(cp ...)]'` runs when a later
 * `echo ${a[$N]}` reads it). Steps after it count only when they may run first (see interleaves) or alongside it:
 * the rest of its own pipe or command, up to the next `;`, `&&`, `||` or new line outside a loop or group it pipes
 * into (`grep -r x . | while read l; do ...; done`).
 */
function trustsDisk(segments, k, interleaved) {
  const ENDS = [';', '\n', '&&', '||', undefined];
  let open = !ENDS.includes(segments[k].sep);
  let level = 0;
  for (let j = 0; j < segments.length; j++) {
    const s = segments[j];
    if (j === k || s.heredoc === true) continue;
    if (j > k && !interleaved) {
      if (!open) continue;
      level += nesting(s.words);
      open = level > 0 || !ENDS.includes(s.sep);
    }
    if (!readOnlyStep(s)) return false;
  }
  return true;
}

function scanCommand(raw, env, cwd, legacy) {
  // `first`: the reason found first, shown whichever kind of refusal decides.
  const found = { sure: false, unsure: false, first: false };
  const sure = (r) => {
    if (found.first === false) found.first = r;
    if (legacy) {
      if (found.unsure === false) found.unsure = r;
    } else if (found.sure === false) found.sure = r;
  };
  const maybe = (r) => {
    if (found.first === false) found.first = r;
    if (found.unsure === false) found.unsure = r;
  };
  const done = () => found.sure !== false || (legacy && found.unsure !== false);

  if (/\/proc\/[^\s'"]*\/environ/.test(raw)) {
    sure(true);
    return found;
  }
  const segments = splitCommand(raw, { heredocs: !legacy });
  if (setsSwitch(segments, legacy)) {
    sure(true);
    return found;
  }
  // One plain `node <plugin script>` / `npm run` / `npx next` is trusted: those handle keys
  // themselves and print no values. Anything chained or redirected is not.
  if (isTrustedInvocation(segments, env)) return found;
  const home = shipyardHome(env);
  const homes = legacy ? [home] : keysFolders(home);
  const insideHome = (d) => d !== null && (d === home || d.startsWith(`${home}/`) || /(^|\/)\.shipyard(\/|$)/.test(d));

  // The Bash tool keeps its folder between calls, and `cd` changes it inside one command.
  // While the shell is in ~/.shipyard, only folder-level commands are fine: `cat *` would show secrets.env.
  let here = cwd ? resolveDir(cwd, null, home) : null;
  // `cd <folder> &&` and `NAME=value;` at the start of the command, followed by the new reading.
  const start = legacy ? null : commandStart(segments, here, env, raw);
  // `cat > run.sh <<'EOF' ... EOF` followed by `bash run.sh`, `$SHELL run.sh` or anything else that does more than
  // read and print: that text is commands after all.
  const runsText = !legacy && writtenTextRuns(segments, raw);
  // Where the old reading has the shell: every cd counted in turn, those in text the command writes and runs too.
  // That text is looked at from there, so its own `cd ~/.shipyard && cat *` is seen.
  let oldHere = here;
  // A `#` that may start a comment: a `(` in it is not a subshell the shell sees.
  const comments = /(^|[\s;&|()])#/.test(raw);

  for (let k = 0; k < segments.length; k++) {
    const seg = segments[k];
    const prog = programOf(seg.words);
    // A heredoc line is text a program like cat or python reads, not a command the shell runs.
    // Its words still go through the login-file, keys-file, name, wildcard and folder checks below.
    // Text the command writes and then runs gets every check, as the old reading gave it, and only refusals
    // the old reading shares stand there (`hit`), since its lines run in another shell, from a folder we can't be sure of.
    const ran = runsText && seg.heredoc === true && WRITTEN_BY.has(seg.reader);
    const data = seg.heredoc === true && !ran;
    const hit = ran ? maybe : sure;
    // `. run.sh` runs the written text in this shell: a cd in it moves this shell too.
    if (runsText && !seg.heredoc && (prog.name === '.' || prog.name === 'source')) here = oldHere;
    // The folder this step runs in: the written text's own, or this shell's.
    const at = ran ? oldHere : here;
    if (seg.printsEnv) sure(true); // a script fed to python or node that prints the whole environment
    if (!data && printsEnvironment(prog, seg.words)) hit(true);
    if (done()) return found;
    // A CLI login file, named whole or relative to the folder the shell is in (`cd ~/.config/gh && cat hosts.yml`).
    if (!onlyTouchesName(prog) && seg.words.some((w) => isTokenFile(expandHome(w)) || (at !== null && !w.startsWith('-') && isTokenFile(resolveDir(w, at, home) ?? '')))) {
      // Text written to a file only names it; a script fed to python or node reads it.
      if (!data || Object.hasOwn(HEREDOC_SCRIPTS, seg.reader ?? '')) hit(true);
      else maybe(true);
      if (done()) return found;
    }

    if (!data && (prog.name === 'cd' || prog.name === 'pushd')) {
      const target = prog.args.find((a) => !a.startsWith('-') || a === '-');
      const moved = (from) => (target === undefined ? null : target === '-' ? from : resolveDir(target, from, home));
      oldHere = moved(oldHere);
      // A cd in text another shell runs moves that shell (oldHere), not this one.
      if (!ran) here = start?.cds.has(k) ? start.cds.get(k) : moved(here);
      continue;
    }

    if (!legacy && !data) {
      const linked = throughLinks(seg, prog, at, homes, home, env);
      if (linked !== false) {
        hit(linked);
        if (done()) return found;
      }
    }

    if (harmsKeysFile(prog, at, home)) maybe(true);
    if (insideHome(at) && !DIR_OK.has(prog.name)) hit(true);
    if (done()) return found;

    // Backups hold users' personal data: no program that could print or copy them may be pointed at that folder.
    if (!BACKUP_OK.has(prog.name) && !isNodeScriptRun(prog, env) && seg.words.some((w) => inBackups(w, env))) {
      maybe(BACKUPS_REASON);
      if (done()) return found;
    }

    // The whole keys folder, or a wildcard inside it, would show secrets.env.
    const pointsAtFolder = seg.words.some((w) => {
      const x = expandHome(w).replace(/\/+$/, '');
      if (x === home || /(^|\/)\.shipyard$/.test(x)) return true;
      const inside = x.startsWith(`${home}/`) ? x.slice(home.length + 1) : /(^|\/)\.shipyard\/(.*)$/.exec(x)?.[2];
      if (inside !== undefined && /[*?[{$`]/.test(inside)) return true;
      // A wildcard in the folder's own name: ~/.shipyar?/*, ~/.s*/*, ~/.[s]hipyard
      return reachesHome(w, home, at) !== null;
    });
    if (pointsAtFolder && !DIR_OK.has(prog.name)) {
      maybe(true);
      if (done()) return found;
    }

    // A wildcard can spell a keys file without naming it: `cat .e*`, `cat .en[v].local`, `cat s*`.
    if (!DIR_OK.has(prog.name) && !onlyTouchesName(prog)) {
      const inShipyard = insideHome(at);
      const hit = withoutExclusions(seg.words).words.some((w) => !/^(\[|\[\[|\]|\]\]|\{|\})$/.test(w) && globMatchesSecret(w, inShipyard || insideHome(resolveDir(w.slice(0, w.lastIndexOf('/') + 1) || '.', at, home))));
      if (hit) {
        maybe(true);
        if (done()) return found;
      }
    }

    // `find ~ -type f -exec cat {} +` (or `| xargs cat`) walks into the keys folder from above.
    if (!data && prog.name === 'find') {
      const roots = [];
      for (const a of prog.args) {
        if (a.startsWith('-') || a === '!' || a === '(') break;
        roots.push(a);
      }
      const walksIn = (roots.length ? roots : ['.']).some((r) => aboveHome(resolveDir(r, at, home), home) || resolveDir(r, at, home) === home);
      const runs = prog.args.some((a) => /^-(exec|execdir|ok|okdir)$/.test(a)) || segments.some((s) => ['xargs', 'parallel'].includes(programOf(s.words).name));
      if (walksIn && runs) {
        maybe(true);
        if (done()) return found;
      }
    }

    // Recursive searches ignore .gitignore and walk straight into .env files.
    if (!data) {
      if (!legacy && GREP_NAMES.has(prog.name) && grepRecursive(prog.args, true)) {
        let v = 'unsure';
        try {
          const trustDisk = trustsDisk(segments, k, interleaves(segments, raw, k));
          // Every folder the shell may be in: refused for sure only where it is when every cd worked.
          const places = ran ? [{ here: null, sure: false }] : k > start.breakAt ? start.after : start.places;
          const vars = ran ? new Map() : varsAt(segments, start, k);
          // `for d in src public; do grep -rn x "$d"; done`: the search is judged once for each word.
          const loop = ran || start.code ? null : forLoopAt(segments, k, vars);
          const runs = loop === null ? [vars] : loop.values.map((value) => Object.assign(new Map([...vars, [loop.name, value]]), { split: vars.split }));
          const judge = (steady) => {
            let out = 'safe';
            for (const each of runs) {
              for (let i = 0; i < places.length && out !== 'keys'; i++) {
                const loc = { here: places[i].here, sure: steady && places[i].sure, vars: each };
                const w = grepSearch(seg, prog, loc, homes, trustDisk);
                if (w === 'keys' && i === 0) out = 'keys';
                else if (w !== 'safe') out = 'unsure';
              }
            }
            return out;
          };
          v = judge(!start.moves);
          // `(cd app) && grep -r x .` searches where the shell already was: a cd inside ( ) moves only that subshell.
          // A `(` the shell does not see (in a comment) must never make a search look safe: then it may only refuse.
          if (v === 'unsure' && start.moves && !start.movesTop && seg.depth === 0) {
            const steady = judge(true);
            if (steady === 'keys' || (steady === 'safe' && !comments)) v = steady;
          }
        } catch {
          // unsure
        }
        const hidden = optionValues(prog.args, ['--exclude'], []).some(hidesEnvFiles);
        if (v === 'keys') hit(REASON + (hidden ? TIP_KEYS : TIP));
        else if (v === 'unsure') maybe(REASON + TIP);
      } else if (searchesKeysFiles(prog)) {
        maybe(REASON + TIP);
      }
      if (done()) return found;
    }
  }

  const mention = mentionDenies(raw, segments, home);
  if (mention) maybe(mention);
  return found;
}

/** Does the command name a keys file anywhere outside a plain look at its name or a write into an app's .env file? */
function mentionDenies(raw, segments, home) {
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

/**
 * Returns false (fine), true (deny), or a string (deny, with a more specific reason).
 * `cwd` is the folder the shell is in when the command starts (Claude Code sends it).
 * A refusal the new reading is sure of stands. One it is unsure of stands only when the old reading refuses the
 * command too: the guard never blocks a command it let through before, unless it would surely show a key.
 */
function bashDenies(command, env, cwd) {
  const raw = String(command);
  const found = scanCommand(raw, env, cwd, false);
  if (found.sure !== false) return found.first;
  if (found.unsure === false) return false;
  return scanCommand(raw, env, cwd, true).unsure !== false ? found.first : false;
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
// Files whose contents set the environment of a later session, or run in it: Claude Code settings and shell start-up
// files (zsh, bash, sh, ksh, csh, fish, direnv).
const ENV_SETTING_FILE =
  /(^|\/)(settings(\.local)?\.json|\.(zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|profile|kshrc|mkshrc|cshrc|tcshrc|login|envrc)|config\.fish|fish\/conf\.d\/[^/]+\.fish|environment\.plist)$/i;

/** Does a Bash command create, write or set the switch (rather than look at it or delete it)? `legacy`: the old reading. */
function setsSwitch(segments, legacy = false) {
  // `cat >> ~/.zshrc <<'EOF' ... SHIPYARD_GUARD=off ... EOF`, `echo SHIPYARD_GUARD=off | tee -a ~/.zshrc`:
  // the switch named anywhere in a command that writes a settings or start-up file.
  const writesSettings = (seg) => {
    const prog = programOf(seg.words);
    const looks = prog.name === 'git' ? SWITCH_GIT_OK.has(prog.args.find((a) => !a.startsWith('-'))) : SWITCH_OK.has(prog.name);
    return seg.words.some((w, i) => ENV_SETTING_FILE.test(norm(w)) && (seg.words[i - 1] === '>' || !looks));
  };
  if (!legacy && segments.some((seg) => seg.words.some((w) => SWITCH_WORDS.test(w))) && segments.some(writesSettings)) return true;
  return segments.some((seg) => {
    if (!seg.words.some((w) => SWITCH_WORDS.test(w))) return false;
    if (seg.unsafe || seg.heredoc) return true; // heredoc text is written somewhere: it could set the switch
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
// Tightening is fine: chmod 600 / 400 / go-rwx keeps the file to its owner.
const TIGHT_MODE = /^(0?[46]00|go?-r?w?x?|og?-r?w?x?|u=rw?,go?=|a-rwx,u\+rw?)$/;

/** `rm ~/.shipyard/secrets.env`, `chmod 644 secrets.env`, `rm -rf ~/.shipyard`, `cd ~/.shipyard && rm *`. */
function harmsKeysFile(prog, here, home) {
  if (!HARM_PROGS.has(prog.name)) return false;
  if (prog.name === 'chmod' && prog.args.some((a) => TIGHT_MODE.test(a))) return false;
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
 * `env` is injectable for tests (CLAUDE_PLUGIN_ROOT, SHIPYARD_HOME). `until`: when looking through folders must
 * stop (a time in ms), shared by calls that decide one payload together; by default a second from now.
 */
export function evaluate(input, env = process.env, { until } = {}) {
  scanUntil = typeof until === 'number' ? until : Date.now() + SCAN_MAX_MS;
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

  // A path through a link is judged by where the link really leads (`config` -> ~/.shipyard/secrets.env).
  const linked = (p, folderCounts) => {
    try {
      return linkedPath(p, cwd, keysFolders(home), folderCounts);
    } catch {
      return null;
    }
  };

  if (FILE_TOOLS.has(tool)) {
    // Writing a key into the app's own .env file is fine (the Write tool shows nothing back).
    // Shipyard makes sure git ignores the file; reading or editing it stays blocked.
    if (tool === 'Write' && typeof ti.file_path === 'string' && writableEnvFile(ti.file_path, home) && !backupPath(ti.file_path)) {
      // A link named .env.local may lead to the keys file: where it really leads must be writable too.
      return writeTargetOk(fullPath(ti.file_path, cwd), home, keysFolders(home)) ? allow : deny;
    }
    for (const key of ['file_path', 'notebook_path', 'path']) {
      if (typeof ti[key] === 'string' && isTokenFile(ti[key])) return deny;
    }
    for (const key of ['file_path', 'notebook_path', 'path']) {
      // The same names a command may not read: `.env~` and `.env copy` too.
      if (typeof ti[key] === 'string' && isKeysFileName(ti[key])) return deny;
      if (typeof ti[key] === 'string' && backupPath(ti[key])) return backupsDeny;
      const via = typeof ti[key] === 'string' ? linked(ti[key], false) : null;
      if (via === 'backups') return backupsDeny;
      if (via === 'keys') return deny;
    }
    return allow;
  }

  if (SEARCH_TOOLS.has(tool)) {
    if (typeof ti.path === 'string' && isTokenFile(cwd && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) ? `${norm(cwd)}/${ti.path}` : ti.path)) return deny;
    // No path means "search the current folder". If that is ~/.shipyard, it searches the keys file.
    if ((cwdInHome || (cwd !== null && insideKeysFolder(realOf(fullPath(cwd, null)), keysFolders(home)))) && (typeof ti.path !== 'string' || ti.path === '')) return deny;
    // The backups folder is off limits to searches too (even a listing by pattern: use ls for names).
    if (typeof ti.path === 'string' && backupPath(ti.path)) return backupsDeny;
    for (const key of ['pattern', 'glob']) {
      if (typeof ti[key] === 'string' && inBackups(ti[key], env) && (tool === 'Glob' || key === 'glob')) return backupsDeny;
    }
    if (typeof ti.path === 'string') {
      if (isKeysFileName(ti.path)) return deny;
      const full = cwd && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) ? `${norm(cwd)}/${ti.path}` : ti.path;
      if (tool === 'Grep' && (sameOrInside(ti.path, home) || sameOrInside(path.posix.normalize(norm(full)), home))) return deny;
      if (cwdInHome && tool === 'Glob' && !/^([/~]|[A-Za-z]:[\\/])/.test(ti.path) && sameOrInside(path.posix.normalize(norm(full)), home)) return deny;
      const via = linked(ti.path, tool === 'Grep');
      if (via === 'backups') return backupsDeny;
      if (via === 'keys') return deny;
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
      if (isKeysFileName(ti[key]) || isTokenFile(ti[key])) return deny;
      if (backupPath(ti[key])) return backupsDeny;
      if (sameOrInside(ti[key], home)) return deny;
      const via = linked(ti[key], true);
      if (via === 'backups') return backupsDeny;
      if (via === 'keys') return deny;
    }
  }
  return allow;
}

/** A tool's path made absolute against the session folder (when it has one). */
function fullPath(p, cwd) {
  const s = norm(p);
  return cwd && !/^([/~]|[A-Za-z]:\/)/.test(s) ? `${norm(cwd)}/${s}` : expandHome(s);
}

function insideKeysFolder(real, homes) {
  return real !== null && homes.some((h) => fold(real) === fold(h) || fold(real).startsWith(`${fold(h)}/`));
}

/**
 * A tool's path that passes through a link: where it really leads decides. Returns 'keys' (a keys file, a
 * login file or the keys folder behind another name; with `folderCounts` anything in the keys folder),
 * 'backups', or null.
 */
function linkedPath(p, cwd, homes, folderCounts) {
  const full = fullPath(p, cwd);
  const real = realOf(full);
  if (real === null || real === norm(path.posix.normalize(full))) return null;
  if (isTokenFile(real) || isKeysFileName(real)) return 'keys';
  if (homes.some((h) => fold(real) === fold(`${h}/backups`) || fold(real).startsWith(`${fold(h)}/backups/`))) return 'backups';
  if (homes.some((h) => fold(h) === fold(real)) || (folderCounts && insideKeysFolder(real, homes))) return 'keys';
  return null;
}

/** May the Write tool write here: is the real file (through any link) an app's own .env file, not the keys file? */
function writeTargetOk(full, home, homes) {
  const real = realOf(full);
  if (real !== null) return writableEnvFile(real, home) && !insideKeysFolder(real, homes) && !isTokenFile(real);
  try {
    if (lstatSync(full).isSymbolicLink()) return false; // a link to a file that is not there yet: it would make that file
  } catch {
    // nothing there yet
  }
  return !insideKeysFolder(realOf(path.dirname(full)), homes);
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
