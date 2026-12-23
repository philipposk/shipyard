// Check: the version that is online is the version in this folder. Some checks read the folder and others the website;
// without this, a failed deploy goes unnoticed because the old version keeps answering.
import { run as realRun } from '../lib/run.mjs';
import { identify } from '../lib/app-identity.mjs';
import { pass, failed, skip } from './util.mjs';

const LOCAL = /^(?:localhost|127\.|\[::1\]|0\.0\.0\.0|10\.|192\.168\.)/;

export async function check(ctx) {
  const name = 'version';
  if (!ctx.url) return skip(name, 'no web address given (pass --url, or deploy first)');
  const run = ctx.run ?? realRun;
  const git = async (...args) => {
    const r = await run('git', args, { cwd: ctx.appDir });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const head = await git('rev-parse', 'HEAD');
  if (!head) return skip(name, 'this folder has no saved version yet (no git commit), so it can not be compared with the site');

  const live = await identify(ctx.url, ctx.app?.slug ?? null, { fetch: ctx.fetch });
  if (live.who === 'other' && ctx.app?.slug) return failed(name, 'this address shows another app', [`${ctx.url} belongs to "${live.app}", not to this app. Check the saved address`]);
  if (!live.commit) {
    if (LOCAL.test(new URL(ctx.url).host)) return skip(name, 'this is an app running on your own computer');
    return skip(name, 'the site does not say which version it runs (deploy once more with Shipyard, then it does)');
  }
  const same = head.startsWith(live.commit) || live.commit.startsWith(head);
  if (!same) {
    return failed(name, 'the site runs a different version than this folder', [`online: ${live.commit.slice(0, 7)}, here: ${head.slice(0, 7)}. The last deploy failed or has not run. Deploy again, then run verify again`]);
  }
  const dirty = (await git('status', '--porcelain', '--untracked-files=normal')) ?? '';
  const changed = dirty.split('\n').filter(Boolean);
  if (changed.length > 0) {
    return failed(name, 'this folder has changes that are not online', [`${changed.length} changed file${changed.length === 1 ? '' : 's'} not saved to git (${changed.slice(0, 3).map((l) => l.slice(3)).join(', ')}${changed.length > 3 ? ', ...' : ''}). Commit and deploy, then run verify again`]);
  }
  return pass(name, 'the site runs exactly this version', [`version ${head.slice(0, 7)}`]);
}
