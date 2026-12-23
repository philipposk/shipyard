#!/usr/bin/env node
// Send a named key to where an app needs it (Vercel, GitHub secrets), and show where a key lives, by name only.
// Works for any app, made with Shipyard or not. A value only ever travels on a child program's stdin:
// never on a command line, never printed, not even its length.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { runCli, isMain, resolveAppDir } from './provision/common.mjs';
import { appRepo, makeGh } from './ops/common.mjs';
import * as vercelLib from './lib/vercel.mjs';
import { run as realRun } from './lib/run.mjs';
import {
  readSecrets as realReadSecrets, parseEnv, ACCOUNT_LEVEL_SECRETS, LIVE_ONLY_SECRETS, FULL_ACCESS_SECRETS,
} from './lib/secrets.mjs';
import * as log from './lib/log.mjs';

const HELP = `
Send a key where an app needs it, or show where a key is. Never prints a value.

Usage:
  node key-push.mjs <NAME> [NAME ...] --to vercel|github|both [options]
  node key-push.mjs --where <NAME> [NAME ...] [--app <folder>]

  NAME         the key's name, like GROQ_API_KEY (capital letters, digits and _). Any name works,
               not only the ones Shipyard knows.
  --to         vercel: the live app's settings; github: the repository's Actions secrets; both
  --app        the app folder (default: this folder). Works for apps Shipyard did not make.
  --env        Vercel environment: production (default), development, preview. Repeat it or
               separate with commas. Preview is skipped (Vercel wants a branch for it).
  --from       where to take the value: keys (your keys file), shell (this shell's environment),
               auto (default: the keys file first, then the shell)
  --replace    replace a key that is already set on Vercel or GitHub. Without it, a name that is
               already there is left alone (the old value cannot be read back afterwards).
  --dry-run    say what would be sent and what is already set, send nothing
  --where      show, for each name, where it is: keys file, shell, the app's .env files, Vercel per
               environment, GitHub secrets. Names and ticks only.
  --json       print the result as JSON
  --help       show this text

The value goes to Vercel and GitHub through stdin only. Keys that control a whole account, real-money
keys (by name, or a value that starts with sk_live_ or rk_live_), the full-access Resend key and
NEXT_PUBLIC_ names are refused.
A key sent to Vercel takes effect after the next deploy.
Exit code: 0 done, 1 something is missing or was not sent, 2 wrong options or a refused name.
`;

const SPEC = { boolean: ['dry-run', 'where', 'replace'], string: ['to', 'app', 'from', 'env'], multiple: ['env'] };
const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const TARGETS = { vercel: ['vercel'], github: ['github'], both: ['vercel', 'github'] };
const VERCEL_ENVS = ['production', 'preview', 'development'];
const FROM = ['keys', 'shell', 'auto'];
const SOURCE_LABEL = { keys: 'your keys file', shell: 'your shell' };
const NOT_FOUND = { keys: 'not in your keys file', shell: 'not in your shell', auto: 'not in your keys file or your shell' };

/** Why a name may not be sent to an app, in plain words, or null when it may. */
export function refusal(name) {
  if (ACCOUNT_LEVEL_SECRETS.has(name)) return `${name} is not sent to apps: it controls your whole account, not just this app.`;
  if (LIVE_ONLY_SECRETS.has(name)) return `${name} is not sent here: real-money keys are only sent by the go-live step (stripe-setup.mjs --live).`;
  if (FULL_ACCESS_SECRETS.has(name)) return `${name} is not sent to apps: it can make and delete domains and read every email sent, so it stays on this computer. launch-email.mjs gives each app its own sending-only key.`;
  if (name.startsWith('NEXT_PUBLIC_')) return `${name} is not sent: a NEXT_PUBLIC_ name is built into the page every visitor downloads, so a key there is public. Use a name without NEXT_PUBLIC_ and read it on the server.`;
  return null;
}

/** A real-money Stripe secret or restricted key, whatever name it is under. */
const LIVE_VALUE_RE = /^\s*(sk|rk)_live_/;

/** Why a value may not be sent, or null. Says the prefix only, never the value. */
function valueRefusal(name, value) {
  if (LIVE_VALUE_RE.test(value)) return `${name} is not sent here: its value is a real-money Stripe key (it starts with sk_live_ or rk_live_), and real-money keys are only sent by the go-live step (stripe-setup.mjs --live).`;
  return null;
}

function checkNames(names) {
  if (!names.length) throw new log.UsageError('Give at least one key name, for example: node key-push.mjs GROQ_API_KEY --to vercel');
  for (const n of names) {
    if (!NAME_RE.test(n)) throw new log.UsageError(`"${n}" is not a key name. Use capital letters, digits and _, like GROQ_API_KEY.`);
  }
  return [...new Set(names)];
}

/** The value of one name and where it came from: { value, source } or null. Never log the value. */
async function findValue(name, from, { secrets, env }) {
  if (from !== 'shell') {
    const v = secrets.get(name);
    if (v) return { value: v, source: 'keys' };
  }
  if (from !== 'keys') {
    const v = env[name];
    if (typeof v === 'string' && v !== '') return { value: v, source: 'shell' };
  }
  return null;
}

/** Hide a value inside any text that came back from another program. */
const mask = (text, value) => (value ? String(text ?? '').split(value).join('***') : String(text ?? ''));

function parseEnvs(list) {
  const raw = (list ?? []).flatMap((e) => String(e).split(',')).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const envs = raw.length ? [...new Set(raw)] : ['production'];
  for (const e of envs) {
    if (!VERCEL_ENVS.includes(e)) throw new log.UsageError(`--env ${e}: use production, development or preview.`);
  }
  return envs;
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

const NOT_LINKED = 'this folder is not linked to Vercel (run provision-vercel.mjs, or `vercel link` for an app Shipyard did not make)';

/**
 * Send keys. opts: { names, to, appDir, envs, from, dryRun, replace }.
 * deps: { run, readSecrets, env, vercel } for tests. Returns a plain result with no values in it.
 * A name already set on Vercel or GitHub is only replaced with opts.replace; a dry run lists what is already set.
 */
export async function pushKeys(opts, deps = {}) {
  const run = deps.run ?? realRun;
  const readSecrets = deps.readSecrets ?? realReadSecrets;
  const env = deps.env ?? process.env;
  const vercel = deps.vercel ?? vercelLib;
  const names = checkNames(opts.names ?? []);
  const targets = TARGETS[opts.to];
  if (!targets) throw new log.UsageError('Say where to send it: --to vercel, --to github or --to both.');
  const from = opts.from ?? 'auto';
  if (!FROM.includes(from)) throw new log.UsageError('--from must be keys, shell or auto.');
  const envs = parseEnvs(opts.envs);
  const refused = names.map(refusal).filter(Boolean);
  if (refused.length) throw new log.UsageError(`${refused.join(' ')} Nothing was sent.`);
  const replace = Boolean(opts.replace);
  const dryRun = Boolean(opts.dryRun);

  const appDir = opts.appDir;
  const secrets = await readSecrets();
  const found = [];
  const missing = [];
  for (const name of names) {
    const hit = await findValue(name, from, { secrets, env });
    if (hit) found.push({ name, ...hit });
    else missing.push(name);
  }
  const liveValues = found.map((k) => valueRefusal(k.name, k.value)).filter(Boolean);
  if (liveValues.length) throw new log.UsageError(`${liveValues.join(' ')} Nothing was sent.`);

  const vercelEnvs = envs.filter((e) => e !== 'preview');
  const result = {
    ok: true, dryRun, replace, to: targets, envs, skippedEnvs: envs.filter((e) => e === 'preview'),
    sent: [], missing, problems: [],
  };
  for (const n of missing) result.problems.push(`${n}: ${NOT_FOUND[from]}`);
  if (targets.includes('vercel') && !vercelEnvs.length) result.problems.push('Vercel: no environment left to send to (preview is skipped).');
  if (!found.length) {
    result.ok = false;
    return result;
  }

  // Where it can go, and which names are already there (read only; a dry run does this too).
  let vercelReady = false;
  let vercelHas = null;
  let vercelCheckError = null;
  if (targets.includes('vercel') && vercelEnvs.length) {
    vercelReady = await exists(path.join(appDir, '.vercel', 'project.json'));
    if (!vercelReady) {
      result.problems.push(`Vercel: ${NOT_LINKED}. Nothing was sent to Vercel.`);
    } else {
      const ls = await vercel.envLs({ cwd: appDir, run });
      if (ls.ok) {
        vercelHas = new Map();
        for (const e of ls.envs) {
          if (!vercelHas.has(e.name)) vercelHas.set(e.name, new Set());
          for (const t of e.targets) vercelHas.get(e.name).add(t);
        }
      } else {
        vercelCheckError = ls.error || 'the Vercel CLI did not answer';
      }
    }
  }
  let repo = null;
  let gh = null;
  let ghHas = null;
  let ghCheckError = null;
  if (targets.includes('github')) {
    const r = await appRepo(run, appDir);
    if (r.slug) {
      repo = r.slug;
      gh = makeGh(run, { cwd: appDir, repo });
      const list = await gh.json(['secret', 'list', '--repo', repo, '--app', 'actions', '--json', 'name']);
      if (list.ok && Array.isArray(list.data)) ghHas = new Set(list.data.map((x) => x?.name).filter(Boolean));
      else ghCheckError = list.error || 'GitHub sent back something unexpected.';
    } else {
      result.problems.push(`GitHub: ${r.reason} Nothing was sent to GitHub.`);
    }
  }

  const keep = 'Not replaced: the old value cannot be read back, so add --replace only if you mean to replace it.';
  for (const k of found) {
    // Vercel: the environments that already hold this name (null when the list could not be read).
    const vAlready = vercelReady ? (vercelHas ? vercelEnvs.filter((t) => vercelHas.get(k.name)?.has(t)) : null) : [];
    let vSend = vercelReady;
    if (vercelReady && !replace) {
      if (vAlready === null) {
        vSend = false;
        result.problems.push(`${k.name}: could not check whether Vercel already has it (${mask(vercelCheckError, k.value)}). Not sent to Vercel; add --replace to send it anyway.`);
      } else if (vAlready.length) {
        vSend = false;
        result.problems.push(`${k.name}: already set on Vercel (${vAlready.join(', ')}). ${keep}`);
      }
    }
    const gAlready = gh ? (ghHas ? ghHas.has(k.name) : null) : false;
    let gSend = Boolean(gh);
    if (gh && !replace) {
      if (gAlready === null) {
        gSend = false;
        result.problems.push(`${k.name}: could not check whether GitHub already has it (${mask(ghCheckError, k.value)}). Not sent to GitHub; add --replace to send it anyway.`);
      } else if (gAlready) {
        gSend = false;
        result.problems.push(`${k.name}: already set as a GitHub secret in ${repo}. ${keep}`);
      }
    }

    const row = { name: k.name, source: k.source, vercel: null, github: null };
    if (dryRun) {
      if (targets.includes('vercel')) row.vercel = { would: vSend ? vercelEnvs : [], alreadySet: vAlready };
      if (targets.includes('github')) row.github = { would: gSend, alreadySet: gAlready };
      result.sent.push(row);
      continue;
    }
    if (vSend) {
      const v = await vercel.envAdd({ cwd: appDir, name: k.name, value: k.value, target: vercelEnvs, run });
      row.vercel = v.ok ? { ok: true, done: v.done, replaced: vAlready ?? [] } : { ok: false, done: v.done ?? [], error: mask(v.error, k.value) };
      if (!v.ok) result.problems.push(`${k.name}: Vercel did not take it: ${row.vercel.error}`);
    }
    if (gSend) {
      const g = await gh.text(['secret', 'set', k.name, '--repo', repo, '--app', 'actions'], { input: k.value });
      row.github = g.ok ? { ok: true, repo, replaced: gAlready === true } : { ok: false, repo, error: mask(g.error, k.value) };
      if (!g.ok) result.problems.push(`${k.name}: GitHub did not take it: ${row.github.error}`);
    }
    result.sent.push(row);
  }
  result.ok = result.problems.length === 0;
  return result;
}

/** Names (never values) in the app's own .env files: { '.env.local': Set }. Example files are skipped. */
async function envFileNames(appDir) {
  let entries = [];
  try {
    entries = await readdir(appDir);
  } catch {
    return {};
  }
  const files = entries.filter((f) => /^\.env(\.[A-Za-z0-9_.-]+)?$/.test(f) && !/\.(example|sample|template|defaults?)$/i.test(f)).sort();
  const out = {};
  for (const f of files) {
    try {
      out[f] = new Set(parseEnv(await readFile(path.join(appDir, f), 'utf8')).keys());
    } catch {
      // a folder or an unreadable file: leave it out
    }
  }
  return out;
}

/**
 * Where each name is. opts: { names, appDir }. deps: { run, readSecrets, env, vercel }.
 * Every answer is a yes/no per place, or "could not check" with a plain reason.
 */
export async function whereKeys(opts, deps = {}) {
  const run = deps.run ?? realRun;
  const readSecrets = deps.readSecrets ?? realReadSecrets;
  const env = deps.env ?? process.env;
  const vercel = deps.vercel ?? vercelLib;
  const names = checkNames(opts.names ?? []);
  const appDir = opts.appDir;

  const secrets = await readSecrets();
  const files = await envFileNames(appDir);

  let vercelState;
  if (!(await exists(path.join(appDir, '.vercel', 'project.json')))) {
    vercelState = { checked: false, error: NOT_LINKED };
  } else {
    const ls = await vercel.envLs({ cwd: appDir, run });
    vercelState = ls.ok ? { checked: true, envs: ls.envs } : { checked: false, error: ls.error || 'the Vercel CLI did not answer' };
  }

  let githubState;
  const repo = await appRepo(run, appDir);
  if (!repo.slug) {
    githubState = { checked: false, error: repo.reason };
  } else {
    const gh = makeGh(run, { cwd: appDir, repo: repo.slug });
    const list = await gh.json(['secret', 'list', '--repo', repo.slug, '--app', 'actions', '--json', 'name']);
    githubState = list.ok && Array.isArray(list.data)
      ? { checked: true, repo: repo.slug, names: new Set(list.data.map((s) => s?.name).filter(Boolean)) }
      : { checked: false, error: list.error || 'GitHub sent back something unexpected.' };
  }

  const rows = names.map((name) => {
    const envFiles = Object.fromEntries(Object.entries(files).map(([f, set]) => [f, set.has(name)]));
    const v = vercelState.checked
      ? Object.fromEntries(VERCEL_ENVS.map((t) => [t, vercelState.envs.some((e) => e.name === name && e.targets.includes(t))]))
      : null;
    const row = {
      name,
      keysFile: secrets.has(name),
      shell: typeof env[name] === 'string' && env[name] !== '',
      envFiles,
      vercel: v,
      github: githubState.checked ? githubState.names.has(name) : null,
    };
    row.found = row.keysFile || row.shell || Object.values(envFiles).some(Boolean) || Object.values(v ?? {}).some(Boolean) || row.github === true;
    return row;
  });
  return {
    ok: rows.every((r) => r.found),
    rows,
    vercel: vercelState.checked ? { checked: true } : { checked: false, error: vercelState.error },
    github: githubState.checked ? { checked: true, repo: githubState.repo } : { checked: false, error: githubState.error },
  };
}

const tick = (yes) => (yes ? '✓' : '✗');

function printWhere(result) {
  for (const r of result.rows) {
    const parts = [`keys file ${tick(r.keysFile)}`, `shell ${tick(r.shell)}`];
    const files = Object.entries(r.envFiles);
    parts.push(files.length ? files.map(([f, has]) => `${f} ${tick(has)}`).join(', ') : 'no .env files');
    parts.push(r.vercel ? `Vercel ${VERCEL_ENVS.map((t) => `${t} ${tick(r.vercel[t])}`).join(' ')}` : 'Vercel could not check');
    parts.push(r.github === null ? 'GitHub could not check' : `GitHub ${tick(r.github)}`);
    (r.found ? log.ok : log.fail)(`${r.name}: ${parts.join(' · ')}`);
  }
  if (!result.vercel.checked) log.info(`Vercel could not check: ${result.vercel.error}`);
  if (!result.github.checked) log.info(`GitHub could not check: ${result.github.error}`);
}

function printPush(result) {
  const prefix = result.dryRun ? 'Would send' : 'Sent';
  for (const s of result.sent) {
    const from = SOURCE_LABEL[s.source];
    if (result.dryRun) {
      const where = [s.vercel?.would.length ? `Vercel (${s.vercel.would.join(', ')})` : null, s.github?.would ? 'GitHub secrets' : null].filter(Boolean);
      const replaces = [s.vercel?.would.length && s.vercel.alreadySet?.length ? `Vercel (${s.vercel.alreadySet.join(', ')})` : null, s.github?.would && s.github.alreadySet ? 'GitHub' : null].filter(Boolean);
      if (where.length) log.info(`${prefix} ${s.name} from ${from} to ${where.join(' and ')}.${replaces.length ? ` Already set, would be replaced: ${replaces.join(' and ')}.` : ''}`);
      continue;
    }
    if (s.vercel?.ok) log.ok(`${s.name} sent to Vercel (${s.vercel.done.join(', ')}), from ${from}${s.vercel.replaced.length ? `, replacing the old value in ${s.vercel.replaced.join(', ')}` : ''}.`);
    if (s.github?.ok) log.ok(`${s.name} saved as a GitHub secret in ${s.github.repo}, from ${from}${s.github.replaced ? ', replacing the old value' : ''}.`);
  }
  for (const p of result.problems) log.fail(p);
  if (result.skippedEnvs.length) log.warn('Preview was skipped: Vercel needs a branch name for preview keys.');
  if (!result.dryRun && result.sent.some((s) => s.vercel?.ok)) log.info('Vercel: it takes effect after the next deploy.');
  if (result.dryRun) log.info('Dry run: nothing was sent.');
}

export async function main(args, deps = {}) {
  const appDir = await resolveAppDir(args.app ?? process.cwd());
  const names = args._.map(String);
  if (args.where) {
    const result = await whereKeys({ names, appDir }, deps);
    printWhere(result);
    return result;
  }
  const opts = { names, to: args.to, appDir, envs: args.env, from: args.from, dryRun: args['dry-run'], replace: args.replace };
  const result = await pushKeys(opts, deps);
  printPush(result);
  return result;
}

/** The whole command, for tests: parses argv, prints, sets process.exitCode. */
export function cli(argv, deps = {}) {
  return runCli({ argv, spec: SPEC, help: HELP, main: (args) => main(args, deps) });
}

if (isMain(import.meta.url)) {
  await cli(process.argv.slice(2));
}
