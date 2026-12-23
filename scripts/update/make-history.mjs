#!/usr/bin/env node
// For a Shipyard release, not for apps: writes this version's files into history.br, so later updates know them.
// node scripts/update/make-history.mjs            adds the version in plugin.json, from the files on disk
// node scripts/update/make-history.mjs --rebuild  makes the whole history again from git (needs the full history)
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { addVersion, currentFiles, isTracked, loadHistory, saveHistory } from './history.mjs';

const git = (...args) => execFileSync('git', args, { cwd: PLUGIN_ROOT, encoding: 'utf8', maxBuffer: 1 << 30 });

function fromGit() {
  const history = { versions: {}, texts: [] };
  const commits = git('log', '--first-parent', '--reverse', '--format=%H', 'origin/main', '--', '.claude-plugin/plugin.json', 'template', 'modules').trim().split('\n');
  const lastOf = new Map();
  for (const commit of commits) {
    try {
      lastOf.set(JSON.parse(git('show', `${commit}:.claude-plugin/plugin.json`)).version, commit);
    } catch {
      // before the plugin had a manifest
    }
  }
  const texts = new Map(); // most files stay the same from version to version
  const textOf = (blob) => {
    if (!texts.has(blob)) texts.set(blob, git('cat-file', 'blob', blob));
    return texts.get(blob);
  };
  for (const [version, commit] of lastOf) {
    const files = new Map();
    for (const line of git('ls-tree', '-r', commit, 'template', 'modules').trim().split('\n')) {
      const m = /^\d+ blob (\w+)\t(.*)$/.exec(line);
      if (m && isTracked(m[2])) files.set(m[2], textOf(m[1]));
    }
    addVersion(history, version, files);
  }
  return history;
}

const { version } = JSON.parse(await readFile(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
let history;
if (process.argv.includes('--rebuild')) history = fromGit();
else history = addVersion(await loadHistory(), version, await currentFiles());
await saveHistory(history);
console.log(`History of ${Object.keys(history.versions).length} versions saved (newest: ${Object.keys(history.versions).at(-1)}).`);
