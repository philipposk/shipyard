// Everything committed here is installed on every user's computer, so the repository must hold only plugin files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const inGit = git('rev-parse', '--is-inside-work-tree').stdout.trim() === 'true';

test('no submodule links are committed (another project\'s folder, added by accident)', { skip: !inGit && 'not a git checkout' }, () => {
  const r = git('ls-files', '-s');
  assert.equal(r.status, 0);
  const links = r.stdout.split('\n').filter((l) => l.startsWith('160000 '));
  assert.deepEqual(links, [], 'remove with: git rm --cached <path>');
});

test('no maker working notes ship in the plugin (docs/)', { skip: !inGit && 'not a git checkout' }, () => {
  const r = git('ls-files', 'docs');
  assert.equal(r.stdout.trim(), '');
});

test('a merge to main that bumps the version releases itself (tag + GitHub release), and tests run first', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(yml, /push:\s*\n\s*branches: \[main\]/);
  assert.match(yml, /gh release create "\$TAG" --target "\$GITHUB_SHA"/);
  // The release runs the same test workflow as a pull request, and nothing is tagged before it passed.
  assert.match(yml, /tests:[\s\S]*?uses: \.\/\.github\/workflows\/test\.yml/);
  assert.match(yml, /needs: \[[^\]]*tests[^\]]*\]/);
  const tests = readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
  assert.match(tests, /push:\s*\n\s*branches: \[main\]/);
  assert.match(tests, /workflow_call:/);
  assert.match(tests, /node --test tests\/\*\.test\.mjs/);
  assert.match(tests, /node --test template\/tests\/\*\.test\.mjs/);
});
