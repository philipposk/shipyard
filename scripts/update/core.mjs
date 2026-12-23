// Bringing an existing app up to this Shipyard. Everything happens in a copy first, so a dry run shows exactly what a
// real run does. For each file there are three texts: what Shipyard put there (the closest one in the history), what the
// app has now, and what Shipyard would put there today. The owner's changes and ours are combined with git; where both
// changed the same lines the app's file is left alone and the combination is written next to the app for a person to finish.
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { run as realRun } from '../lib/run.mjs';
import { ProvisionError, atomicWrite, readAppConfig, writeAppConfig } from '../provision/common.mjs';
import { mergeEnv, readEnvText } from '../provision/envfile.mjs';
import { MODULES_DIR, appValues, formatIsolation, listModules, loadModule, planAddModule, renderFile } from '../modules/core.mjs';
import { DESIGN_MD_END, DESIGN_MD_START } from '../design/design-md.mjs';
import { currentFiles, loadHistory, versionsOf } from './history.mjs';

export const CONFLICT_DIR = '.shipyard/update';
/** Written by other scripts from the owner's answers: never merged, made again instead. */
const GENERATED = new Set(['src/lib/legal-content.ts']);
const PACKAGE_PARTS = ['scripts', 'dependencies', 'devDependencies', 'overrides', 'engines'];
/** Below this share of common lines the file is the owner's own work, not a changed copy of ours. */
const OWN_FILE = 0.35;

const full = (dir, rel) => path.join(dir, ...rel.split('/'));
const readText = async (file) => {
  try {
    return (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};
const put = async (dir, rel, text) => {
  await mkdir(path.dirname(full(dir, rel)), { recursive: true });
  await writeFile(full(dir, rel), text);
};

/** How much two texts have in common, from 0 to 1, by whole lines. */
export function similarity(a, b) {
  const lines = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const [x, y] = [lines(a), lines(b)];
  if (x.length + y.length === 0) return 1;
  const count = new Map();
  for (const l of x) count.set(l, (count.get(l) ?? 0) + 1);
  let common = 0;
  for (const l of y) {
    const n = count.get(l) ?? 0;
    if (n > 0) {
      common += 1;
      count.set(l, n - 1);
    }
  }
  return (2 * common) / (x.length + y.length);
}

/** The earlier Shipyard text that is closest to the app's file: { version, text, score } or null. */
export function closest(current, candidates) {
  let best = null;
  for (const c of candidates) {
    const score = c.text === current ? 2 : similarity(current, c.text);
    if (!best || score > best.score) best = { ...c, score };
  }
  return best;
}

const inOrder = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** The newest version in the history that is not newer than `version`. */
export function versionAtOrBefore(history, version) {
  return Object.keys(history.versions).filter((v) => inOrder(v, version) <= 0).sort(inOrder).at(-1) ?? null;
}

/** Values by name (packages, scripts): ours change where the owner kept the old value, and only there. */
export function mergeValues(base = {}, current = {}, wanted = {}) {
  const out = { ...current };
  const changed = [];
  for (const [name, value] of Object.entries(wanted)) {
    if (current[name] === value) continue;
    if (name in current ? current[name] === base[name] : !(name in base)) {
      out[name] = value;
      changed.push(name);
    }
  }
  for (const name of Object.keys(base)) {
    if (!(name in wanted) && current[name] === base[name] && name in current) {
      delete out[name];
      changed.push(name);
    }
  }
  return { value: out, changed };
}

/**
 * DESIGN.md of an app: the part the design step wrote describes the app's own look, so it is never compared with ours.
 * A file from before there was an end marker gets one after its "Source" part, plus the place for the owner's own rules.
 * Returns the finished text, or null when the file is not one the design step wrote.
 */
export function markDesignPart(text) {
  const s = String(text).replace(/\r\n/g, '\n');
  if (!s.includes(DESIGN_MD_START)) return null;
  if (s.includes(DESIGN_MD_END)) return s;
  const source = s.indexOf('\n## Source\n');
  if (source === -1) return null;
  const next = s.indexOf('\n## ', source + 5);
  const own = next === -1 ? '' : s.slice(next + 1).trimEnd();
  const notes = own.includes('## Notes for this app') ? own : ['## Notes for this app\n\nWrite this app\'s own design rules here. A new look replaces only the part above this heading.', own].filter(Boolean).join('\n\n');
  return `${(next === -1 ? s : s.slice(0, next)).trimEnd()}\n${DESIGN_MD_END}\n\n${notes}\n`;
}

const POLICY_FILES = ['0001_profiles.sql', '0002_items.sql'];
const POLICY = /^drop policy if exists "[^"]+" on public\.\w+;\ncreate policy "([^"]+)" on public\.\w+[^;]*;/gm;
const policiesIn = (sql) => new Map([...sql.replace(/\r\n/g, '\n').matchAll(POLICY)].map((m) => [m[1], m[0]]));
const perRow = (sql) => /(?<!select )\bauth\.uid\(\)/i.test(sql);

/**
 * Apps made before 0.12 ask who is signed in once per row. The files that did that have run, so the better rules come
 * as a new file. `migrations`: the text of the app's database files in order. Null when there is nothing to do: a rule
 * the owner changed is left to them.
 */
export function fasterPolicies(migrations, wanted, past) {
  const latest = new Map();
  for (const sql of migrations) for (const [name, text] of policiesIn(sql)) latest.set(name, text);
  const known = new Set(past.flatMap((sql) => [...policiesIn(sql).values()]));
  const better = [];
  for (const [name, text] of policiesIn(wanted.join('\n'))) {
    const now = latest.get(name);
    if (now && perRow(now) && known.has(now)) better.push(text);
  }
  if (better.length === 0) return null;
  return `-- The same privacy rules as before, checked once per query instead of once per row. Safe to run more than once.\n\n${better.join('\n\n')}\n`;
}

/**
 * opts: { appDir, dryRun, templateOnly }
 * deps: { run, history, current (Map of files), version, modulesDir }
 */
export async function updateApp(opts, deps = {}) {
  const run = deps.run ?? realRun;
  const { appDir } = opts;
  const modulesDir = deps.modulesDir ?? MODULES_DIR;
  const config = await readAppConfig(appDir);
  const history = deps.history ?? (await loadHistory());
  const wantedFiles = deps.current ?? (await currentFiles());
  const version = deps.version ?? JSON.parse(await readFile(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const values = appValues(config);
  const from = config.templateVersion ?? config.pluginVersion ?? '0.0.0';
  const had = history.versions[versionAtOrBefore(history, from)] ?? {};

  const git = (...args) => run('git', args, { cwd: appDir });
  const status = await git('status', '--porcelain', '--untracked-files=normal');
  if (status.code !== 0) throw new ProvisionError('This app folder is not a git repository, so an update could not be undone. Run "git init" and commit the app first.', { reason: 'no-git' });
  if (status.stdout.trim() && !opts.dryRun) throw new ProvisionError('The app has changes that are not committed. Commit them first, so the update can be looked at (and undone) on its own.', { reason: 'not-clean' });

  if (await stat(full(appDir, CONFLICT_DIR)).catch(() => null)) {
    throw new ProvisionError(`An earlier update still has files to finish in ${CONFLICT_DIR}/. Put the finished text in the app's own files, delete that folder, and run this again.`, { reason: 'unfinished' });
  }

  const report = {
    ok: true, dryRun: Boolean(opts.dryRun), from, to: version,
    created: [], updated: [], combined: [], removed: [], migrations: [], packages: [],
    conflicts: [], own: [], left: [], unused: [], manual: [], next: [], conflictDir: null,
  };

  const work = await mkdtemp(path.join(os.tmpdir(), 'shipyard-update-'));
  const copy = path.join(work, 'app');
  const scratch = path.join(work, 'merge');
  await mkdir(scratch, { recursive: true });
  try {
    const listed = (await git('ls-files', '-z', '--cached', '--others', '--exclude-standard')).stdout.split('\0').filter(Boolean);
    const before = new Map();
    for (const rel of listed) {
      const info = await stat(full(appDir, rel)).catch(() => null);
      if (!info?.isFile()) continue;
      await mkdir(path.dirname(full(copy, rel)), { recursive: true });
      await copyFile(full(appDir, rel), full(copy, rel));
      before.set(rel, await readFile(full(copy, rel)));
    }

    const render = (text, rel) => renderFile(Buffer.from(text), rel, values).toString('utf8');
    const pastOf = (source, rel) => versionsOf(history, source).map((v) => ({ ...v, text: render(v.text, rel) }));
    // After an update, everything in the app is at least that new, also what a person finished by hand.
    const basesOf = (source, rel) => {
      const now = wantedFiles.get(source);
      const all = config.templateVersion ? pastOf(source, rel).filter((v) => inOrder(v.version, config.templateVersion) >= 0) : pastOf(source, rel);
      return now === undefined ? all : [{ version, text: render(now, rel) }, ...all.filter((v) => !config.templateVersion || v.version !== version)];
    };
    const conflicts = new Map();

    const combine = async (rel, base, current, wanted) => {
      const names = ['app', 'base', 'shipyard'].map((n) => path.join(scratch, n));
      await Promise.all([current, base, wanted].map((t, i) => writeFile(names[i], t)));
      const r = await run('git', ['merge-file', '-p', '-L', 'your app', '-L', 'before', '-L', `Shipyard ${version}`, ...names], { cwd: scratch });
      if (r.code < 0 || r.code > 127) throw new ProvisionError(`git could not combine ${rel}: ${r.stderr.trim()}`);
      return { clean: r.code === 0, text: r.stdout };
    };

    /** One file of ours. sources: where its earlier versions are in the history, the current one first. */
    const bring = async (rel, wantedText, sources, wasInApp) => {
      const wanted = render(wantedText, rel);
      const current = await readText(full(copy, rel));
      if (current === null) {
        if (wasInApp) report.left.push(rel);
        else {
          await put(copy, rel, wanted);
          report.created.push(rel);
        }
        return;
      }
      if (current === wanted) return;
      if (GENERATED.has(rel)) return;
      const base = closest(current, sources.flatMap((s) => basesOf(s, rel)));
      if (!base || base.score < OWN_FILE) {
        report.own.push(rel);
        return;
      }
      if (base.text === wanted) return; // the owner changed it, we did not
      if (base.text === current) {
        await put(copy, rel, wanted);
        report.updated.push(rel);
        return;
      }
      const merged = await combine(rel, base.text, current, wanted);
      if (merged.clean) {
        if (merged.text === current) return;
        await put(copy, rel, merged.text);
        report.combined.push(rel);
      } else {
        report.conflicts.push(rel);
        conflicts.set(rel, merged.text);
      }
    };

    const installed = [];
    const known = await listModules(modulesDir);
    for (const name of config.modules ?? []) {
      if (known.includes(name)) installed.push(await loadModule(name, modulesDir));
      else report.manual.push(`The add-on "${name}" is not part of Shipyard, so it was not updated.`);
    }
    const moduleFiles = new Set(installed.flatMap((m) => m.manifest.files));

    // 1. Database files. One that is in the app may have run already, so it is never changed; new ones get the next number.
    const migrationNames = async () => (await readdir(full(copy, 'supabase/migrations')).catch(() => [])).filter((n) => /^\d{4}_.+\.sql$/.test(n)).sort();
    for (const rel of [...wantedFiles.keys()].filter((f) => f.startsWith('template/supabase/migrations/')).sort()) {
      const base = path.posix.basename(rel).replace(/^\d{4}_/, '');
      const present = await migrationNames();
      if (present.some((n) => n.slice(5) === base)) continue;
      const number = Math.max(0, ...present.map((n) => Number(n.slice(0, 4)))) + 1;
      const target = `supabase/migrations/${String(number).padStart(4, '0')}_${base}`;
      await put(copy, target, render(wantedFiles.get(rel), target));
      report.migrations.push(target);
    }

    const texts = [];
    for (const name of await migrationNames()) texts.push(await readText(full(copy, `supabase/migrations/${name}`)));
    const policySources = POLICY_FILES.map((f) => `template/supabase/migrations/${f}`);
    const faster = fasterPolicies(texts, policySources.map((f) => wantedFiles.get(f) ?? ''), policySources.flatMap((f) => pastOf(f, f).map((v) => v.text)));
    if (faster) {
      const number = Math.max(0, ...(await migrationNames()).map((n) => Number(n.slice(0, 4)))) + 1;
      const target = `supabase/migrations/${String(number).padStart(4, '0')}_faster_policies.sql`;
      await put(copy, target, faster);
      report.migrations.push(target);
    }

    // 2. The template.
    const design = await readText(full(copy, 'DESIGN.md'));
    const marked = design === null ? null : markDesignPart(design);
    if (marked !== null && marked !== design) await put(copy, 'DESIGN.md', marked);
    const special = new Set([...(marked === null ? [] : ['DESIGN.md']), 'package.json', 'package-lock.json', 'supabase/isolation.json']);
    for (const [source, text] of wantedFiles) {
      if (!source.startsWith('template/')) continue;
      const rel = source.slice('template/'.length);
      if (moduleFiles.has(rel) || special.has(rel) || rel.startsWith('supabase/migrations/')) continue;
      await bring(rel, text, [source], source in had);
    }
    await mergePackage();
    await mergeIsolation();

    // 3. Files an earlier version had and this one does not.
    const gone = new Set(Object.values(history.versions).flatMap((files) => Object.keys(files)).filter((f) => !wantedFiles.has(f)));
    for (const source of gone) {
      const mod = /^modules\/([^/]+)\/files\/(.+)$/.exec(source);
      if (mod && !installed.some((m) => m.name === mod[1])) continue;
      const rel = mod ? mod[2] : source.startsWith('template/') ? source.slice('template/'.length) : null;
      if (!rel || rel.startsWith('supabase/migrations/') || moduleFiles.has(rel) || wantedFiles.has(`template/${rel}`)) continue;
      const current = await readText(full(copy, rel));
      if (current === null) continue;
      if (pastOf(source, rel).some((v) => v.text === current)) {
        await rm(full(copy, rel));
        report.removed.push(rel);
      } else report.unused.push(rel);
    }

    // 4. The add-ons: their files, then what is new around them.
    const newEnv = {};
    for (const mod of installed) {
      for (const rel of mod.manifest.files) {
        const source = `modules/${mod.name}/files/${rel}`;
        const text = wantedFiles.get(source);
        if (text !== undefined) await bring(rel, text, [source, `template/${rel}`], source in had);
      }
      const plan = await planAddModule({ appDir: copy, name: mod.name, update: true, envDir: appDir }, { modulesDir });
      for (const [rel, content] of plan._writes) await put(copy, rel, content);
      report.migrations.push(...plan.migrations.filter((m) => m.status === 'create').map((m) => m.to));
      report.packages.push(...plan.packages.added);
      report.manual.push(...plan.blockers, ...plan.manual);
      Object.assign(newEnv, plan._env);
      if (plan._config) await writeAppConfig(copy, plan._config);
    }
    await writeAppConfig(copy, { ...(await readAppConfig(copy)), templateVersion: version });

    // 5. What really changed, compared with the app.
    const after = new Set();
    const writes = [];
    const walk = async (dir, prefix = '') => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const rel = `${prefix}${e.name}`;
        if (e.isDirectory()) await walk(path.join(dir, e.name), `${rel}/`);
        else {
          after.add(rel);
          const content = await readFile(path.join(dir, e.name));
          if (!before.get(rel)?.equals(content)) writes.push([rel, content]);
        }
      }
    };
    await walk(copy);
    const listedChange = new Set([...report.created, ...report.updated, ...report.combined, ...report.migrations]);
    for (const [rel] of writes) if (!listedChange.has(rel) && rel !== '.shipyard-app.json') (before.has(rel) ? report.combined : report.created).push(rel);
    for (const list of ['created', 'updated', 'combined', 'removed', 'conflicts', 'own', 'left', 'unused']) report[list] = [...new Set(report[list])].sort();
    // A new file and an edit made by an add-on afterwards is still one new file.
    report.combined = report.combined.filter((f) => !report.created.includes(f) && !report.updated.includes(f));

    if (report.packages.length || writes.some(([rel]) => rel === 'package.json')) report.next.push('Run npm install in the app folder.');
    if (conflicts.size > 0) report.next.push(`Finish the files under "both changed": the combination, with both versions marked, is in ${CONFLICT_DIR}/. Put the finished text in the app's own file, then delete that folder.`);
    if (GENERATED.size && installed.length) report.next.push('Run legal-generate.mjs again: the privacy page and terms may have new parts.');
    if (report.migrations.length) report.next.push('Run provision-supabase.mjs: there are new database files.');
    if (Object.keys(newEnv).length) report.next.push('Run provision-vercel.mjs: there are new settings.');
    report.next.push('Run the app\'s tests, type check and build, look at the change with git diff, and publish it the usual way.');

    if (!opts.dryRun) {
      for (const [rel, content] of writes) await put(appDir, rel, content);
      for (const rel of report.created) {
        const mode = (await stat(full(PLUGIN_ROOT, `template/${rel}`)).catch(() => null))?.mode;
        if (mode && mode & 0o111 && process.platform !== 'win32') await chmod(full(appDir, rel), mode & 0o777);
      }
      for (const rel of report.removed) await rm(full(appDir, rel), { force: true });
      if (Object.keys(newEnv).length) {
        const file = path.join(appDir, '.env.local');
        await atomicWrite(file, mergeEnv(await readEnvText(file), newEnv), 0o600);
      }
      for (const [rel, text] of conflicts) await put(appDir, `${CONFLICT_DIR}/${rel}`, text);
      if (conflicts.size) report.conflictDir = CONFLICT_DIR;
    }
    return report;

    async function mergePackage() {
      const current = JSON.parse(await readText(full(copy, 'package.json')));
      const wanted = JSON.parse(render(wantedFiles.get('template/package.json'), 'package.json'));
      const past = pastOf('template/package.json', 'package.json').map((v) => ({ ...v, json: JSON.parse(v.text) }));
      // The version the app started from: the one with the most packages and scripts in common.
      // Something it had and the app does not counts against it, or new scripts would look like ones the owner deleted.
      const common = (v) => ['dependencies', 'devDependencies', 'scripts'].reduce((n, part) => n + Object.entries(v.json[part] ?? {}).reduce((m, [k, x]) => m + (current[part]?.[k] === x ? 1 : k in (current[part] ?? {}) ? 0 : -1), 0), 0);
      const base = past.sort((a, b) => common(b) - common(a))[0]?.json ?? {};
      let changed = false;
      for (const part of PACKAGE_PARTS) {
        const merged = mergeValues(base[part], current[part], wanted[part]);
        if (merged.changed.length === 0) continue;
        changed = true;
        current[part] = part.endsWith('ependencies') ? Object.fromEntries(Object.entries(merged.value).sort(([a], [b]) => (a < b ? -1 : 1))) : merged.value;
        if (part.endsWith('ependencies')) report.packages.push(...merged.changed.map((n) => `${n} ${merged.value[n] ?? '(removed)'}`));
      }
      if (changed) await put(copy, 'package.json', `${JSON.stringify(current, null, 2)}\n`);
    }

    async function mergeIsolation() {
      const rel = 'supabase/isolation.json';
      const text = await readText(full(copy, rel));
      if (text === null) return;
      const list = JSON.parse(text);
      const wanted = JSON.parse(wantedFiles.get(`template/${rel}`));
      const earlier = new Set(versionsOf(history, `template/${rel}`).flatMap((v) => JSON.parse(v.text).map((e) => e.table)));
      const add = wanted.filter((e) => !earlier.has(e.table) && !list.some((x) => x.table === e.table));
      if (add.length) await put(copy, rel, formatIsolation([...list, ...add]));
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
