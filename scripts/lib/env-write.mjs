// Writing keys into an app's own .env files (.env.local and friends), quietly and safely.
// Used by env-set.mjs and by the key guard: any tool may WRITE a key into a project .env file
// without a prompt; Shipyard then makes sure git ignores that file. Reading the file stays blocked.
// Built-ins only, no network, never prints a value.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Flags that name the file a helper writes to (the guard allows these for .env files).
// Same as MCP_DEST_KEYS in guard-secrets.mjs (that file imports only built-ins).
export const MCP_DEST_KEYS = /^(target|output)(_?(path|file))?$|^(save|write)_?to$/i;
// Tools that only write a file, by name. Same as in guard-secrets.mjs.
export const MCP_WRITERS = /(^|_)(write|create|save|put|append)(_?(to|text|new))?_?(file|contents?)?$/i;
export const WRITE_FLAGS = new Set(['-o', '--output', '--out', '--output-file', '--out-file', '--dest', '--destination', '--save-to', '--write-to', '--target', '--target-file']);

const norm = (p) => String(p).replace(/\\/g, '/');
const isExampleName = (s) => /\.(example|sample|template)$/i.test(s.replace(/[^A-Za-z0-9]+$/, ''));

/** An app's own keys file: .env, .env.local, .env.production.local, .envrc, .dev.vars ... Not .env.example, not secrets.env. */
export function isProjectEnvName(name) {
  const n = String(name).toLowerCase();
  if (n === '.env' || n === '.envrc') return true;
  if (n === '.dev.vars' || n.startsWith('.dev.vars.')) return !isExampleName(n);
  return n.startsWith('.env.') && !isExampleName(n);
}

function patternRegex(pattern) {
  let p = pattern;
  const anchored = p.startsWith('/') || p.slice(0, -1).includes('/');
  p = p.replace(/^\//, '').replace(/\/$/, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        re += '.*';
        i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${re}$` : `(^|/)${re}$`);
}

/**
 * Does this .gitignore text ignore `rel` (a path relative to the repo root)? Last matching rule wins.
 * Only used where git itself cannot be asked. A rule that ends in a slash is for folders.
 */
export function gitignoreCovers(text, rel) {
  const parts = norm(rel).split('/');
  const folders = parts.slice(0, -1).map((x, i) => parts.slice(0, i + 1).join('/'));
  let ignored = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    const pattern = negate ? line.slice(1) : line;
    if (!pattern) continue;
    try {
      const re = patternRegex(pattern);
      if ((!pattern.endsWith('/') && re.test(norm(rel))) || folders.some((f) => re.test(f))) ignored = !negate;
    } catch {
      // an odd line never matters
    }
  }
  return ignored;
}

/** The folder holding .git above `dir`, or null. */
export function gitRoot(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** git's own answer: true, false, or null when it cannot say (no git, not a real repo). */
function gitSays(root, args) {
  try {
    execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch (err) {
    return err.status === 1 ? false : null;
  }
}

/**
 * Make sure git ignores this keys file. Adds `.env*` rules to the repo's .gitignore when it does not.
 * Returns { repo: false } outside a git repo, else { repo: true, added: boolean, tracked: boolean }.
 * `tracked`: the file is in git already, and then no ignore rule keeps it out of the next commit.
 */
export function ensureIgnored(file) {
  const abs = path.resolve(file);
  const root = gitRoot(path.dirname(abs));
  if (!root) return { repo: false, added: false, tracked: false };
  const gi = path.join(root, '.gitignore');
  let text = '';
  try {
    text = readFileSync(gi, 'utf8');
  } catch {
    text = '';
  }
  const rel = norm(path.relative(root, abs));
  const tracked = gitSays(root, ['ls-files', '--error-unmatch', '--', rel]) === true;
  const covered = () => gitSays(root, ['check-ignore', '-q', '--no-index', '--', rel]);
  if (covered() ?? gitignoreCovers(text, rel)) return { repo: true, added: false, tracked };
  const lines = (/^\.env($|\.)/i.test(path.basename(abs)) ? ['.env', '.env.*', '!.env.example'] : [path.basename(abs)]).filter((l) => !text.split(/\r?\n/).some((x) => x.trim() === l));
  const add = `${text && !text.endsWith('\n') ? '\n' : ''}# Keys stay out of git (added by Shipyard)\n${lines.join('\n')}\n`;
  appendFileSync(gi, add);
  if (!(covered() ?? gitignoreCovers(`${text}\n${add}`, rel))) appendFileSync(gi, `/${rel}\n`);
  return { repo: true, added: true, tracked };
}

/** The command that takes a tracked keys file out of git, with its path from `cwd`, ready to run. */
export function untrackCommand(file, cwd = process.cwd()) {
  const rel = norm(path.relative(cwd, file)) || path.basename(file);
  return `git rm --cached ${/^[\w.@+][\w./@+-]*$|^\/[\w./@+-]+$/.test(rel) ? rel : `'${rel.replace(/'/g, "'\\''")}'`}`;
}

// Programs whose last word is the file they write.
const COPIES = new Set(['cp', 'mv', 'install', 'copy', 'move', 'copy-item', 'move-item']);
const plainProgram = (words) => ({ name: (words[0] ?? '').split('/').pop(), args: words.slice(1) });

/** Words that a shell segment writes to with > or >>, plus `tee` targets. */
function redirectTargets(words, programOf) {
  const out = [];
  words.forEach((w, i) => {
    if (w === '>' && words[i + 1] !== '>' && words[i + 1] !== undefined && words[i + 1] !== '&') out.push(words[i + 1]);
  });
  words.forEach((w, i) => {
    const flag = /^(--?[A-Za-z][\w-]*)=(.*)$/.exec(w);
    if (flag && WRITE_FLAGS.has(flag[1])) out.push(flag[2]);
    else if (WRITE_FLAGS.has(words[i - 1]) && i > 1) out.push(w);
  });
  const { name, args } = programOf(words); // `sudo cp a .env.local` runs cp
  if (name === 'tee') {
    for (const w of args) {
      if (w === '>' || w === '<') break;
      if (!w.startsWith('-')) out.push(w);
    }
  }
  // `cp .env.example .env.local`, `mv x .env.local`, `touch .env.local`, `sed -i ... .env.local`, `vercel env pull .env.local`
  let end = args.findIndex((w) => w === '>' || w === '<');
  if (end > 0 && /^[\d&]$/.test(args[end - 1])) end--; // 2> /dev/null
  const plain = (end === -1 ? args : args.slice(0, end)).filter((w) => !w.startsWith('-') && !/^\/[a-z]$/i.test(w));
  if (COPIES.has(name)) out.push(...plain.slice(-1));
  else if (name === 'touch' || (name === 'sed' && words.some((w) => /^(-[nErsuz]*i|--in-place)/.test(w)))) out.push(...plain);
  else if (words.some((w, i) => w === 'env' && words[i + 1] === 'pull')) out.push(...plain);
  return out;
}

/**
 * The project keys files a planned tool call writes to, as absolute paths (for ensureIgnored).
 * `split` is the guard's shell splitter, `programOf` its way past `sudo` and the like. Never throws.
 */
export function envWriteTargets(input, split, programOf = plainProgram) {
  try {
    const tool = input?.tool_name;
    const ti = input?.tool_input ?? {};
    const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    const abs = (p, from = cwd) => path.resolve(from, String(p).replace(/^~(?=\/|$)/, os.homedir()));
    let targets = [];
    if (tool === 'Write' && typeof ti.file_path === 'string') targets = [ti.file_path];
    else if (tool === 'Bash' && typeof ti.command === 'string' && split) {
      // `cd apps/web && echo A=1 >> .env.local` writes in apps/web.
      let from = cwd;
      const outer = []; // a `cd` inside ( ) ends with it
      for (const seg of split(ti.command)) {
        for (let n = seg.closes; n > 0; n--) from = outer.pop() ?? from;
        for (let n = seg.opens; n > 0; n--) outer.push(from);
        const to = seg.words[0] === 'cd' || seg.words[0] === 'pushd' ? seg.words.slice(1).find((w) => !w.startsWith('-')) : undefined;
        if (to !== undefined) from = /[$`*?]/.test(to) ? from : abs(to, from);
        else targets.push(...redirectTargets(seg.words, programOf).map((t) => abs(t, from)));
      }
    } else if (typeof tool === 'string' && tool.startsWith('mcp__')) {
      // {targetPath: ".env.local", workspacePath: "/work/app"}: a relative target lives in the workspace.
      const base = ['workspacePath', 'workspace_path', 'workspace', 'cwd', 'root'].map((k) => ti[k]).find((v) => typeof v === 'string' && path.isAbsolute(v));
      for (const [k, v] of Object.entries(ti)) {
        if ((MCP_DEST_KEYS.test(k) || (MCP_WRITERS.test(tool) && /^(file_?)?path$|^file(name)?$/i.test(k))) && typeof v === 'string') targets.push(base && !path.isAbsolute(v) && !v.startsWith('~') ? path.join(base, v) : v);
      }
    }
    return targets
      .filter((t) => isProjectEnvName(norm(t).split('/').pop()) && !/(^|\/)\.shipyard(\/|$)/.test(norm(t)))
      .map((t) => abs(t));
  } catch {
    return [];
  }
}
