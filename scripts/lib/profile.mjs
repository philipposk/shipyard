// The student's non-secret settings: ~/.shipyard/profile.json.
// Keys we don't know about are kept when saving (newer plugin versions may add some).
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { replaceFile } from './replace-file.mjs';
import { withLock } from './lock.mjs';
import { PROFILE_PATH, ensureHomeDir } from './paths.mjs';

/** Setup steps, in the order the setup skill walks through them. */
export const STEP_IDS = ['tools', 'github', 'vercel', 'supabase', 'ai-keys', 'email', 'stripe', 'domain', 'profile', 'habits'];

export function defaultProfile() {
  return {
    version: 1,
    owner: { name: '', email: '', country: '', languages: ['en'] },
    accounts: {
      github: { user: '', ok: false },
      vercel: { user: '', scope: '', ok: false },
      supabase: { orgId: '', orgName: '', ok: false },
      openrouter: { ok: false },
      openai: { ok: false },
      resend: { ok: false, domain: '' },
      stripe: { ok: false, mode: 'test' },
    },
    defaults: { design: '', layout: 'bottom-nav', pwa: true, phoneApps: false, budgetMode: true },
    company: { legalName: '', address: '', contactEmail: '', phone: '', vatId: '', registrationNumber: '' },
    domain: { choice: 'none', name: '' },
    setup: { step: STEP_IDS[0], done: [], updatedAt: '' },
    apps: [],
  };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Defaults fill gaps; values from the file win; arrays are replaced, not merged. */
function merge(base, extra) {
  if (!isPlainObject(base) || !isPlainObject(extra)) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = k in base && isPlainObject(base[k]) && isPlainObject(v) ? merge(base[k], v) : v;
  }
  return out;
}

function parseProfile(text) {
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

let warned = false;

/** Read the profile. Missing file = defaults. A damaged file is left where it is, and the person is told. */
export async function loadProfile() {
  let text;
  try {
    text = await readFile(PROFILE_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return defaultProfile();
    throw err;
  }
  const parsed = parseProfile(text);
  if (!parsed) {
    if (!warned) process.stderr.write(`! Your settings file ${PROFILE_PATH} is damaged, so the settings shown are the defaults, not yours. It has not been changed. The next save keeps a copy of it next to it.\n`);
    warned = true;
    return defaultProfile();
  }
  return merge(defaultProfile(), parsed);
}

/** Write the whole profile atomically (temp file in the same folder, then rename). */
export async function saveProfile(profile) {
  await ensureHomeDir();
  const old = await readFile(PROFILE_PATH, 'utf8').catch(() => null);
  if (old !== null && !parseProfile(old)) {
    const copy = `${PROFILE_PATH}.broken-${Date.now()}`;
    await rename(PROFILE_PATH, copy).then(() => process.stderr.write(`! The damaged settings file is kept as ${copy}.\n`), () => {});
  }
  const tmp = `${PROFILE_PATH}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
    await replaceFile(tmp, PROFILE_PATH);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return profile;
}

/** Read, change and save in one go, so two scripts at the same time cannot undo each other. fn changes the profile it gets. */
export async function updateProfile(fn) {
  return withLock(PROFILE_PATH, async () => {
    const profile = await loadProfile();
    await fn(profile);
    return saveProfile(profile);
  });
}

/** updateProfile through an injected profile module (tests give one with only load and save). */
export async function changeProfile(api, fn) {
  if (api.updateProfile) return api.updateProfile(fn);
  const profile = await api.loadProfile();
  await fn(profile);
  return api.saveProfile(profile);
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const splitPath = (dotted) => {
  const parts = String(dotted).split('.').filter((s) => s !== '');
  if (parts.length === 0) throw new Error('Give a path like "defaults.layout".');
  if (parts.some((p) => FORBIDDEN_KEYS.has(p))) throw new Error(`"${dotted}" is not a valid path.`);
  return parts;
};

/** profile value at "a.b.c", or undefined. Array indexes work too ("apps.0.slug"). */
export function getPath(profile, dotted) {
  let cur = profile;
  for (const key of splitPath(dotted)) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * Command-line values arrive as strings. Turn "true"/"false"/"null", plain numbers
 * and JSON arrays/objects into real values. A JSON string ("\"007\"") forces a string.
 * Numbers with leading zeros (like VAT ids) stay strings.
 */
export function parseValue(value) {
  if (typeof value !== 'string') return value;
  const v = value.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null') return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) && Number.isSafeInteger(Math.trunc(Number(v)))) return Number(v);
  if (/^[[{"]/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return value;
    }
  }
  return value;
}

/** Settings that are not in the defaults because most people never have them. */
const EXTRA_PATHS = new Set(['accounts.vercel.plan', 'accounts.supabase.region', 'defaults.region']);

/** Can this path be set by hand? True for every known setting, and for anything already saved in this profile. */
export function isKnownPath(profile, dotted) {
  return EXTRA_PATHS.has(splitPath(dotted).join('.')) || getPath(defaultProfile(), dotted) !== undefined || getPath(profile, dotted) !== undefined;
}

/** Set a value at "a.b.c" (creates missing objects). Changes and returns `profile`. */
export function setPath(profile, dotted, value) {
  const keys = splitPath(dotted);
  let cur = profile;
  for (const key of keys.slice(0, -1)) {
    if (cur[key] === undefined || cur[key] === null) cur[key] = {};
    else if (typeof cur[key] !== 'object') throw new Error(`Can't set "${dotted}": "${key}" holds a plain value.`);
    cur = cur[key];
  }
  const last = keys[keys.length - 1];
  // A field that holds text keeps text: a VAT number or a phone number is not a number to count with.
  const isText = typeof value === 'string' && typeof getPath(defaultProfile(), dotted) === 'string';
  const parsed = parseValue(value);
  // A list written as words: "en,el" or "en el" is ['en', 'el'].
  if (Array.isArray(getPath(defaultProfile(), dotted)) && typeof parsed === 'string') {
    cur[last] = parsed.split(/[\s,]+/).filter(Boolean);
    return profile;
  }
  cur[last] = isText && (typeof parsed === 'number' || typeof parsed === 'boolean') ? value.trim() : parsed;
  return profile;
}

/** Mark a setup step done and point `setup.step` at the first step still open. */
export async function markStep(stepId) {
  if (!STEP_IDS.includes(stepId)) {
    throw new Error(`Unknown setup step "${stepId}". Steps: ${STEP_IDS.join(', ')}.`);
  }
  return updateProfile((profile) => {
    const done = Array.isArray(profile.setup.done) ? profile.setup.done : [];
    if (!done.includes(stepId)) done.push(stepId);
    profile.setup.done = done;
    profile.setup.step = STEP_IDS.find((id) => !done.includes(id)) ?? 'done';
    profile.setup.updatedAt = new Date().toISOString();
  });
}

const APP_DEFAULTS = {
  slug: '', name: '', dir: '', url: '', repo: '', supabaseRef: '', vercelProject: '',
  layout: '', modules: [], status: 'scaffolded', step: '', createdAt: '', lastVerify: null,
};

/** Add or update an app (matched by slug). New fields win; other fields are kept. */
export async function upsertApp(app) {
  if (!app || typeof app.slug !== 'string' || !app.slug) throw new Error('An app needs a slug.');
  let saved;
  await updateProfile((profile) => {
    const apps = Array.isArray(profile.apps) ? profile.apps : [];
    const i = apps.findIndex((a) => a.slug === app.slug);
    if (i === -1) {
      saved = { ...APP_DEFAULTS, createdAt: new Date().toISOString(), ...app };
      apps.push(saved);
    } else {
      saved = { ...apps[i], ...app };
      apps[i] = saved;
    }
    profile.apps = apps;
  });
  return saved;
}

/** One app by slug, or null. */
export async function getApp(slug) {
  const profile = await loadProfile();
  return (profile.apps ?? []).find((a) => a.slug === slug) ?? null;
}
