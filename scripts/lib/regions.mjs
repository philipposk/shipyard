// Where a new database lives, and which Vercel region sits next to it.
// Supabase: https://supabase.com/docs/guides/platform/regions , Vercel: https://vercel.com/docs/regions (both AWS regions).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCountry } from '../launch/countries.mjs';
import { atomicWrite } from '../provision/common.mjs';

export const DEFAULT_REGION = 'eu-central-1';

/** Supabase region -> the Vercel region in the same place (or the nearest one). */
const VERCEL_REGION = {
  'us-east-1': 'iad1', 'us-east-2': 'cle1', 'us-west-1': 'sfo1', 'us-west-2': 'pdx1', 'ca-central-1': 'yul1', 'sa-east-1': 'gru1',
  'eu-west-1': 'dub1', 'eu-west-2': 'lhr1', 'eu-west-3': 'cdg1', 'eu-central-1': 'fra1', 'eu-central-2': 'fra1', 'eu-north-1': 'arn1',
  'ap-south-1': 'bom1', 'ap-southeast-1': 'sin1', 'ap-southeast-2': 'syd1', 'ap-northeast-1': 'hnd1', 'ap-northeast-2': 'icn1',
};

/** Countries far from Frankfurt. Everyone else, all of Europe included, gets the default. */
const NEAR = {
  'us-east-1': 'US MX GT HN SV NI CR PA CU DO HT JM PR BS BB TT CO VE EC',
  'ca-central-1': 'CA',
  'sa-east-1': 'BR AR CL UY PY BO PE',
  'ap-south-1': 'IN LK BD NP BT PK MV',
  'ap-southeast-1': 'SG MY ID TH VN PH KH LA MM BN HK MO TW',
  'ap-southeast-2': 'AU NZ PG FJ',
  'ap-northeast-1': 'JP',
  'ap-northeast-2': 'KR',
};

/** "Brazil" or "br" -> "sa-east-1". Unknown or empty country -> the default. */
export function regionForCountry(country) {
  const code = parseCountry(country)?.code;
  return (code && Object.keys(NEAR).find((r) => NEAR[r].split(' ').includes(code))) || DEFAULT_REGION;
}

export const vercelRegionFor = (supabaseRegion) => VERCEL_REGION[supabaseRegion] ?? null;

/**
 * Point the app's vercel.json at the region next to its database. Only a value Shipyard could have written is changed
 * (missing, or one single region); several regions or a file that is not plain JSON stay as they are.
 * Returns the region written, or null when nothing changed.
 */
export async function setAppRegion(appDir, supabaseRegion) {
  const region = vercelRegionFor(supabaseRegion);
  if (!region) return null;
  const file = path.join(appDir, 'vercel.json');
  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  const now = config?.regions;
  if (!config || typeof config !== 'object' || (now !== undefined && !(Array.isArray(now) && now.length <= 1)) || now?.[0] === region) return null;
  config.regions = [region];
  await atomicWrite(file, `${JSON.stringify(config, null, 2)}\n`);
  return region;
}
