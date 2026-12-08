#!/usr/bin/env node
// Is this change really live? Checks the public address of any app, not just a Shipyard one.
//
//   node live-check.mjs https://myapp.com --expect "New pricing" --commit <sha> --repo owner/name --wait 300
//
// Prints one tick, cross or warning per check. Exit 0: no check failed. 1: a check failed. 2: usage.
// --wait replaces sleep loops in the chat: it polls GitHub every 10 seconds for the commit's
// production deploy, and re-reads the page until the --expect text is there. --bypass-from reads
// a hosting bypass value (a name with BYPASS in it, never a Shipyard key) from the environment or
// the Shipyard keys file and sends it as a header to the app's own address; the value is never printed.
import { startedAs } from './agents/entry.mjs';
import { run as realRun } from './lib/run.mjs';
import { KNOWN_SECRETS, ACCOUNT_LEVEL_SECRETS, LIVE_ONLY_SECRETS, FULL_ACCESS_SECRETS, PER_APP_SECRETS } from './lib/secrets.mjs';

const USAGE = `Usage: node live-check.mjs <address> [--expect "<text>"]... [--path <p>]... [--signed-out-api <p>]...
                          [--commit <sha> --repo <owner/name>] [--wait <seconds>] [--bypass-from <ENV_NAME>]
                          [--allow-local] [--json] [--help]

Checks that a change is really live on the public address:
  the address answers 200 over https and is not a login wall (a preview link is not the public site)
  --expect          this text is in the page (repeatable)
  --path            this page also answers 200, for example /pricing (repeatable)
  --signed-out-api  this API route answers 401 with JSON when signed out, not a redirect (repeatable)
  --commit, --repo  GitHub says this commit's production deploy succeeded (needs the gh tool).
                    Pass the full 40-character commit id; a short one is looked up first.
  --wait            keep checking the deploy and the --expect text for up to this many seconds
                    (default 0, max 900)
  --bypass-from     send the hosting bypass value from this variable or the keys file (never printed).
                    Only a name with BYPASS in it, such as VERCEL_AUTOMATION_BYPASS_SECRET.
                    Shipyard keys (OPENAI_API_KEY, VERCEL_TOKEN and the rest) are refused.
  --allow-local     allow http and localhost addresses (for tests)
Exit 0: no check failed (the last line says if the commit could not be confirmed). 1: a check failed. 2: usage.`;

const TIMEOUT_MS = 10_000;
const POLL_MS = 10_000;
const MAX_WAIT = 900;
const MAX_REDIRECTS = 5;
const BYPASS_HEADER = 'x-vercel-protection-bypass';
// Where hosts send a visitor who must sign in first: Vercel, Cloudflare Access, Netlify, GitHub.
const LOGIN_PAGES = [/^https:\/\/([a-z0-9-]+\.)*vercel\.com\//i, /^https:\/\/[^/]*\.cloudflareaccess\.com\//i, /^https:\/\/app\.netlify\.com\//i, /^https:\/\/github\.com\/login/i];
const LOGIN_BODY = /<title>[^<]*(Authentication Required|Vercel Authentication|Log ?in to Vercel|Password protected|Cloudflare Access)[^<]*<\/title>|vercel\.com\/sso-api/i;
const LOGIN_WALL = 'This address is behind a login wall, so it is a preview and not the public site';
// Every key the Shipyard keys file knows. None of them is a bypass value, so none is ever sent.
const SHIPYARD_KEYS = new Set([...KNOWN_SECRETS.map((k) => k.name), ...ACCOUNT_LEVEL_SECRETS, ...LIVE_ONLY_SECRETS, ...FULL_ACCESS_SECRETS, ...PER_APP_SECRETS]);

/** Is this variable name clearly a hosting bypass value, and not one of the Shipyard keys? */
export function isBypassName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && /BYPASS/i.test(name) && !SHIPYARD_KEYS.has(name.toUpperCase());
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const opts = { address: '', expect: [], paths: [], apis: [], commit: '', repo: '', wait: 0, bypassFrom: '', allowLocal: false, json: false, help: false };
  const takes = { '--expect': 'expect', '--path': 'paths', '--signed-out-api': 'apis', '--commit': 'commit', '--repo': 'repo', '--wait': 'wait', '--bypass-from': 'bypassFrom' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--allow-local') opts.allowLocal = true;
    else if (a in takes) {
      const v = argv[++i];
      if (v === undefined) return { error: `${a} needs a value.` };
      const key = takes[a];
      if (Array.isArray(opts[key])) opts[key].push(v);
      else opts[key] = v;
    } else if (a.startsWith('-')) return { error: `Unknown option ${a}.` };
    else if (opts.address) return { error: `Only one address, got ${a} as well.` };
    else opts.address = a;
  }
  if (opts.help) return opts;
  if (!opts.address) return { error: 'Give the live address.' };
  const wait = Number(opts.wait);
  if (!Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT) return { error: `--wait is whole seconds from 0 to ${MAX_WAIT}.` };
  opts.wait = wait;
  if (Boolean(opts.commit) !== Boolean(opts.repo)) return { error: '--commit and --repo go together.' };
  if (opts.commit && !/^[0-9a-f]{7,40}$/i.test(opts.commit)) return { error: '--commit is a commit id (the full 40 letters 0-9 and a-f; a short one of 7 or more is looked up).' };
  if (opts.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) return { error: '--repo is owner/name.' };
  if (opts.bypassFrom && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(opts.bypassFrom)) return { error: '--bypass-from is a variable name, not a value.' };
  if (opts.bypassFrom && !isBypassName(opts.bypassFrom)) return { error: `--bypass-from only takes a hosting bypass value (a name with BYPASS in it, such as VERCEL_AUTOMATION_BYPASS_SECRET), never a Shipyard key. ${opts.bypassFrom} is refused and nothing was sent.` };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(opts.address) ? opts.address : `https://${opts.address}`);
  } catch {
    return { error: `${opts.address} is not a web address.` };
  }
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname) || url.hostname.endsWith('.localhost');
  if (!opts.allowLocal && url.protocol !== 'https:') return { error: 'The live address must use https.' };
  if (!opts.allowLocal && local) return { error: 'That is this computer, not the live site (tests pass --allow-local).' };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'The address must start with https://.' };
  opts.url = url;
  return opts;
}

/** Turn &amp; &lt; &#39; &#x27; and friends back into characters. */
export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', ndash: '–', mdash: '—' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return named[e.toLowerCase()] ?? m;
  });
}

const squash = (s) => s.replace(/\s+/g, ' ');
/** Is this text in the page source, as written or with entities decoded? */
export function pageHas(body, text) {
  if (body.includes(text)) return true;
  const decoded = decodeEntities(body);
  return decoded.includes(text) || squash(decoded).includes(squash(text));
}

/** Does this response look like a hosting login page? */
export function looksLikeLoginWall({ status, finalUrl, body }) {
  if (status === 401 || status === 403) return true;
  if (LOGIN_PAGES.some((re) => re.test(String(finalUrl ?? '')))) return true;
  return LOGIN_BODY.test(body ?? '');
}

/**
 * Fetch one address, following up to 5 redirects by hand so the bypass header only ever goes
 * to the app's own origin. Returns { status, finalUrl, body, contentType, location, error }.
 */
async function getPage(fetchImpl, url, { origin, headers, follow = true }) {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const sameOrigin = current.origin === origin;
    let res;
    try {
      res = await fetchImpl(current.href, {
        redirect: 'manual',
        headers: sameOrigin ? headers : {},
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const why = err && typeof err === 'object' && 'name' in err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'no answer within 10 seconds' : 'could not connect';
      return { status: 0, finalUrl: current.href, body: '', contentType: '', location: '', error: why };
    }
    const location = res.headers.get('location') ?? '';
    if (res.status >= 300 && res.status < 400 && location) {
      if (!follow) return { status: res.status, finalUrl: current.href, body: '', contentType: '', location, error: '' };
      current = new URL(location, current);
      continue;
    }
    const body = await res.text().catch(() => '');
    return { status: res.status, finalUrl: current.href, body, contentType: res.headers.get('content-type') ?? '', location: '', error: '' };
  }
  return { status: 0, finalUrl: current.href, body: '', contentType: '', location: '', error: 'too many redirects' };
}

const ghError = (r) => (r.code === 127 ? 'the gh tool is not installed' : 'GitHub did not answer');

/** GitHub's deployments list only matches a full commit id, so look a short one up first. */
async function fullCommit(runImpl, repo, sha) {
  if (sha.length === 40) return { sha: sha.toLowerCase() };
  const r = await runImpl('gh', ['api', `repos/${repo}/commits/${sha}`, '--jq', '.sha'], { timeoutMs: 20_000 });
  if (r.code !== 0) return { error: r.code === 127 ? ghError(r) : `GitHub could not find commit ${sha} in ${repo}` };
  const full = String(r.stdout ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(full)) return { error: 'GitHub sent something unexpected' };
  return { sha: full };
}

/** Does this repo have any deploys on GitHub at all? false means its host does not report them. */
async function repoHasDeploys(runImpl, repo) {
  const r = await runImpl('gh', ['api', `repos/${repo}/deployments?per_page=1`], { timeoutMs: 20_000 });
  if (r.code !== 0) return true;
  try { const list = JSON.parse(r.stdout); return !Array.isArray(list) || list.length > 0; } catch { return true; }
}

/** The newest production deploy GitHub knows for this commit: { state, environment } or null. */
async function productionDeploy(runImpl, repo, sha) {
  const list = await runImpl('gh', ['api', `repos/${repo}/deployments?sha=${sha}&per_page=30`], { timeoutMs: 20_000 });
  if (list.code !== 0) return { error: ghError(list) };
  let deployments;
  try { deployments = JSON.parse(list.stdout); } catch { return { error: 'GitHub sent something unexpected' }; }
  if (!Array.isArray(deployments) || deployments.length === 0) return { none: true };
  const prod = deployments
    .filter((d) => d && (d.production_environment === true || /^production$/i.test(String(d.environment ?? ''))))
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  if (prod.length === 0) return { none: true, other: deployments.length };
  const statuses = await runImpl('gh', ['api', `repos/${repo}/deployments/${prod[0].id}/statuses?per_page=1`], { timeoutMs: 20_000 });
  if (statuses.code !== 0) return { error: 'GitHub did not answer' };
  let list2;
  try { list2 = JSON.parse(statuses.stdout); } catch { return { error: 'GitHub sent something unexpected' }; }
  const state = Array.isArray(list2) && list2[0] ? String(list2[0].state ?? 'pending') : 'pending';
  return { state, environment: String(prod[0].environment ?? 'production') };
}

/**
 * @param {string[]} argv
 * @param {{ say?: (line: string) => void, fetch?: typeof fetch, run?: typeof realRun, env?: Record<string, string | undefined>, getSecret?: (name: string) => Promise<string>, sleep?: (ms: number) => Promise<void>, now?: () => number }} [deps]
 */
export async function run(argv, deps = {}) {
  const say = deps.say ?? ((line) => console.log(line));
  const opts = parseArgs(argv);
  if ('error' in opts) {
    say(`${opts.error}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    say(USAGE);
    return 0;
  }
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const runImpl = deps.run ?? realRun;
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;

  /** @type {{ ok: boolean, warn?: boolean, check: string, detail: string }[]} */
  const results = [];
  const tick = (check, detail) => results.push({ ok: true, check, detail });
  const cross = (check, detail) => results.push({ ok: false, check, detail });
  const warn = (check, detail) => results.push({ ok: true, warn: true, check, detail });

  const headers = {};
  if (opts.bypassFrom) {
    // parseArgs already refused anything that is not a bypass name; check again before reading a value.
    if (!isBypassName(opts.bypassFrom)) {
      say(`${opts.bypassFrom} is not a hosting bypass value, so it is not sent.`);
      return 2;
    }
    let value = env[opts.bypassFrom];
    if (!value) {
      try {
        const getSecret = deps.getSecret ?? (await import('./lib/secrets.mjs')).getSecret;
        value = await getSecret(opts.bypassFrom);
      } catch {
        value = '';
      }
    }
    if (!value) {
      say(`${opts.bypassFrom} is not set here or in the keys file.`);
      return 2;
    }
    headers[BYPASS_HEADER] = value;
  }
  const origin = opts.url.origin;
  // One deadline for the whole run: the deploy wait and the --expect retries share it.
  const deadline = now() + opts.wait * 1000;

  // 1. The deploy for this commit, first, so the page checks see the new version.
  if (opts.commit) {
    const short = opts.commit.slice(0, 7);
    const resolved = await fullCommit(runImpl, opts.repo, opts.commit);
    let last;
    let noDeploysAtAll = false;
    if (resolved.error) last = { error: resolved.error };
    else {
      for (;;) {
        last = await productionDeploy(runImpl, opts.repo, resolved.sha);
        if (last.error || last.state === 'success' || last.state === 'failure' || last.state === 'error') break;
        // A repo with no deploys at all has a host that does not report them: waiting will not help.
        if (last.none && !last.other && !(await repoHasDeploys(runImpl, opts.repo))) { noDeploysAtAll = true; break; }
        if (now() + POLL_MS > deadline) break;
        await sleep(POLL_MS);
      }
    }
    if (last.error) warn('commit', `Could not confirm which commit is live: ${last.error}.`);
    else if (noDeploysAtAll) warn('commit', `Could not confirm which commit is live: ${opts.repo} has no deploys on GitHub, so its host does not report them. A browser check is the proof.`);
    else if (last.none) warn('commit', `Could not confirm which commit is live: GitHub has no production deploy for ${short}${opts.wait ? ` after ${opts.wait} s` : ''}.`);
    else if (last.state === 'success') tick('commit', `GitHub says ${short} is deployed to ${last.environment}.`);
    else if (last.state === 'failure' || last.state === 'error') cross('commit', `The ${last.environment} deploy of ${short} failed.`);
    else cross('commit', `The ${last.environment} deploy of ${short} is still "${last.state}"${opts.wait ? ` after ${opts.wait} s` : ''}. Run again with a longer --wait.`);
  }

  // 2. The address itself. With --wait and --expect, re-read it until the text is there or time runs out.
  let page;
  for (;;) {
    page = await getPage(fetchImpl, opts.url.href, { origin, headers });
    if (opts.expect.length === 0 || looksLikeLoginWall(page)) break;
    if (!page.error && page.status === 200 && opts.expect.every((t) => pageHas(page.body, t))) break;
    if (now() + POLL_MS > deadline) break;
    await sleep(POLL_MS);
  }
  let pageOk = false;
  if (page.error) cross('address', `${opts.url.href}: ${page.error}.`);
  else if (looksLikeLoginWall(page)) cross('address', `${LOGIN_WALL} (${opts.url.href}).`);
  else if (page.status !== 200) cross('address', `${opts.url.href} answered ${page.status}, not 200.`);
  else {
    pageOk = true;
    tick('address', `${opts.url.href} answers 200${new URL(page.finalUrl).origin !== origin ? ` (via ${page.finalUrl})` : ''}.`);
  }

  // 3. The text the change adds.
  for (const text of opts.expect) {
    if (!pageOk) cross('expect', `"${text}": not checked, the page did not load.`);
    else if (pageHas(page.body, text)) tick('expect', `"${text}" is in the page.`);
    else cross('expect', `"${text}" is not in the page source; a page drawn in the browser needs a browser check.`);
  }

  // 4. Other pages.
  for (const p of opts.paths) {
    const url = new URL(p, opts.url);
    const r = await getPage(fetchImpl, url.href, { origin, headers });
    if (r.error) cross('path', `${url.pathname}: ${r.error}.`);
    else if (looksLikeLoginWall(r)) cross('path', `${url.pathname}: ${LOGIN_WALL}.`);
    else if (r.status !== 200) cross('path', `${url.pathname} answered ${r.status}, not 200.`);
    else tick('path', `${url.pathname} answers 200.`);
  }

  // 5. Signed-out API calls: 401 with JSON, never a redirect to the sign-in page.
  for (const p of opts.apis) {
    const url = new URL(p, opts.url);
    const r = await getPage(fetchImpl, url.href, { origin, headers, follow: false });
    if (r.error) cross('signed-out-api', `${url.pathname}: ${r.error}.`);
    else if (r.location) cross('signed-out-api', `${url.pathname} redirects (${r.status} to ${r.location}) instead of answering 401 JSON. The browser follows it, gets a 200 sign-in page, and the app thinks the call worked.`);
    else if (r.status !== 401) cross('signed-out-api', `${url.pathname} answered ${r.status} when signed out, not 401.`);
    else {
      let json = /json/i.test(r.contentType);
      if (json) { try { JSON.parse(r.body); } catch { json = false; } }
      if (json) tick('signed-out-api', `${url.pathname} answers 401 JSON when signed out.`);
      else cross('signed-out-api', `${url.pathname} answers 401 but not with JSON.`);
    }
  }

  const failed = results.some((r) => !r.ok);
  const warned = results.some((r) => r.warn);
  const summary = failed
    ? 'Not live yet: fix the crosses before calling it done.'
    : warned
      ? 'The page checks passed, but the commit could not be confirmed. Do not call it live until a browser check shows the change.'
      : 'Every check passed.';
  if (opts.json) say(JSON.stringify({ ok: !failed, confirmed: !failed && !warned, summary, address: opts.url.href, checks: results }, null, 2));
  else {
    for (const r of results) say(`${r.warn ? '!' : r.ok ? '✓' : '✗'} ${r.detail}`);
    say(summary);
  }
  return failed ? 1 : 0;
}

if (startedAs(import.meta.url, 'live-check.mjs')) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
