import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { decodeEntities, looksLikeLoginWall, pageHas, parseArgs, run } from '../scripts/live-check.mjs';

const BYPASS = 'bypass-value-never-printed-123';
const SHA = 'abcdef1234' + '0'.repeat(30);
let homeHits = 0;
let slowHits = 0;
let server;
let base;
let lastBypass = null;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/slow') {
      slowHits++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(slowHits >= 3 ? '<p>Fresh copy</p>' : '<p>Old copy</p>');
    } else if (url.pathname === '/') {
      homeHits++;
      lastBypass = req.headers['x-vercel-protection-bypass'] ?? null;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><title>Home</title><h1>New pricing &amp; plans</h1><p>Don&#39;t wait</p></html>');
    } else if (url.pathname === '/pricing') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('ok');
    } else if (url.pathname === '/preview') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Authentication Required</title></head><body>Vercel</body></html>');
    } else if (url.pathname === '/wall') {
      res.writeHead(401, { 'content-type': 'text/html' });
      res.end('no');
    } else if (url.pathname === '/api/good') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"sign in"}');
    } else if (url.pathname === '/api/redirect') {
      res.writeHead(307, { location: '/login' });
      res.end();
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((r) => server.close(r)));

const check = async (argv, deps = {}) => {
  const said = [];
  const code = await run([...argv, '--allow-local'], { say: (l) => said.push(l), sleep: async () => {}, ...deps });
  return { code, out: said.join('\n') };
};

test('--help exits 0; a missing address, a bad --wait or http without --allow-local exit 2', async () => {
  const said = [];
  assert.equal(await run(['--help'], { say: (l) => said.push(l) }), 0);
  assert.match(said.join('\n'), /--signed-out-api/);
  assert.equal(await run([], { say: () => {} }), 2);
  assert.equal(await run(['https://a.example', '--wait', '901'], { say: () => {} }), 2);
  assert.equal(await run(['https://a.example', '--commit', 'abc1234'], { say: () => {} }), 2);
  assert.equal(await run(['http://a.example'], { say: () => {} }), 2);
  assert.equal(await run(['http://localhost:3000'], { say: () => {} }), 2);
  assert.equal(parseArgs(['myapp.com']).url.href, 'https://myapp.com/');
});

test('a page that answers 200 with the expected text passes (entities decoded)', async () => {
  const { code, out } = await check([base, '--expect', 'New pricing & plans', '--expect', "Don't wait", '--path', '/pricing']);
  assert.equal(code, 0, out);
  assert.match(out, /✓ .*answers 200/);
  assert.match(out, /✓ "New pricing & plans" is in the page/);
  assert.match(out, /✓ \/pricing answers 200/);
});

test('missing text is a cross that points at a browser check', async () => {
  const { code, out } = await check([base, '--expect', 'zzz-not-there']);
  assert.equal(code, 1);
  assert.match(out, /✗ "zzz-not-there" is not in the page source; a page drawn in the browser needs a browser check/);
});

test('a hosting login page or a 401 is called a login wall, not the public site', async () => {
  for (const p of ['/preview', '/wall']) {
    const { code, out } = await check([`${base}${p}`]);
    assert.equal(code, 1, p);
    assert.match(out, /This address is behind a login wall, so it is a preview and not the public site/, p);
  }
  assert.equal(looksLikeLoginWall({ status: 200, finalUrl: 'https://vercel.com/login?next=x', body: '' }), true);
  assert.equal(looksLikeLoginWall({ status: 200, finalUrl: 'https://github.com/owner/repo', body: '' }), false);
});

test('a signed-out API call must answer 401 JSON, and a redirect is a cross', async () => {
  const good = await check([base, '--signed-out-api', '/api/good']);
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /✓ \/api\/good answers 401 JSON/);
  const bad = await check([base, '--signed-out-api', '/api/redirect']);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /✗ \/api\/redirect redirects \(307 to \/login\) instead of answering 401 JSON/);
});

test('--commit polls GitHub until the production deploy succeeds (third status call)', async () => {
  const calls = [];
  let statusCalls = 0;
  let clock = 0;
  const fakeRun = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[1].includes('/statuses')) {
      statusCalls++;
      return { code: 0, stdout: JSON.stringify([{ state: statusCalls >= 3 ? 'success' : 'in_progress' }]), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify([{ id: 7, environment: 'Preview', production_environment: false, created_at: '2026-12-04T10:00:00Z' }, { id: 9, environment: 'Production', production_environment: true, created_at: '2026-12-04T10:01:00Z' }]), stderr: '' };
  };
  const { code, out } = await check([base, '--commit', SHA, '--repo', 'owner/app', '--wait', '60'], {
    run: fakeRun,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(code, 0, out);
  assert.equal(statusCalls, 3);
  assert.ok(calls.every((c) => c.startsWith('gh api repos/owner/app/deployments')), calls.join('\n'));
  assert.ok(calls.some((c) => c.includes('deployments/9/statuses')), 'reads the production deploy, not the preview');
  assert.match(out, /✓ GitHub says abcdef1 is deployed to Production/);
  assert.match(out, /Every check passed\.$/);
});

test('--commit: a short id is turned into the full one before asking for deploys', async () => {
  const calls = [];
  const fakeRun = async (cmd, args) => {
    calls.push(args.join(' '));
    if (args[1] === 'repos/o/a/commits/abcdef1') return { code: 0, stdout: `${SHA}\n`, stderr: '' };
    if (args[1].includes('/statuses')) return { code: 0, stdout: '[{"state":"success"}]', stderr: '' };
    return { code: 0, stdout: '[{"id":3,"environment":"production","created_at":"x"}]', stderr: '' };
  };
  const { code, out } = await check([base, '--commit', 'abcdef1', '--repo', 'o/a'], { run: fakeRun });
  assert.equal(code, 0, out);
  assert.equal(calls[0], 'api repos/o/a/commits/abcdef1 --jq .sha');
  assert.ok(calls.some((c) => c.includes(`deployments?sha=${SHA}&`)), calls.join('\n'));
  const unknown = await check([base, '--commit', 'abcdef1', '--repo', 'o/a'], { run: async () => ({ code: 1, stdout: '', stderr: 'Not Found' }) });
  assert.equal(unknown.code, 0);
  assert.match(unknown.out, /! Could not confirm which commit is live: GitHub could not find commit abcdef1 in o\/a/);
});

test('--commit: a repo with no deploys on GitHub stops waiting at once', async () => {
  let clock = 0;
  let calls = 0;
  let slept = 0;
  const { code, out } = await check([base, '--commit', SHA, '--repo', 'o/a', '--wait', '300'], {
    run: async () => { calls++; return { code: 0, stdout: '[]', stderr: '' }; },
    now: () => clock,
    sleep: async (ms) => { slept++; clock += ms; },
  });
  assert.equal(code, 0, out);
  assert.equal(slept, 0, 'no waiting');
  assert.equal(calls, 2, 'one look for the commit, one for the repo');
  assert.match(out, /has no deploys on GitHub, so its host does not report them/);
});

test('a commit that could not be confirmed changes the last line and the JSON', async () => {
  const noGh = async () => ({ code: 127, stdout: '', stderr: '' });
  const text = await check([base, '--commit', SHA, '--repo', 'o/a'], { run: noGh });
  assert.equal(text.code, 0);
  assert.doesNotMatch(text.out, /Every check passed/);
  assert.match(text.out, /The page checks passed, but the commit could not be confirmed/);
  const json = await check([base, '--commit', SHA, '--repo', 'o/a', '--json'], { run: noGh });
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.confirmed, false);
  assert.match(parsed.summary, /could not be confirmed/);
  const clean = JSON.parse((await check([base, '--json'])).out);
  assert.equal(clean.confirmed, true);
});

test('--wait re-reads the page until the --expect text is there', async () => {
  slowHits = 0;
  let clock = 0;
  const { code, out } = await check([`${base}/slow`, '--expect', 'Fresh copy', '--wait', '60'], { now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.equal(code, 0, out);
  assert.equal(slowHits, 3);
  slowHits = 0;
  const noWait = await check([`${base}/slow`, '--expect', 'Fresh copy']);
  assert.equal(noWait.code, 1);
  assert.equal(slowHits, 1);
});

test('--commit: still deploying when the wait ends is a cross; no gh is only a warning', async () => {
  let clock = 0;
  const pending = async (cmd, args) => args[1].includes('/statuses')
    ? { code: 0, stdout: '[{"state":"pending"}]', stderr: '' }
    : { code: 0, stdout: '[{"id":1,"environment":"production","created_at":"x"}]', stderr: '' };
  const slow = await check([base, '--commit', SHA, '--repo', 'o/a', '--wait', '30'], { run: pending, now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.equal(slow.code, 1);
  assert.match(slow.out, /still "pending" after 30 s/);
  const noGh = await check([base, '--commit', SHA, '--repo', 'o/a'], { run: async () => ({ code: 127, stdout: '', stderr: '' }) });
  assert.equal(noGh.code, 0, noGh.out);
  assert.match(noGh.out, /! Could not confirm which commit is live: the gh tool is not installed/);
  const none = await check([base, '--commit', SHA, '--repo', 'o/a'], { run: async () => ({ code: 0, stdout: '[]', stderr: '' }) });
  assert.equal(none.code, 0);
  assert.match(none.out, /could not confirm which commit is live/i);
});

test('--bypass-from sends the value as a header and never prints it', async () => {
  lastBypass = null;
  const { code, out } = await check([base, '--bypass-from', 'MY_BYPASS', '--expect', 'nope', '--json'], { env: { MY_BYPASS: BYPASS } });
  assert.equal(code, 1);
  assert.equal(lastBypass, BYPASS);
  assert.ok(!out.includes(BYPASS));
  lastBypass = null;
  const fromKeys = await check([base, '--bypass-from', 'MY_BYPASS'], { env: {}, getSecret: async () => BYPASS });
  assert.equal(fromKeys.code, 0);
  assert.equal(lastBypass, BYPASS);
  assert.ok(!fromKeys.out.includes(BYPASS));
  const missing = await check([base, '--bypass-from', 'MY_BYPASS'], { env: {}, getSecret: async () => { throw new Error(`no ${BYPASS}`); } });
  assert.equal(missing.code, 2);
  assert.ok(!missing.out.includes(BYPASS));
});

test('--bypass-from refuses Shipyard keys and names without BYPASS: exit 2, nothing fetched', async () => {
  for (const name of ['OPENAI_API_KEY', 'VERCEL_TOKEN', 'GH_TOKEN', 'STRIPE_LIVE_SECRET_KEY', 'MY_SECRET']) {
    homeHits = 0;
    lastBypass = null;
    const said = [];
    let fetched = 0;
    const code = await run([base, '--bypass-from', name, '--allow-local'], {
      say: (l) => said.push(l),
      env: { [name]: BYPASS },
      getSecret: async () => BYPASS,
      fetch: async (...a) => { fetched++; return globalThis.fetch(...a); },
    });
    assert.equal(code, 2, name);
    assert.equal(fetched, 0, name);
    assert.equal(homeHits, 0, name);
    assert.equal(lastBypass, null, name);
    assert.ok(!said.join('\n').includes(BYPASS), name);
    assert.match(said.join('\n'), /only takes a hosting bypass value/, name);
  }
  assert.ok(!('error' in parseArgs(['https://a.example', '--bypass-from', 'VERCEL_AUTOMATION_BYPASS_SECRET'])));
});

test('helpers decode entities and find text across whitespace', () => {
  assert.equal(decodeEntities('a &amp; b &#x27;c&#39; &lt;d&gt;'), "a & b 'c' <d>");
  assert.equal(pageHas('<p>Hello\n   world</p>', 'Hello world'), true);
  assert.equal(pageHas('<p>Hello</p>', 'Goodbye'), false);
});
