// Is the website at this address really this app? The template's /api/health answers with the app's slug
// ("app"), so Shipyard can tell the student's own site from a stranger's site that happens to answer 200.

/**
 * Ask an address who it is.
 * -> 'same'    /api/health names this app
 *    'other'   /api/health names a different app
 *    'health'  a health answer without a name (an app made before the name was added)
 *    'unknown' no health answer at all
 * `commit` is the version the site runs, when it says so.
 */
export async function identify(url, slug, { fetch: doFetch = fetch, timeoutMs = 15_000 } = {}) {
  let body;
  let finalHost = '';
  try {
    const target = `${String(url).replace(/\/$/, '')}/api/health`;
    const res = await doFetch(target, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', 'user-agent': 'shipyard-check' } });
    finalHost = res.url ? new URL(res.url).host : '';
    body = JSON.parse((await res.text()).slice(0, 20_000));
  } catch {
    return { who: 'unknown', commit: null, app: null, finalHost };
  }
  if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') return { who: 'unknown', commit: null, app: null, finalHost };
  const commit = typeof body.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(body.commit) ? body.commit.toLowerCase() : null;
  if (typeof body.app !== 'string' || body.app === '') return { who: 'health', commit, app: null, finalHost };
  return { who: body.app === slug ? 'same' : 'other', commit, app: body.app, finalHost };
}
