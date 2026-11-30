// Every skill shows up in the README, in the "What to type" table and in "What is in this release".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const skills = readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory() && !/^[._]/.test(d.name)).map((d) => d.name);

test('every skill is in the README table of what to type', () => {
  const table = readme.slice(readme.indexOf('**What to type:**'), readme.indexOf('**The guard check.**'));
  for (const s of skills) assert.match(table, new RegExp(`(^|[\\s,|])${s}([\\s,|]|$)`, 'm'), `${s} is missing from the table`);
});

test('every skill is in "What is in this release"', () => {
  const start = readme.indexOf('## What is in this release');
  const list = readme.slice(start, readme.indexOf('\n## ', start + 5));
  for (const s of skills) assert.ok(list.includes(`\`${s}\``), `${s} is missing from the list`);
});

test('a backticked plugin path in a skill carries the plugin root', () => {
  const bad = [];
  for (const s of skills) {
    const dir = path.join(ROOT, 'skills', s);
    const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md'));
    for (const f of files) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      // Only paths to files that exist in the plugin (a guide may name a skills/ folder in another repository).
      for (const m of text.matchAll(/(?<![\w/}.-])`(skills\/[^`\s]+)`/g)) if (existsSync(path.join(ROOT, m[1]))) bad.push(`skills/${s}/${f}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, [], 'write ${CLAUDE_PLUGIN_ROOT}/skills/...');
});
