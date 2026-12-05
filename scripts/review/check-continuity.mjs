#!/usr/bin/env node
// Check one deliberately supplied, redacted ledger. Never fetch sources, run receipts, or publish.
import { readFile } from 'node:fs/promises';
import { isMain, runCli } from '../provision/common.mjs';
import { fail, info, ok, UsageError } from '../lib/log.mjs';

const HELP = `
Check the acceptance ledger for one substantial change or handoff.

Usage: node check-continuity.mjs <ledger.json> [--claim <ID|all>] [--json]

Without --claim, validates the handoff even if work is unfinished.
With --claim, exit 1 if that claim has failed, pending, or missing proof.
No commands, links, or publication actions from the ledger are run.
`;

const text = (value) => typeof value === 'string' && value.trim().length > 0;
const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const idPattern = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const matches = (regex, value) => typeof value === 'string' && regex.test(value);
const stages = ['local', 'preview', 'production'];
const ceiling = { 'beta-only': 'local', 'branch-only': 'local', preview: 'preview', production: 'production' };
const states = ['pass', 'fail', 'pending', 'na'];
const licenseStates = ['cleared', 'unknown', 'na'];

export function checkContinuity(ledger, { claim } = {}) {
  const errors = [];
  const targets = new Map(), criteria = new Map(), replaced = new Set(), receipts = new Map();
  const must = (ok, where, msg) => {
    if (!ok) errors.push(`${where}: ${msg}`);
    return !!ok;
  };
  const each = (value, where, validate, min = 0) => {
    if (!must(Array.isArray(value) && value.length >= min, where, min ? 'expected a non-empty list' : 'expected a list')) return;
    value.forEach((v, i) => validate(v, `${where}[${i}]`));
  };
  const requiredText = (row, fields, where) => {
    for (const field of fields) must(text(row[field]), `${where}.${field}`, 'give a non-empty value');
  };
  const evidence = (e, where, target, { sameStage = true } = {}) => {
    if (!must(record(e), where, 'provide recorded evidence')) return;
    requiredText(e, ['environment', 'method', 'observed', 'artifact', 'observer'], where);
    must(matches(sha, e.revision), `${where}.revision`, 'give the full Git SHA');
    must(stages.includes(e.stage), `${where}.stage`, 'use local, preview, or production');
    if (target) {
      must(e.revision === target.revision, `${where}.revision`, 'must match this app’s candidate revision');
      if (sameStage) must(e.stage === target.stage, `${where}.stage`, 'must match this app’s claim environment');
    }
  };

  if (!must(record(ledger), 'ledger', 'expected a JSON object')) return { ok: false, errors };
  must(ledger.version === 1, 'version', 'use version 1');
  must(text(ledger.scope), 'scope', 'describe the work and what is out of scope');
  const deliveryKnown = typeof ledger.delivery === 'string' && Object.hasOwn(ceiling, ledger.delivery);
  must(deliveryKnown, 'delivery', 'use beta-only, branch-only, preview, or production');
  each(ledger.targets, 'targets', (t, p) => {
    if (!must(record(t), p, 'expected an app target')) return;
    if (must(matches(slug, t.app) && !targets.has(t.app), `${p}.app`, 'give a unique app slug')) targets.set(t.app, t);
    must(text(t.branch), `${p}.branch`, 'name the Git branch');
    if (ledger.delivery === 'beta-only') must(typeof t.branch === 'string' && /^beta\/.+/.test(t.branch), `${p}.branch`, 'beta-only work needs a beta/ branch');
    must(matches(sha, t.revision), `${p}.revision`, 'give the full candidate Git SHA');
    if (must(stages.includes(t.stage), `${p}.stage`, 'use local, preview, or production') && deliveryKnown) {
      must(stages.indexOf(t.stage) <= stages.indexOf(ceiling[ledger.delivery]), `${p}.stage`, 'exceeds the recorded delivery scope');
    }
  }, 1);

  each(ledger.criteria, 'criteria', (c, p) => {
    if (!must(record(c), p, 'expected an acceptance criterion')) return;
    if (!must(matches(idPattern, c.id) && !criteria.has(c.id), `${p}.id`, 'give a unique stable ID, for example CHECKOUT-TOTAL')) return;
    requiredText(c, ['outcome', 'change', 'preserve'], p);
    must(typeof c.critical === 'boolean', `${p}.critical`, 'mark true or false');
    const expected = new Set(), checks = new Map();
    each(c.surfaces, `${p}.surfaces`, (s, at) => {
      const parts = typeof s === 'string' ? s.split('/') : [];
      if (must(parts.length === 3 && parts.every((x) => matches(slug, x)) && targets.has(parts[0]), at, 'use registered-app/mode/role')) {
        must(!expected.has(s), at, 'duplicate surface');
        expected.add(s);
      }
    }, 1);
    each(c.checks, `${p}.checks`, (r, at) => {
      if (!must(record(r) && expected.has(r.surface) && !checks.has(r.surface), at, 'give one check for a declared surface')) return;
      checks.set(r.surface, r);
      if (!must(states.includes(r.state), `${at}.state`, 'use pass, fail, pending, or na')) return;
      if (r.state === 'pass' || r.state === 'fail') evidence(r.evidence, `${at}.evidence`, targets.get(r.surface.split('/')[0]));
      else requiredText(r, ['reason'], at);
    });
    if (c.supersedes !== undefined && must(criteria.has(c.supersedes) && !replaced.has(c.supersedes), `${p}.supersedes`, 'name an earlier, not already superseded criterion')) {
      replaced.add(c.supersedes);
    }
    criteria.set(c.id, { ...c, expected, checks });
  }, 1);

  each(ledger.failures, 'failures', (r, p) => {
    if (!must(record(r) && criteria.get(r.criterion)?.expected.has(r.surface), p, 'reference a criterion and one of its declared surfaces')) return;
    const key = `${r.criterion}/${r.surface}`;
    if (!must(!receipts.has(key), p, 'one failure receipt per criterion surface; include related failures in reruns')) return;
    receipts.set(key, r);
    must(['open', 'resolved'].includes(r.status), `${p}.status`, 'use open or resolved');
    must(['product', 'fixture', 'infrastructure', 'unconfirmed'].includes(r.kind), `${p}.kind`, 'classify the failure');
    if (r.status === 'open') requiredText(r, ['next'], p);
    if (r.before !== undefined || r.status === 'resolved') {
      evidence(r.before, `${p}.before`);
      must(r.before?.state === 'fail', `${p}.before.state`, 'show a red baseline observation');
    }
    const target = targets.get(r.surface.split('/')[0]);
    let matchingPass = false;
    each(r.reruns, `${p}.reruns`, (e, at) => {
      if (!must(record(e) && [...states, 'skip'].includes(e.state), at, 'give a rerun with a recorded state or skip')) return;
      if (e.state === 'pass' || e.state === 'fail') {
        evidence(e, at, target, { sameStage: false });
        if (deliveryKnown) must(stages.indexOf(e.stage) <= stages.indexOf(ceiling[ledger.delivery]), `${at}.stage`, 'exceeds the recorded delivery scope');
        if (e.state === 'pass' && e.environment === r.before?.environment && e.method === r.before?.method && e.stage === r.before?.stage) matchingPass = true;
      } else requiredText(e, ['reason'], at);
      if (r.status === 'resolved') must(['pass', 'na'].includes(e.state), `${at}.state`, 'a failed, skipped or pending rerun keeps the receipt open');
    });
    if (r.status === 'resolved') {
      requiredText(r, ['rootCause', 'fix'], p);
      must(r.kind !== 'unconfirmed', `${p}.kind`, 'identify the confirmed failure category');
      must(r.before?.revision !== target.revision, `${p}.before.revision`, 'baseline must use a different Git SHA from the candidate');
      must(matchingPass, `${p}.reruns`, 'rerun the same check in the same environment and show it passes');
      must(criteria.get(r.criterion).checks.get(r.surface)?.state === 'pass', p, 'record the verified acceptance check for the repaired surface');
    }
  });

  each(ledger.priorArt, 'priorArt', (r, p) => {
    if (!must(record(r), p, 'expected a candidate or explicit research deferral')) return;
    if (r.decision === 'not-needed') {
      requiredText(r, ['reason'], p);
      return;
    }
    requiredText(r, ['source', 'fit', 'reason', 'licenseEvidence'], p);
    must(['reuse', 'adapt', 'reject', 'pending'].includes(r.decision), `${p}.decision`, 'record reuse, adapt, reject, pending, or not-needed');
    must(licenseStates.includes(r.codeLicense), `${p}.codeLicense`, 'use cleared, unknown, or na');
    must(licenseStates.includes(r.assetLicense), `${p}.assetLicense`, 'use cleared, unknown, or na');
    if (['reuse', 'adapt'].includes(r.decision)) {
      must(r.codeLicense !== 'unknown' && r.assetLicense !== 'unknown', p, 'unknown code or asset rights block reuse');
      must(r.codeLicense === 'cleared' || r.assetLicense === 'cleared', p, 'at least the reused material needs cleared rights');
    }
  }, 1);

  const items = [...criteria.values()].map(({ id, critical, expected, checks }) => {
    const surfaces = [...expected].map((surface) => {
      const state = checks.get(surface)?.state ?? 'missing';
      const receipt = receipts.get(`${id}/${surface}`);
      if (state === 'fail' && !replaced.has(id)) must(receipt?.status === 'open', `${id}/${surface}`, 'a failed check needs an open failure receipt');
      return { surface, state, openFailure: receipt?.status === 'open' };
    });
    const blocked = surfaces.some((r) => !['pass', 'na'].includes(r.state) || r.openFailure);
    const state = replaced.has(id) ? 'superseded' : blocked ? 'blocked' : surfaces.some((r) => r.state === 'pass') ? 'verified' : 'na';
    return { id, critical, state, surfaces };
  });
  const blocked = items.filter((r) => r.state === 'blocked');
  const ready = blocked.length === 0 && items.some((r) => r.state === 'verified');
  if (claim !== undefined && claim !== 'all') must(criteria.has(claim), 'claim', 'choose an existing criterion ID or all');
  const claimPassed = claim === 'all' ? ready : items.some((r) => r.id === claim && r.state === 'verified');
  const valid = errors.length === 0;
  return { ok: valid && (claim === undefined || claimPassed), valid, ready: valid && ready, errors, items, criticalBlocked: blocked.filter((r) => r.critical).map((r) => r.id) };
}

async function main(args) {
  if (args._.length !== 1) throw new UsageError('Give exactly one saved ledger file. See --help.');
  let ledger;
  try {
    ledger = JSON.parse(await readFile(args._[0], 'utf8'));
  } catch {
    fail('Could not read the ledger as JSON.');
    return { ok: false, error: 'Could not read the ledger as JSON.' };
  }
  const result = checkContinuity(ledger, { claim: args.claim });
  for (const message of result.errors) fail(message);
  for (const r of result.items ?? []) info(`${r.id}: ${r.state}${r.critical ? ' (critical)' : ''}`);
  if (result.ok) ok(args.claim ? 'Recorded evidence supports the requested claim.' : 'Ledger format is valid. Its open checks are not passes.');
  else if (result.valid) fail('The recorded evidence does not support the requested claim.');
  return result;
}

if (isMain(import.meta.url)) {
  runCli({ argv: process.argv.slice(2), spec: { string: ['claim'] }, help: HELP, main });
}
