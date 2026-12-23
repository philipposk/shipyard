#!/usr/bin/env node
// Looks for keys and passwords in the files git tracks and fails if it finds any.
// Standalone (Node built-ins only). Runs in the pre-push hook, in CI, and from `verify`.
// It prints file:line and the kind of key, never the key itself. When .env.local is here it also looks for its real
// values, so a key of a kind this file does not know is found too.
//
//   node scripts/secret-scan.mjs            scan every tracked file
//   node scripts/secret-scan.mjs --staged   scan only what is staged for the next commit
//   node scripts/secret-scan.mjs --range a..b   scan every line added by the commits in a..b,
//                                               even if a later commit removed it (this is what
//                                               the pre-push hook and CI use, because history is
//                                               what reaches GitHub)
//   node scripts/secret-scan.mjs --json     machine-readable output
//
// Exit code: 0 clean, 1 something found, 2 could not run (not a git repo, bad option).

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE_BYTES = 20 * 1024 * 1024;

// A key is not part of a longer word: "task_live_..." is not a Stripe key, "sk_live_..." is.
const NOT_AFTER_WORD = "(?<![A-Za-z0-9_])";

/** [name, regex]. Lines are tested one by one. */
export const PATTERNS = [
  ["Stripe secret key", new RegExp(`${NOT_AFTER_WORD}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}`)],
  ["Supabase secret key", new RegExp(`${NOT_AFTER_WORD}sb_secret_[A-Za-z0-9_-]{20,}`)],
  ["Supabase access token", new RegExp(`${NOT_AFTER_WORD}sbp_[A-Za-z0-9]{20,}`)],
  ["Resend API key", new RegExp(`${NOT_AFTER_WORD}re_[A-Za-z0-9_]{20,}`)],
  ["OpenRouter API key", new RegExp(`${NOT_AFTER_WORD}sk-or-v1-[A-Za-z0-9_-]{20,}`)],
  ["OpenAI API key", /(?<![A-Za-z0-9_-])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{40,})/],
  ["Anthropic API key", /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/],
  ["Google OAuth client secret", /(?<![A-Za-z0-9_])GOCSPX-[A-Za-z0-9_-]{20,}/],
  ["Google API key", /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/],
  ["Stripe webhook secret", new RegExp(`${NOT_AFTER_WORD}whsec_[A-Za-z0-9+/=]{24,}`)],
  ["ElevenLabs API key", new RegExp(`${NOT_AFTER_WORD}sk_[0-9a-f]{40,}(?![A-Za-z0-9])`)],
  ["Groq API key", new RegExp(`${NOT_AFTER_WORD}gsk_[A-Za-z0-9]{40,}`)],
  ["xAI API key", /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9]{40,}/],
  ["Perplexity API key", /(?<![A-Za-z0-9_-])pplx-[A-Za-z0-9]{40,}/],
  ["Hugging Face token", new RegExp(`${NOT_AFTER_WORD}hf_[A-Za-z0-9]{30,}`)],
  ["Replicate API token", new RegExp(`${NOT_AFTER_WORD}r8_[A-Za-z0-9]{30,}`)],
  ["Slack token", /(?<![A-Za-z0-9_-])xox[abeoprs]-[A-Za-z0-9-]{20,}/],
  ["Slack webhook address", /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{16,}/],
  ["Discord webhook address", /discord(?:app)?\.com\/api\/webhooks\/\d{15,}\/[A-Za-z0-9_-]{40,}/],
  ["Telegram bot token", /(?<![A-Za-z0-9])\d{8,10}:AA[A-Za-z0-9_-]{32,}/],
  ["SendGrid API key", /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}/],
  ["npm token", new RegExp(`${NOT_AFTER_WORD}npm_[A-Za-z0-9]{36,}`)],
  ["GitLab token", /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}/],
  ["Shopify token", new RegExp(`${NOT_AFTER_WORD}shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32,}`)],
  ["DigitalOcean token", new RegExp(`${NOT_AFTER_WORD}do[opr]_v1_[a-f0-9]{60,}`)],
  ["Database address with its password", /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:/@"'`<>]*:(?!(?:postgres|password|pass|secret|root|user|example|x+|\*+|your[-_a-z]*)@)(?![[<$%{])[^\s:/@"'`<>]{6,}@(?!(?:localhost|127\.0\.0\.1|db|postgres|host|(?:[\w-]+\.)*example\.(?:com|org|net))(?:[:/]|$))/i],
  ["Private key block", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["AWS access key id", /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/],
  ["GitHub token", new RegExp(`${NOT_AFTER_WORD}(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{30,}`)],
];

const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

/** Files that must never be committed, whatever is inside them. */
const ENV_FILE_RE = /(^|\/)\.env(\.[^/]*)?$/;
const ENV_FILE_OK = /\.(example|sample|template)$/;

/** Does this JWT carry the secret server role? (Public "anon" keys are fine to find.) */
function isServiceRoleJwt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return payload?.role === "service_role";
  } catch {
    return false;
  }
}

function looksBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

/** The text of a file, or null for a picture or a program. Windows PowerShell writes UTF-16, which is full of zeros. */
export function decode(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const even = buffer.subarray(2, buffer.length - (buffer.length % 2));
    return Buffer.from(even).swap16().toString("utf16le");
  }
  return looksBinary(buffer) ? null : buffer.toString("utf8");
}

/** Settings whose value is meant to be seen, or is not a secret at all. */
const PUBLIC_SETTING = /^NEXT_PUBLIC_|ANON|PUBLISHABLE|PUBLIC/;
const SECRET_SETTING = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|DATABASE_URL|DB_URL|CREDENTIAL/;

/** [name, value] of the real keys in .env.local, or [] when it is not there (in CI, for example). */
export function localValues(cwd) {
  let text;
  try {
    text = readFileSync(path.join(cwd, ".env.local"), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || PUBLIC_SETTING.test(m[1]) || !SECRET_SETTING.test(m[1])) continue;
    const value = m[2].replace(/^(["'])(.*)\1$/, "$2");
    if (value.length >= 12) out.push([m[1], value]);
  }
  return out;
}

/**
 * Scan one file's text. Returns [{ line, pattern }].
 * @param {string} text
 * @param {[string, string][]} [values]  real keys to look for, from localValues()
 */
export function scanText(text, values = []) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const before = findings.length;
    for (const [pattern, re] of PATTERNS) {
      if (re.test(line)) findings.push({ line: i + 1, pattern });
    }
    for (const match of line.matchAll(JWT_RE)) {
      if (isServiceRoleJwt(match[0])) findings.push({ line: i + 1, pattern: "Supabase service_role key" });
    }
    if (findings.length === before) {
      const real = values.find(([, value]) => line.includes(value));
      if (real) findings.push({ line: i + 1, pattern: `copy of ${real[0]} from .env.local` });
    }
  });
  return findings;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** Paths git knows about, as `path` (tracked) or staged-only. */
function listFiles(cwd, staged) {
  const out = staged
    ? git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], cwd)
    : git(["ls-files", "-z"], cwd);
  return out.split("\0").filter(Boolean);
}

function readFor(cwd, file, staged) {
  if (staged) return execFileSync("git", ["show", `:${file}`], { cwd, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const full = path.join(cwd, file);
  return readFileSync(full);
}

export function scanRepo({ cwd = process.cwd(), staged = false, onSkip = () => {} } = {}) {
  const findings = [];
  const values = localValues(cwd);
  for (const file of listFiles(cwd, staged)) {
    if (ENV_FILE_RE.test(file) && !ENV_FILE_OK.test(file)) {
      findings.push({ file, line: 0, pattern: "Environment file is tracked by git (it holds keys; remove it with `git rm --cached`)" });
      continue;
    }
    if (file.split("/").includes("node_modules")) continue;
    let buffer;
    try {
      buffer = readFor(cwd, file, staged);
    } catch {
      continue; // deleted on disk, a submodule, or unreadable: nothing to scan
    }
    const text = decode(buffer);
    if (text === null) continue;
    if (buffer.length > MAX_FILE_BYTES) {
      onSkip(file);
      continue;
    }
    for (const f of scanText(text, values)) findings.push({ file, ...f });
  }
  return findings;
}

/** Words a --range value may contain besides commit names: nothing that could change what git prints. */
const RANGE_FLAGS = new Set(["--not", "--remotes"]);

/**
 * Scan every line ADDED by the commits in `range` (anything `git log` accepts, such as
 * `origin/main..HEAD` or `<sha> --not --remotes`). A key that was added in one commit and
 * deleted in the next is still in history, so it still counts.
 * Returns [{ file, line, pattern, commit }].
 */
export function scanRange({ cwd = process.cwd(), range }) {
  const parts = String(range).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => (p.startsWith("-") && !RANGE_FLAGS.has(p)) || p.includes("\0"))) {
    throw new Error("bad range");
  }
  const out = git(["log", "-p", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--diff-merges=first-parent", "--format=commit %h", ...parts, "--"], cwd);
  const findings = [];
  const values = localValues(cwd);
  const seen = new Set();
  let commit = "";
  let file = "";
  let skip = false;
  let lineNo = 0;
  let inHunk = false;
  const add = (f) => {
    const key = `${f.commit}|${f.file}|${f.line}|${f.pattern}`;
    if (!seen.has(key)) {
      seen.add(key);
      findings.push(f);
    }
  };
  for (const row of out.split(/\r?\n/)) {
    if (/^commit [0-9a-f]{4,40}$/.test(row)) {
      commit = row.slice(7);
      file = "";
      skip = true;
      inHunk = false;
      continue;
    }
    if (row.startsWith("diff --git ")) {
      file = "";
      skip = true;
      inHunk = false;
      continue;
    }
    if (!inHunk && row.startsWith("+++ ")) {
      const target = row.slice(4).replace(/\t.*$/, "");
      file = target === "/dev/null" ? "" : target.replace(/^b\//, "").replace(/^"|"$/g, "");
      skip = !file || file.split("/").includes("node_modules");
      if (file && !skip && ENV_FILE_RE.test(file) && !ENV_FILE_OK.test(file)) {
        add({ file, line: 0, pattern: "Environment file was committed (it holds keys; remove it with `git rm --cached`)", commit });
      }
      continue;
    }
    if (!inHunk && row.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      lineNo = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (skip || !row.startsWith("+")) continue;
    for (const f of scanText(row.slice(1).replaceAll("\0", ""), values)) add({ file, line: lineNo, pattern: f.pattern, commit });
    lineNo++;
  }
  return findings;
}

const HELP = `Usage: node scripts/secret-scan.mjs [--staged | --range <revisions>] [--json] [--help]

Looks for API keys and private keys in the files git tracks.
  --staged   only files staged for the next commit
  --range    every line added by the commits in a range, for example origin/main..HEAD
  --json     print the result as JSON
Exit code: 0 clean, 1 found something, 2 could not run.`;

function main(argv) {
  let range = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--range") range = argv[++i] ?? "";
    else if (argv[i].startsWith("--range=")) range = argv[i].slice(8);
    else rest.push(argv[i]);
  }
  const known = new Set(["--staged", "--json", "--help", "-h"]);
  const unknown = rest.filter((a) => !known.has(a));
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (unknown.length > 0 || (range !== null && (range.trim() === "" || rest.includes("--staged")))) {
    console.error(`${unknown.length > 0 ? `Unknown option: ${unknown[0]}` : "--range needs a value and can not be combined with --staged"}\n\n${HELP}`);
    return 2;
  }
  const json = argv.includes("--json");

  let findings;
  const tooBig = [];
  try {
    findings = range !== null ? scanRange({ range }) : scanRepo({ staged: rest.includes("--staged"), onSkip: (file) => tooBig.push(file) });
  } catch {
    const message =
      range !== null
        ? "Could not read the commits to check. Run this inside the app folder, and make sure the range exists (git fetch first)."
        : "Could not list files. Run this inside the app folder, which must be a git repository.";
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`✗ ${message}`);
    return 2;
  }

  if (tooBig.length > 0 && !json) console.log(`! Not looked at, over 20 MB: ${tooBig.join(", ")}`);
  if (json) {
    console.log(JSON.stringify({ ok: findings.length === 0, findings, tooBig }, null, 2));
  } else if (findings.length === 0) {
    console.log(range !== null ? "✓ No keys or passwords found in the commits being pushed" : "✓ No keys or passwords found in tracked files");
  } else {
    console.error(`✗ Possible keys or passwords in ${findings.length} place${findings.length === 1 ? "" : "s"}:`);
    for (const f of findings) console.error(`  ${f.file}${f.line ? `:${f.line}` : ""}  ${f.pattern}${f.commit ? ` (commit ${f.commit})` : ""}`);
    console.error("Remove the value, put it in .env.local (never committed), and rotate the key if it was ever pushed.");
    if (range !== null) console.error("The key is in an earlier commit, so deleting it now is not enough. Ask Claude to rewrite those commits before you push, or create a fresh key.");
  }
  return findings.length === 0 ? 0 : 1;
}

// Compare real paths: Node resolves symlinks in import.meta.url but not in argv[1], so a plain
// string comparison silently does nothing when the app is reached through a symlinked folder
// (/tmp on macOS, a linked projects folder). A scan that prints nothing and exits 0 looks like a pass.
function startedAsScan() {
  if (!process.argv[1]) return false;
  try {
    if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) return true;
  } catch {
    // fall through to the name check
  }
  return path.basename(process.argv[1]) === "secret-scan.mjs";
}

if (startedAsScan()) {
  process.exitCode = main(process.argv.slice(2));
}
