import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkContinuity } from '../scripts/review/check-continuity.mjs';

const examplePath = fileURLToPath(new URL('../skills/review/examples/continuity.json', import.meta.url));
const script = fileURLToPath(new URL('../scripts/review/check-continuity.mjs', import.meta.url));
const example = () => JSON.parse(readFileSync(examplePath, 'utf8'));
const repaired = () => {
  const x = example();
  const c = x.criteria[0].checks;
  c[1] = {
    surface: c[1].surface, state: 'pass',
    evidence: { ...c[0].evidence, method: 'Reacquire the moving print.', observed: 'Mask clears and then reacquires.', artifact: 'artifacts/QA-23' },
  };
  x.failures.pop();
  return x;
};
const failsWith = (ledger, message) => {
  const result = checkContinuity(ledger, { claim: 'all' });
  assert.equal(result.ok, false);
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), message);
};

test('a valid handoff is not a completion claim; independent observed successes can still be claimed', () => {
  const x = example();
  const handoff = checkContinuity(x);
  assert.equal(handoff.ok, true);
  assert.equal(handoff.ready, false);
  assert.deepEqual(handoff.criticalBlocked, ['ALBUM-EDGE']);
  assert.deepEqual(handoff.items.map((c) => c.state), ['blocked', 'verified']);
  assert.equal(checkContinuity(x, { claim: 'ALBUM-CAPTION' }).ok, true);
  assert.equal(checkContinuity(x, { claim: 'ALBUM-EDGE' }).ok, false);
  assert.equal(checkContinuity(x, { claim: 'all' }).ok, false);
});

test('missing surface evidence or an open failure cannot get a pass from another surface', () => {
  const x = repaired();
  assert.equal(checkContinuity(x, { claim: 'all' }).ok, true);
  const c = x.criteria[0].checks[1];
  x.failures.push({ criterion: 'ALBUM-EDGE', surface: c.surface, status: 'open', kind: 'product', next: 'Retest the second hand.', reruns: [] });
  assert.equal(checkContinuity(x, { claim: 'all' }).ok, false, 'a stale pass does not close an open receipt');
  x.failures.pop();
  x.criteria[0].checks.splice(1, 1);
  const result = checkContinuity(x, { claim: 'ALBUM-EDGE' });
  assert.equal(result.valid, true);
  assert.equal(result.ok, false);
  assert.equal(result.items[0].surfaces[1].state, 'missing');
});

test('check validity: stable unique IDs, preservation, mapping and reasons', () => {
  const changes = [
    [(x) => { x.criteria[0].id = 'edge'; }, /stable ID/],
    [(x) => { x.criteria[1].id = x.criteria[0].id; }, /unique stable ID/],
    [(x) => { x.criteria[0].preserve = ''; }, /preserve/],
    [(x) => { x.criteria[0].surfaces[0] = 'unregistered/upload/member'; }, /registered-app\/mode\/role/],
    [(x) => { x.criteria[0].surfaces.push(x.criteria[0].surfaces[0]); }, /duplicate surface/],
    [(x) => { x.criteria[0].checks.push(x.criteria[0].checks[0]); }, /one check/],
    [(x) => { x.criteria[0].checks[2].reason = ''; }, /reason/],
    [(x) => { delete x.criteria[0].checks[0].evidence.observed; }, /observed/],
    [(x) => { x.criteria[0].checks[0].evidence.revision = x.targets[1].revision; }, /candidate revision/],
    [(x) => { x.criteria[0].checks[0].evidence.stage = 'preview'; }, /claim environment/],
    [(x) => { x.criteria[1].supersedes = 'MISSING-ID'; }, /earlier/],
    [(x) => { x.criteria[0].checks[0].state = 'fail'; x.failures.shift(); }, /open failure receipt/],
    [(x) => { x.criteria[0].checks[1].reason = ''; }, /reason/],
  ];
  for (const [mutate, want] of changes) {
    const x = example();
    mutate(x);
    failsWith(x, want);
  }
  assert.equal(checkContinuity(example(), { claim: 'UNKNOWN-ID' }).valid, false);
  assert.equal(checkContinuity(null).ok, false);
});

test('explicit superseding decision removes the historical blocker without certifying the original', () => {
  const x = example();
  x.criteria[1].supersedes = x.criteria[0].id;
  x.criteria[1].change = 'Owner now wants a single caption instead of editing the crop.';
  assert.equal(checkContinuity(x, { claim: 'all' }).ok, true);
  assert.equal(checkContinuity(x, { claim: 'ALBUM-EDGE' }).ok, false);
  assert.equal(checkContinuity(x).items[0].state, 'superseded');
});

test('all N/A is not a verified outcome', () => {
  const x = repaired();
  for (const k of x.criteria) for (const c of k.checks) Object.assign(c, { state: 'na', reason: 'Intentionally excluded in this fixture' });
  x.failures = [];
  const result = checkContinuity(x, { claim: 'all' });
  assert.equal(result.valid, true);
  assert.equal(result.ok, false);
});

test('failure receipts require red old behavior and a matching green rerun, not a skipped gate', () => {
  const changes = [
    [(r) => { r.rootCause = ''; }, /rootCause/],
    [(r) => { r.kind = 'unconfirmed'; }, /confirmed failure category/],
    [(r, x) => { r.before.revision = x.targets[0].revision; }, /baseline must use a different Git SHA/],
    [(r) => { r.before.state = 'pass'; }, /red baseline/],
    [(r) => { r.reruns[0].method = 'Different steps.'; }, /same check/],
    [(r) => { r.reruns[0].environment = 'Other fixture.'; }, /same environment/],
    [(r) => { r.reruns.push({ state: 'skip', reason: 'Device offline.' }); }, /keeps the receipt open/],
    [(r, x) => { x.failures[1].next = ''; }, /next/],
    [(r) => { r.reruns.push({ state: 'na' }); }, /reason/],
  ];
  for (const [mutate, want] of changes) {
    const x = example();
    mutate(x.failures[0], x);
    failsWith(x, want);
  }
});

test('delivery scope and separate reuse rights constrain claims', () => {
  const x = example();
  x.targets[0].branch = 'main';
  failsWith(x, /beta\/ branch/);
  x.targets[0].branch = 'beta/claim';
  x.targets[0].stage = 'production';
  failsWith(x, /delivery scope/);
  x.targets[0].stage = 'local';
  x.priorArt[0].assetLicense = 'unknown';
  failsWith(x, /unknown code or asset rights/);
  x.priorArt[0].decision = 'reject';
  assert.equal(checkContinuity(x).valid, true);
  const noTrackedResearch = repaired();
  noTrackedResearch.priorArt = [{ decision: 'not-needed', reason: 'A copy-only fix in this fixture.' }];
  assert.equal(checkContinuity(noTrackedResearch, { claim: 'all' }).ok, true);
});

test('production verification can accompany a local red-to-green regression, when delivery scope permits', () => {
  const x = repaired();
  x.delivery = 'production';
  x.targets[0].stage = 'production';
  for (const k of x.criteria) {
    for (const c of k.checks) if (c.state === 'pass') {
      c.evidence.stage = 'production';
      c.evidence.environment = 'QA on the approved production address.';
    }
  }
  assert.equal(checkContinuity(x, { claim: 'all' }).ok, true);
});

test('CLI reports distinct handoff and claim exit statuses and supports --json and --help', () => {
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const handoff = cli(examplePath, '--json');
  assert.equal(handoff.status, 0, handoff.stderr);
  assert.equal(JSON.parse(handoff.stdout).valid, true);
  const blocked = cli(examplePath, '--claim', 'all', '--json');
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.deepEqual(JSON.parse(blocked.stdout).criticalBlocked, ['ALBUM-EDGE']);
  const named = cli(examplePath, '--claim', 'ALBUM-CAPTION');
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /supports the requested claim/);
  assert.match(cli('--help').stdout, /does not|No commands/);
  assert.equal(cli().status, 2);
});
