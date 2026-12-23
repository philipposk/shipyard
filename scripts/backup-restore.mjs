#!/usr/bin/env node
// Load a backup made by backup-export.mjs into the app's database again.
import { runCli, isMain, resolveAppDir } from './provision/common.mjs';
import { restoreBackup } from './ops/restore-core.mjs';
import * as log from './lib/log.mjs';

const HELP = `
Put a backup back into an app's database.

Usage:
  node backup-restore.mjs <app-folder> [backup-folder] [--dry-run] [--overwrite] [--link-by-email] [--json]

  backup-folder    which backup (default: the newest one in ~/.shipyard/backups/<app>/)
  --dry-run        show what is in the backup and in the database, change nothing. Always do this first
  --overwrite      needed when the database already has data: rows that are in the backup go back to their old version
  --link-by-email  people who signed up again since the backup get their old data in their new account
  --json           print the result as JSON
  --help           show this text

What it does: makes the sign-in accounts again with their old ids (no email is sent, no password is set), then loads the
tables, the ones other tables point to first. Rows that are not in the backup are never deleted. It prints numbers only,
never a row. The tables must exist: run provision-supabase.mjs first for a new project. Safe to run again.
Exit code: 0 everything is back, 1 could not do it or something is missing, 2 wrong options.
`;

export async function main(args, deps = {}) {
  if (args._.length < 1 || args._.length > 2) throw new log.UsageError('Give the app folder, for example: node backup-restore.mjs ./recipe-box --dry-run');
  const appDir = await resolveAppDir(args._[0]);
  const result = await restoreBackup({ appDir, folder: args._[1], dryRun: args['dry-run'], overwrite: args.overwrite, linkByEmail: args['link-by-email'] }, deps);
  if (result.dryRun) log.info(result.inUse.length > 0 ? 'Nothing was changed. The database has data already: loading this backup needs --overwrite.' : 'Nothing was changed. Run it again without --dry-run to load the backup.');
  else for (const line of result.next) log.info(line);
  return result;
}

if (isMain(import.meta.url)) {
  await runCli({ argv: process.argv.slice(2), spec: { boolean: ['dry-run', 'overwrite', 'link-by-email'] }, help: HELP, main });
}
