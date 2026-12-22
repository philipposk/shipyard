// Put the app online (Vercel production), check the public site really opens,
// then tell Supabase the app's real address.
import path from 'node:path';
import { existsSync } from 'node:fs';
import * as realVercel from '../lib/vercel.mjs';
import { run as realRun } from '../lib/run.mjs';
import * as realProfile from '../lib/profile.mjs';
import * as log from '../lib/log.mjs';
import { ProvisionError, readAppConfig, updateAppConfig, git, originOf } from './common.mjs';
import { setAuthUrlsForApp } from './supabase-core.mjs';
import { linkFolder, pickSiteUrl, readLink } from './vercel-core.mjs';
import { identify } from '../lib/app-identity.mjs';

const SITE_URL_NAME = 'NEXT_PUBLIC_SITE_URL';
const LOGIN_PAGE = /vercel\.com\/(?:sso|login)|_vercel\/sso|Authentication Required/i;

/** Refuse to deploy unless this folder is exactly what is on GitHub. Returns the commit. Throws a plain-English error. */
export async function checkSavedAndPushed(run, appDir) {
  const status = await git(run, appDir, ['status', '--porcelain', '--', '.', `:(exclude).shipyard-app.json`]);
  if (status.code !== 0) {
    throw new ProvisionError('This folder is not a git repository, so Shipyard can not tell what is saved. Commit and push first.');
  }
  if (status.out !== '') {
    throw new ProvisionError('You have changes that are not saved yet. Commit and push first, so the version online matches GitHub.');
  }
  // Ask GitHub first: the local note of what is on GitHub can be days old, and deploying an old version would replace a newer one.
  const fetched = await git(run, appDir, ['fetch', '--quiet', 'origin', 'main']);
  if (fetched.code !== 0) {
    throw new ProvisionError('Shipyard could not ask GitHub for the latest version (no internet, no access, or the main branch is not on GitHub yet). Commit and push first (git push -u origin main), then try again.');
  }
  const heads = await git(run, appDir, ['rev-parse', 'HEAD', 'refs/remotes/origin/main']);
  const [local, remote] = heads.out.split(/\r?\n/);
  if (heads.code !== 0 || !local || !remote) {
    throw new ProvisionError('The main branch is not on GitHub yet. Commit and push first (git push -u origin main).');
  }
  if (local !== remote) {
    const behind = await git(run, appDir, ['merge-base', '--is-ancestor', local, remote]);
    if (behind.code === 0) {
      throw new ProvisionError('GitHub has a newer version than this folder. Deploying now would put the older one online. Get the newer one first (git pull), then try again.', { reason: 'behind-github' });
    }
    throw new ProvisionError('Your latest saved version is not on GitHub yet (or you are not on the main branch). Commit and push first.');
  }
  return local;
}

/**
 * Run the app's own key scan. Throws if it finds a key (shows file:line only) or if it did
 * not really run: the scan must print a JSON report, silence is treated as a failure.
 */
export async function secretScan(run, appDir) {
  const script = path.join(appDir, 'scripts', 'secret-scan.mjs');
  if (!existsSync(script)) {
    throw new ProvisionError('This app has no scripts/secret-scan.mjs, so Shipyard can not check for leaked keys. Restore it from the template before deploying.');
  }
  const r = await run(process.execPath, [script, '--json'], { cwd: appDir });
  let report = null;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    // handled below
  }
  if (!report || typeof report.ok !== 'boolean') {
    throw new ProvisionError('The key check did not run properly (it printed no report), so nothing was deployed. Run "node scripts/secret-scan.mjs" inside the app folder to see why.', { reason: 'secret-scan' });
  }
  if (report.ok && r.code === 0) return;
  if (Array.isArray(report.findings) && report.findings.length > 0) {
    const lines = report.findings.slice(0, 10).map((f) => `  ${f.file}${f.line ? `:${f.line}` : ''}  ${f.pattern}`).join('\n');
    throw new ProvisionError(
      `A key or password was found in your files, so nothing was deployed. Remove it (and change the key, it may be exposed), then try again.\n${lines}`,
      { reason: 'secret-scan', findings: report.findings.map(({ file, line, pattern }) => ({ file, line, pattern })) },
    );
  }
  throw new ProvisionError(`The key check could not run, so nothing was deployed. ${report.error ?? ''}`.trim(), { reason: 'secret-scan' });
}

/**
 * Open the public address and look at what comes back.
 * -> { ok, status, reason?: 'protected' | 'status' | 'unreachable' }
 */
export async function checkSite(url, { fetch: doFetch = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 5, delayMs = 3000 } = {}) {
  let last = { ok: false, status: 0, reason: 'unreachable' };
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await doFetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'shipyard-deploy-check' } });
      const text = (await res.text()).slice(0, 200_000);
      if (res.status === 401 || res.status === 403 || LOGIN_PAGE.test(String(res.url ?? '')) || (res.status !== 200 && LOGIN_PAGE.test(text))) {
        return { ok: false, status: res.status, reason: 'protected' };
      }
      if (res.status === 200 && !LOGIN_PAGE.test(text.slice(0, 5000))) return { ok: true, status: 200 };
      last = res.status === 200 ? { ok: false, status: 200, reason: 'protected' } : { ok: false, status: res.status, reason: 'status' };
      if (last.reason === 'protected') return last;
    } catch {
      last = { ok: false, status: 0, reason: 'unreachable' };
    }
    if (attempt < tries) await sleep(delayMs);
  }
  return last;
}

/**
 * Make sure this folder publishes to the app's own Vercel project. `.vercel/` is not in git, so a fresh copy of the app
 * (second computer, cloud session) has no link, and Vercel would quietly make a new, empty project for it.
 * Returns the project's id.
 */
export async function ensureLinked({ appDir, config, project, vercel, scope, run }) {
  const target = { cwd: appDir, scope, run };
  const info = await vercel.projectInfo({ ...target, project: config.vercelProjectId || project });
  if (!info.ok) throw new ProvisionError(`Shipyard could not check the app's Vercel project "${project}", so nothing was deployed. ${info.error}`, { reason: 'vercel-project-unknown' });
  if (!info.exists) {
    throw new ProvisionError(`The Vercel project "${project}" was not found in the Vercel account you are logged in to, so nothing was deployed. Log in to the account that has it, or run provision-vercel.mjs if it was deleted.`, { reason: 'vercel-project-missing' });
  }
  const link = await readLink(appDir);
  if (link && link.id !== info.id) {
    throw new ProvisionError(`This folder is linked to another Vercel project${link.name ? ` ("${link.name}")` : ''}, not to this app's project "${info.name}". Nothing was deployed. Delete the folder .vercel inside the app folder and run deploy.mjs again.`, { reason: 'wrong-vercel-project' });
  }
  if (!link) {
    const linked = await linkFolder(vercel, { ...target, project: info.id });
    if (!linked.ok) throw new ProvisionError(`Vercel could not link this folder to the project "${info.name}", so nothing was deployed. ${linked.error}`);
  }
  if (config.vercelProjectId !== info.id) await updateAppConfig(appDir, { vercelProject: info.name, vercelProjectId: info.id });
  return info.id;
}

const MANUAL_PROTECTION = 'In the Vercel dashboard open the project > Settings > Deployment Protection, turn "Vercel Authentication" off and save. Then run deploy.mjs again.';

/**
 * opts: { appDir }
 * deps: { run, vercel, fetch, sleep, profile, setAuthUrls } (all optional, for tests)
 */
export async function deploy(opts, deps = {}) {
  const { appDir } = opts;
  const run = deps.run ?? realRun;
  const vercel = deps.vercel ?? realVercel;
  const profileApi = deps.profile ?? realProfile;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const setAuthUrls = deps.setAuthUrls ?? ((o) => setAuthUrlsForApp(o, deps.supabase ?? {}));
  const total = 5;

  const config = await readAppConfig(appDir);
  const slug = config.slug;
  const profile = await profileApi.loadProfile();
  const scope = profile.accounts?.vercel?.scope || undefined;
  const project = config.vercelProject || (profile.apps ?? []).find((a) => a.slug === slug)?.vercelProject;
  if (!project) {
    throw new ProvisionError('This app has no Vercel project yet. Run provision-vercel.mjs on the app folder first.');
  }

  log.step(1, total, 'Checking everything is saved to GitHub');
  const commit = await checkSavedAndPushed(run, appDir);
  log.ok('Your files match what is on GitHub.');

  log.step(2, total, 'Checking your files for leaked keys');
  await secretScan(run, appDir);
  log.ok('No keys found in your files.');

  const projectId = await ensureLinked({ appDir, config, project, vercel, scope, run });

  const publish = async () => {
    const d = await vercel.deployProd({ cwd: appDir, scope, run, commit });
    if (!d.ok) throw new ProvisionError(`Vercel could not deploy. ${d.error}`);
    return d;
  };

  log.step(3, total, 'Deploying to Vercel (this takes a minute or two)');
  let deployment = await publish();
  log.ok('Deployed.');

  // Which address do visitors use? Only addresses Vercel itself confirms for this project. <name>.vercel.app is never
  // guessed: when that name belongs to a stranger, their site opens fine, and password-reset links would go to them.
  const built = config.siteUrl ? originOf(config.siteUrl) : null; // the address the settings on Vercel hold now
  const pickCandidates = async (d) => {
    const listed = await vercel.projectDomains({ cwd: appDir, project: projectId, scope, run });
    const reported = d.aliasUrl ? originOf(d.aliasUrl) : null;
    const best = listed.ok ? pickSiteUrl({ config, hosts: listed.hosts, reported }) : null;
    const list = [];
    const add = (url, kind) => { if (url && !list.some((c) => c.url === url)) list.push({ url, kind }); };
    if (listed.ok) add(best, 'production');
    // Vercel did not list the addresses: keep the one the app has, if the site there says it is this app.
    else if (config.url) add(originOf(config.url), 'recorded');
    add(reported, 'production');
    add(originOf(d.url), 'deployment');
    return list;
  };

  log.step(4, total, 'Checking the public site opens');
  const tryOpen = async (d) => {
    const attempts = [];
    for (const candidate of await pickCandidates(d)) {
      const r = await checkSite(candidate.url, { fetch: deps.fetch, sleep, tries: deps.checkTries ?? 5, delayMs: deps.checkDelayMs ?? 3000 });
      if (r.ok) {
        const { who } = await identify(candidate.url, slug, { fetch: deps.fetch });
        if (who === 'other' || (candidate.kind === 'recorded' && who !== 'same')) Object.assign(r, { ok: false, reason: 'other-app' });
      }
      attempts.push({ ...candidate, ...r });
      if (r.ok) return { chosen: { ...candidate, ...r }, attempts };
    }
    return { chosen: null, attempts };
  };
  let { chosen, attempts } = await tryOpen(deployment);
  if (!chosen) {
    const protectedOnes = attempts.filter((a) => a.reason === 'protected');
    const lines = attempts.map((a) => `${a.url}: ${a.reason === 'protected' ? 'asks visitors to log in to Vercel' : a.reason === 'other-app' ? 'shows a different website, not this app' : a.status ? `answered ${a.status}` : 'did not answer'}`).join('\n  ');
    await updateAppConfig(appDir, { lastDeployUrl: deployment.url });
    throw new ProvisionError(
      protectedOnes.length > 0
        ? `The app is deployed, but visitors are asked to log in to Vercel.\n  ${lines}\n${MANUAL_PROTECTION}`
        : `The app is deployed, but the public address did not open correctly.\n  ${lines}\nWait a minute and run deploy.mjs again; if it keeps failing, open the Vercel dashboard > Deployments and read the build log.`,
      { deploymentUrl: deployment.url, attempts: attempts.map(({ url, status, reason }) => ({ url, status, reason })), reason: protectedOnes.length > 0 ? 'protected' : 'unreachable' },
    );
  }
  log.ok(`${chosen.url} opens (HTTP ${chosen.status}).`);

  // NEXT_PUBLIC_SITE_URL is baked into the build. If it is missing or not the real address, fix it and build once more.
  const warnings = [];
  if (chosen.kind === 'production' && chosen.url !== built) {
    log.info(`The app's address is ${chosen.url}${built ? `, not ${built}` : ''}. Saving it in the settings and deploying once more...`);
    const set = await vercel.envAdd({ cwd: appDir, name: SITE_URL_NAME, value: chosen.url, target: ['production'], scope, run });
    if (!set.ok) {
      warnings.push(`Could not update ${SITE_URL_NAME} on Vercel (${set.error}). Links inside the app may point to ${built ?? 'the wrong place'}.`);
      log.warn(warnings.at(-1));
    } else {
      deployment = await publish();
      const again = await tryOpen(deployment);
      if (again.chosen) chosen = again.chosen;
      else {
        warnings.push('The second deploy did not open yet. Check the site in a minute.');
        log.warn(warnings.at(-1));
      }
    }
  } else if (chosen.kind === 'deployment') {
    warnings.push('Vercel did not tell us the short address, so the long deployment address is saved. Links inside the app may use a different address until you run deploy.mjs again.');
    log.warn(warnings.at(-1));
  }

  const finalUrl = chosen.url;
  await updateAppConfig(appDir, { url: finalUrl, ...(chosen.kind === 'deployment' ? {} : { siteUrl: finalUrl }), lastDeployUrl: deployment.url });
  await profileApi.upsertApp({ slug, url: finalUrl, status: 'live', step: 'deployed' });

  log.step(5, total, 'Telling Supabase the real address (so sign-in works)');
  let authUrls;
  try {
    const r = await setAuthUrls({ appDir, url: finalUrl });
    authUrls = { ok: true, changed: r.changed };
    log.ok(r.changed ? 'Sign-in addresses updated.' : 'Sign-in addresses were already up to date.');
  } catch (err) {
    authUrls = { ok: false, error: err.message };
    log.fail(`The site is live, but sign-in will not work until the address is added in Supabase. ${err.message}`);
    log.info(`Fix it, then run: node provision-supabase.mjs <app-folder> --url ${finalUrl}`);
  }

  return {
    ok: authUrls.ok,
    url: finalUrl,
    deploymentUrl: deployment.url,
    status: chosen.status,
    authUrls,
    warnings,
    ...(authUrls.ok ? {} : { error: `The site is live at ${finalUrl}, but the sign-in addresses in Supabase were not updated: ${authUrls.error}` }),
  };
}
