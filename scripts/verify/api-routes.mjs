// Which API routes the app has, and which of them may answer someone who is not signed in.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './util.mjs';

const MODULES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'modules');
/** Public in every Shipyard app: the uptime probe and the sign-up and password routes. */
const TEMPLATE_PUBLIC = ['/api/health', '/api/auth'];

export const covers = (prefix, pathname) => pathname === prefix || pathname.startsWith(`${prefix.replace(/\/$/, '')}/`);

/** API paths that are public on purpose: the template's own plus what each module declares in module.json. */
export async function knownPublicApi() {
  const out = [...TEMPLATE_PUBLIC];
  for (const name of await readdir(MODULES).catch(() => [])) {
    try {
      const mod = JSON.parse(await readFile(path.join(MODULES, name, 'module.json'), 'utf8'));
      out.push(...(mod.proxyPublic ?? []).filter((p) => p.startsWith('/api/')));
    } catch {
      // not a module folder
    }
  }
  return out;
}

/** The folder that holds the API routes, or null. */
async function apiFolder(appDir) {
  for (const rel of ['src/app/api', 'app/api']) {
    const dir = path.join(appDir, rel);
    if (await readdir(dir).then(() => true, () => false)) return dir;
  }
  return null;
}

/** Every API route: [{ path: '/api/notes/[id]', probe: '/api/notes/<made-up id>', file, methods: ['GET'] }]. */
export async function listApiRoutes(appDir) {
  const root = await apiFolder(appDir);
  if (!root) return [];
  const out = [];
  const walk = async (dir, shown, probe) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('_')) continue; // private folder: not a route in Next
        const hidden = /^\(.*\)$/.test(e.name) || e.name.startsWith('@');
        const dynamic = /^\[.*\]$/.test(e.name);
        await walk(full, hidden ? shown : `${shown}/${e.name}`, hidden ? probe : `${probe}/${dynamic ? '00000000-0000-4000-8000-000000000000' : e.name}`);
      } else if (/^route\.(?:ts|tsx|js|jsx|mjs)$/.test(e.name)) {
        const code = stripComments(await readFile(full, 'utf8'));
        const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) =>
          new RegExp(`export\\s+(?:async\\s+)?(?:function\\s+|const\\s+|let\\s+)${m}\\b|export\\s*\\{[^}]*\\b${m}\\b[^}]*\\}`).test(code));
        out.push({ path: shown, probe, file: path.relative(appDir, full).split(path.sep).join('/'), methods });
      }
    }
  };
  await walk(root, '/api', '/api');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
