// The publishing checklist, filled in from what verify measured. Nobody types a PASS: a row passes only when every
// check behind it ran and passed. Rows no script can judge are listed as open, with what to look at.

const ROWS = [
  ['Visitors can open it (no login wall)', ['protection']],
  ['Pages, robots.txt, sitemap.xml and a real "not found" page', ['routes']],
  ['Search and share details in the code', ['hygiene']],
  ['Speed and accessibility scores', ['lighthouse']],
  ['Phone look, light and dark', ['browser']],
  ['No leaked keys', ['secrets']],
  ['Sign-in works', ['auth']],
  ['People cannot see each other\'s data', ['database', 'isolation']],
  ['Pages behind sign-in are closed to strangers', ['proxy']],
  ['Types and tests', ['code']],
  ['The online version is the latest one', ['version']],
];

const BY_HAND = [
  ['Who may see it', 'public, or private with every page hidden from search engines, as the owner decided'],
  ['Share card', 'send the address to yourself in a chat app and look at the picture and text'],
  ['Google Search Console', 'property, sitemap and indexing (launch: search-console.md)'],
  ['Legal pages', 'read by the owner and checked by someone who knows the law'],
];

/** Rows [{ row, status: 'PASS'|'FAIL'|'PENDING', evidence }] for a verify result. */
export function publicationRows(result) {
  const byName = new Map(result.checks.map((c) => [c.name, c]));
  const rows = ROWS.map(([row, names]) => {
    const found = names.map((n) => byName.get(n) ?? { name: n, skipped: true, reason: 'not run' });
    const failed = found.filter((c) => !c.ok && !c.skipped);
    const skipped = found.filter((c) => c.skipped);
    if (failed.length) return { row, status: 'FAIL', evidence: failed.map((c) => c.summary).join('; ') };
    if (skipped.length) return { row, status: 'PENDING', evidence: skipped.map((c) => c.reason).join('; ') };
    return { row, status: 'PASS', evidence: found.map((c) => c.summary).join('; ') };
  });
  return [...rows, ...BY_HAND.map(([row, look]) => ({ row, status: 'PENDING', evidence: `by hand: ${look}` }))];
}

const cell = (s) => String(s ?? '').replace(/\s+/g, ' ').replaceAll('|', '\\|').trim();

export function publicationTable(result) {
  return [
    `# Publishing checklist: ${cell(result.app)}`,
    '',
    `Written by verify on ${result.ranAt}${result.url ? ` for ${result.url}` : ''}. Run verify again after a fix: it replaces this file.`,
    '',
    '| Check | Status | What was seen |',
    '|---|---|---|',
    ...publicationRows(result).map((r) => `| ${cell(r.row)} | ${r.status} | ${cell(r.evidence)} |`),
    '',
  ].join('\n');
}
