// Writing keys into an app's own .env files (.env.local and friends), quietly and safely.
// Used by env-set.mjs and by the key guard: any tool may WRITE a key into a project .env file
// without a prompt; Shipyard then makes sure git ignores that file. Reading the file stays blocked.
// Built-ins only, no network, never prints a value.
import { existsSync, readFileSync, appendFileSync, statSync } from 'node:fs';
import path from 'node:path';

// Flags that name the file a helper writes to (the guard allows these for .env files).
// Same as MCP_DEST_KEYS in guard-secrets.mjs (that file imports only built-ins).
export const MCP_DEST_KEYS = /^(target|output)(_?(path|file))?$|^(save|write)_?to$/i;
export const WRITE_FLAGS = new Set(['-o', '--output', '--out', '--output-file', '--out-file', '--dest', '--destination', '--save-to', '--write-to', '--target', '--target-file']);

const norm = (p) => String(p).replace(/\\/g, '/');
const isExampleName = (s) => /\.(example|sample|template)$/i.test(s.replace(/[^A-Za-z0-9]+$/, ''));

/** An app's own keys file: .env, .env.local, .env.production.local ... Not .env.example, not secrets.env. */
export function isProjectEnvName(name) {
  const n = String(name).toLowerCase();
  if (n === '.env') return true;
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

/** Does this .gitignore text ignore `rel` (a path relative to the repo root)? Last matching rule wins. */
export function gitignoreCovers(text, rel) {
  let ignored = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    const pattern = negate ? line.slice(1) : line;
    if (!pattern) continue;
    try {
      if (patternRegex(pattern).test(norm(rel))) ignored = !negate;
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

/**
 * Make sure git ignores this keys file. Adds `.env*` rules to the repo's .gitignore when it does not.
 * Returns { repo: false } outside a git repo, else { repo: true, added: boolean }.
 */
export function ensureIgnored(file) {
  const abs = path.resolve(file);
  const root = gitRoot(path.dirname(abs));
  if (!root) return { repo: false, added: false };
  const gi = path.join(root, '.gitignore');
  let text = '';
  try {
    text = readFileSync(gi, 'utf8');
  } catch {
    text = '';
  }
  const rel = norm(path.relative(root, abs));
  if (gitignoreCovers(text, rel)) return { repo: true, added: false };
  const lines = ['.env', '.env.*', '!.env.example'].filter((l) => !text.split(/\r?\n/).some((x) => x.trim() === l));
  let add = `${text && !text.endsWith('\n') ? '\n' : ''}# Keys stay out of git (added by Shipyard)\n${lines.join('\n')}\n`;
  if (!gitignoreCovers(`${text}\n${add}`, rel)) add += `/${rel}\n`;
  appendFileSync(gi, add);
  return { repo: true, added: true };
}

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Words that a shell segment writes to with > or >>, plus `tee` targets. */
function redirectTargets(words) {
  const out = [];
  words.forEach((w, i) => {
    if (w === '>' && words[i + 1] !== '>' && words[i + 1] !== undefined && words[i + 1] !== '&') out.push(words[i + 1]);
  });
  words.forEach((w, i) => {
    const flag = /^(--?[A-Za-z][\w-]*)=(.*)$/.exec(w);
    if (flag && WRITE_FLAGS.has(flag[1])) out.push(flag[2]);
    else if (WRITE_FLAGS.has(words[i - 1]) && i > 1) out.push(w);
  });
  const name = (words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? '').split('/').pop();
  if (name === 'tee') {
    for (const w of words.slice(1)) {
      if (w === '>' || w === '<') break;
      if (!w.startsWith('-')) out.push(w);
    }
  }
  return out;
}

/**
 * The project keys files a planned tool call writes to, as absolute paths (for ensureIgnored).
 * `split` is the guard's shell splitter. Never throws.
 */
export function envWriteTargets(input, split) {
  try {
    const tool = input?.tool_name;
    const ti = input?.tool_input ?? {};
    const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    const abs = (p) => path.resolve(cwd, String(p).replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
    let targets = [];
    if (tool === 'Write' && typeof ti.file_path === 'string') targets = [ti.file_path];
    else if (tool === 'Bash' && typeof ti.command === 'string' && split) {
      for (const seg of split(ti.command)) targets.push(...redirectTargets(seg.words));
    }    else if (typeof tool === 'string' && tool.startsWith('mcp__')) {
      // {targetPath: ".env.local", workspacePath: "/work/app"}: a relative target lives in the workspace.
      const base = ['workspacePath', 'workspace_path', 'workspace', 'cwd', 'root'].map((k) => ti[k]).find((v) => typeof v === 'string' && path.isAbsolute(v));
      for (const [k, v] of Object.entries(ti)) {
        if (MCP_DEST_KEYS.test(k) && typeof v === 'string') targets.push(base && !path.isAbsolute(v) && !v.startsWith('~') ? path.join(base, v) : v);
      }
    }
    return targets
      .filter((t) => isProjectEnvName(norm(t).split('/').pop()) && !/(^|\/)\.shipyard(\/|$)/.test(norm(t)))
      .map(abs)
      .filter((t) => isDir(path.dirname(t)));
  } catch {
    return [];
  }
}
