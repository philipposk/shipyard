#!/usr/bin/env node
// Bring an app made with an older Shipyard up to this version, and keep what the owner changed.
import { runCli, isMain, resolveAppDir } from './provision/common.mjs';
import { updateApp, CONFLICT_DIR } from './update/core.mjs';
import * as log from './lib/log.mjs';

const HELP = `
Bring an app made with an older Shipyard up to date.

Usage:
  node update-app.mjs <app-folder> [--dry-run] [--json]

  --dry-run  show what would change and change nothing
  --json     print the result as JSON
  --help     show this text

It brings the newer files of the app template and of the app's add-ons. A file nobody changed is replaced. A file you
changed is combined with the new one. Where both changed the same lines, your file stays as it is and the
combination, with both versions marked, is put in ${CONFLICT_DIR}/ (not in git) to finish by hand.
A database file that is in the app already is never changed; new ones are added with the next number.
Pages you wrote yourself, files you deleted and the menu are left alone. The app must have no unsaved git changes.
It does not publish anything and does not touch the database.
Exit code: 0 done, 1 could not do it, 2 wrong options.
`;

export async function main(args, deps = {}) {
  if (args._.length !== 1) throw new log.UsageError('Give the app folder, for example: node update-app.mjs ./recipe-box');
  const appDir = await resolveAppDir(args._[0]);
  const r = await updateApp({ appDir, dryRun: args['dry-run'] }, deps);
  const show = (title, list) => {
    if (list.length === 0) return;
    log.info(`${title} (${list.length}):`);
    for (const f of list) log.info(`  ${f}`);
  };
  const changed = r.created.length + r.updated.length + r.combined.length + r.removed.length + r.migrations.length;
  if (changed + r.conflicts.length === 0) log.ok(`This app already has everything from Shipyard ${r.to}.`);
  else log.ok(`${r.dryRun ? 'Dry run: from' : 'Updated from'} Shipyard ${r.from} to ${r.to}.`);
  show('New files', r.created);
  show('Replaced, you had not changed them', r.updated);
  show('Combined with your changes', r.combined);
  show('Deleted, no longer used', r.removed);
  show('New database files', r.migrations);
  show('Packages', r.packages);
  if (r.conflicts.length) log.warn('Both changed: your file was left as it is, finish these by hand.');
  show('Both changed', r.conflicts);
  show('Yours, left alone (Shipyard has a newer version of the page it once was)', r.own);
  show('You deleted these, so they were not brought back', r.left);
  show('No longer used by Shipyard, but you changed them, so they stay', r.unused);
  for (const m of r.manual) log.warn(`Do this by hand: ${m}`);
  if (changed + r.conflicts.length > 0) {
    log.info('Next:');
    r.next.forEach((n, i) => log.info(`  ${i + 1}. ${n}`));
  }
  return r;
}

if (isMain(import.meta.url)) {
  await runCli({ argv: process.argv.slice(2), spec: { boolean: ['dry-run'] }, help: HELP, main });
}
