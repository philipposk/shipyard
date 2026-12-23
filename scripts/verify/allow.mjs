// The app's own list of deliberate exceptions, in `.shipyard-verify.json` next to package.json. It is committed with
// the app, so an exception belongs to one app, has a written reason, and survives a plugin update.
//
//   {
//     "serverKeyFiles": { "src/lib/digest/store.ts": "the nightly digest reads every user's settings" },
//     "publicApi":      { "/api/public-stats": "shows the number of open places, nothing personal" },
//     "sharedLogin":    "one sign-in for every app on example.com"
//   }
//
// Every exception that is used is shown as a warning in the report, so it can never hide.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const ALLOW_FILE = '.shipyard-verify.json';

const entries = (value, label, problems) => {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    problems.push(`${ALLOW_FILE}: "${label}" must be a list of { "name": "reason" }`);
    return new Map();
  }
  const out = new Map();
  for (const [key, reason] of Object.entries(value)) {
    if (typeof reason !== 'string' || reason.trim().length < 10) problems.push(`${ALLOW_FILE}: "${key}" needs a reason in plain words, so it counts as not allowed`);
    else out.set(key.replace(/^\.\//, ''), reason.trim());
  }
  return out;
};

/** { serverKeyFiles: Map, publicApi: Map, sharedLogin: string|null, problems: [] }. A missing file means no exceptions. */
export async function readAllow(appDir) {
  const problems = [];
  let raw = null;
  try {
    raw = await readFile(path.join(appDir, ALLOW_FILE), 'utf8');
  } catch {
    return { serverKeyFiles: new Map(), publicApi: new Map(), sharedLogin: null, problems };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { serverKeyFiles: new Map(), publicApi: new Map(), sharedLogin: null, problems: [`${ALLOW_FILE} is not valid JSON, so none of its exceptions count`] };
  }
  return {
    serverKeyFiles: entries(data.serverKeyFiles, 'serverKeyFiles', problems),
    publicApi: entries(data.publicApi, 'publicApi', problems),
    sharedLogin: typeof data.sharedLogin === 'string' && data.sharedLogin.trim() ? data.sharedLogin.trim() : null,
    problems,
  };
}
