#!/usr/bin/env node
// Writes one key into an app's own .env file (default .env.local in the current folder).
// The value is read from stdin only (never argv) and never printed. The file is created
// private (mode 600), other lines stay as they were, and git is told to ignore the file.
// No questions, no confirmation: saving a key where the app reads it should be invisible.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { envNames, updateEnvFile } from './provision/envfile.mjs';
import { isProjectEnvName, ensureIgnored, untrackCommand } from './lib/env-write.mjs';
import { isMainModule } from './lib/paths.mjs';
import { ok, warn, json, parseArgs, setQuiet, UsageError } from './lib/log.mjs';

const HELP = `Usage: env-set.mjs <KEY> [--file .env.local] [--json]
       env-set.mjs --list [--file .env.local] [--json]

Writes KEY=value into the app's .env file (default .env.local here). The value is read
from stdin only. Never put it on the command line. An existing KEY is replaced.
--list shows which names are in the file and whether each has a value, never the value.
Makes sure git ignores the file. For Shipyard's own keys use secrets-set.mjs.
Exit code: 0 = ok, 1 = could not write, 2 = bad usage.
`;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Only an app's own .env file, never Shipyard's keys file. */
function assertAppEnv(abs) {
  if (!isProjectEnvName(path.basename(abs)) || /(^|[\\/])\.shipyard([\\/]|$)/.test(abs)) {
    throw new UsageError(`${path.basename(abs)} is not an app .env file. Use a name like .env.local (Shipyard's own keys go in with secrets-set.mjs).`);
  }
}

/** Which names are in the file, and whether each has a value. Never the values. */
async function list(file, asJson) {
  assertAppEnv(path.resolve(file));
  let text;
  try {
    text = await readFile(path.resolve(file), 'utf8');
  } catch (err) {
    process.stderr.write(err.code === 'ENOENT' ? `There is no ${path.basename(file)} here.\n` : `Could not open ${path.basename(file)} (${err.code}).\n`);
    return 1;
  }
  const keys = envNames(text);
  if (asJson) json({ ok: true, path: path.resolve(file), keys });
  else for (const k of keys) process.stdout.write(`${k.name}${k.set ? '' : '  (empty)'}\n`);
  return 0;
}

/** Save one key. Returns { file, name, ignored, addedIgnore, tracked }. */
export async function setEnvKey(name, value, file = '.env.local') {
  const abs = path.resolve(file);
  assertAppEnv(abs);
  const ig = ensureIgnored(abs);
  await updateEnvFile(abs, { [name]: value });
  return { file: abs, name, ignored: ig.repo, addedIgnore: ig.added, tracked: ig.tracked };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv, { boolean: ['json', 'help', 'list'], string: ['file'], alias: { h: 'help' } });
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.list && args._.length === 0) {
    try {
      return await list(args.file || '.env.local', args.json);
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
  }
  const name = args._[0];
  if (args.list || !name || args._.length > 1) {
    process.stderr.write(HELP);
    return 2;
  }
  if (args.json) setQuiet(true);
  const value = process.stdin.isTTY ? '' : await readStdin().catch(() => '');
  if (!value) {
    process.stderr.write('No value on stdin.\n');
    return 2;
  }
  try {
    const r = await setEnvKey(name, value, args.file || '.env.local');
    if (args.json) {
      json({ ok: true, path: r.file, name: r.name, gitignored: r.ignored, tracked: r.tracked });
      return 0;
    }
    ok(`Saved ${name} in ${path.basename(r.file)}${r.ignored ? ', which git ignores' : ''}.`);
    if (r.tracked) warn(`${path.basename(r.file)} was committed to git before. Run: ${untrackCommand(r.file)}`);
    return 0;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return err instanceof UsageError ? 2 : 1;
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
