// Check (no network): the code has no type errors and the app's own tests pass. A deploy with a type error fails on
// Vercel while the old version stays online, and then every check of the live site passes on the old version.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { run as realRun } from '../lib/run.mjs';
import { makeRedactor, pass, failed, skip } from './util.mjs';

const LIMIT_MS = 5 * 60_000;

/** The lines of a failed run that say what is wrong. Pure: exported for tests. */
export function usefulLines(output, max = 6) {
  const lines = String(output).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /error TS\d+|^not ok|^✖|AssertionError|SyntaxError|Error:/.test(l) && !/^✖ failing tests/.test(l));
  return [...new Set(telling.length ? telling : lines.slice(-max))].slice(0, max).map((l) => l.slice(0, 200));
}

export async function check(ctx) {
  const name = 'code';
  const run = ctx.run ?? realRun;
  const pkg = await readFile(path.join(ctx.appDir, 'package.json'), 'utf8').then(JSON.parse).catch(() => null);
  if (!pkg) return skip(name, 'there is no package.json in this folder');
  if (!(await stat(path.join(ctx.appDir, 'node_modules')).then((s) => s.isDirectory(), () => false))) {
    return skip(name, 'the app\'s packages are not installed here (run npm install in the app folder), so types and tests were not checked');
  }
  const redact = makeRedactor([...(ctx.secrets?.values?.() ?? [])]);
  const jobs = [['typecheck', 'type check'], ['test', 'tests']].filter(([script]) => pkg.scripts?.[script]);
  if (jobs.length === 0) return skip(name, 'package.json has no typecheck or test script');
  const results = await Promise.all(jobs.map(([script]) => run('npm', ['run', '--silent', script], { cwd: ctx.appDir, timeoutMs: LIMIT_MS, env: { CI: '1' } })));
  const problems = [];
  const details = [];
  jobs.forEach(([, label], i) => {
    const r = results[i];
    if (r.code === 0) details.push(`${label}: passed`);
    else if (r.code === 124) problems.push(`${label}: did not finish within 5 minutes`);
    else problems.push(...usefulLines(`${r.stdout}\n${r.stderr}`).map((l) => `${label}: ${redact(l)}`));
  });
  if (problems.length > 0) return failed(name, 'the code has errors, so the next deploy would fail or break', problems, { details });
  return pass(name, 'types and tests pass', details);
}
