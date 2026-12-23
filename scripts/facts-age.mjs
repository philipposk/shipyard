#!/usr/bin/env node
// How long ago were the prices, limits and button names in the skills checked? Exit 1 when any is older than 120 days.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/paths.mjs';

export const MAX_DAYS = 120;
const CHECKED = /checked[^.\n]{0,60}?\b(\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* 20\d\d)/gi;

/** [{ date, days }] for every "checked ... 8 Nov 2026" in a text. */
export function checkedDates(text, now = Date.now()) {
  return [...text.matchAll(CHECKED)].map((m) => ({ date: m[1], days: Math.floor((now - Date.parse(`${m[1]} UTC`)) / 86_400_000) }));
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help')) {
    process.stdout.write(`Usage: node facts-age.mjs\nLists skill files whose "checked <date>" is older than ${MAX_DAYS} days. Exit code 1 when there are any.\n`);
  } else {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
    const old = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.md'))
      .flatMap((f) => checkedDates(readFileSync(path.join(dir, f), 'utf8')).filter((d) => d.days > MAX_DAYS).map((d) => `skills/${f}: checked ${d.date}, ${d.days} days ago`));
    for (const line of [...new Set(old)]) process.stdout.write(`${line}\n`);
    process.stdout.write(old.length ? 'Look these up again and change the date.\n' : 'Every dated fact is recent enough.\n');
    process.exitCode = old.length ? 1 : 0;
  }
}
