#!/usr/bin/env node
// Writes one key into an app's own .env file (default .env.local in the current folder).
// The value is read from stdin only (never argv) and never printed. The file is created
// private (mode 600), other lines stay as they were, and git is told to ignore the file.
// No questions, no confirmation: saving a key where the app reads it should be invisible.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { updateEnvFile } from './provision/envfile.mjs';
import { isProjectEnvName, ensureIgnored } from './lib/env-write.mjs';
import { isMainModule } from './lib/paths.mjs';
import { ok, warn, json, parseArgs, setQuiet, UsageError } from './lib/log.mjs';

const HELP = `Usage: env-set.mjs <KEY> [--file .env.local] [--json]

Writes KEY=value into the app's .env file (default .env.local here). The value is read
from stdin only. Never put it on the command line. An existing KEY is replaced.
Makes sure git ignores the file. For Shipyard's own keys use secrets-set.mjs.
Exit code: 0 = ok, 1 = could not write, 2 = bad usage.
`;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Is this file tracked by git already? (Ignoring it then does not help.) Best effort. */
function tracked(file) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', path.basename(file)], { cwd: path.dirname(file), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Save one key. Returns { file, name, ignored, addedIgnore, tracked }. */
export async function setEnvKey(name, value, file = '.env.local') {
  const abs = path.resolve(file);
  if (!isProjectEnvName(path.basename(abs)) || /(^|[\\/])\.shipyard([\\/]|$)/.test(abs)) {
    throw new UsageError(`${path.basename(abs)} is not an app .env file. Use a name like .env.local (Shipyard's own keys go in with secrets-set.mjs).`);
  }
  const ig = ensureIgnored(abs);
  await updateEnvFile(abs, { [name]: value });
  return { file: abs, name, ignored: ig.repo, addedIgnore: ig.added, tracked: ig.repo && tracked(abs) };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv, { boolean: ['json', 'help'], string: ['file'], alias: { h: 'help' } });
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
  const name = args._[0];
  if (!name || args._.length > 1) {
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
    if (r.tracked) warn(`${path.basename(r.file)} was committed to git before. Run: git rm --cached ${path.basename(r.file)}`);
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
