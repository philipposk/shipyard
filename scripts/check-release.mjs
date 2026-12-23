#!/usr/bin/env node
// Release check: every publishing manifest names the same version (and the tag, when given),
// the Cursor manifest is well formed, and skills/ is a valid skill tap
// (one folder per skill, each with a SKILL.md whose frontmatter has name and description).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.SHIPYARD_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
const problems = [];

const claude = read('.claude-plugin/plugin.json');
const cursor = read('.cursor-plugin/plugin.json');
if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(cursor.name || '')) problems.push('.cursor-plugin name must be lowercase kebab-case');
if (cursor.name !== claude.name) problems.push(`plugin names differ: claude=${claude.name} cursor=${cursor.name}`);
if (cursor.version !== claude.version) problems.push(`versions differ: claude=${claude.version} cursor=${cursor.version}`);
const tag = (process.env.TAG || '').replace(/^v/, '');
if (tag && tag !== claude.version) problems.push(`tag v${tag} does not match plugin version ${claude.version}`);

// A release names its changes, and later updates of apps need to know its files (scripts/update/history.br).
const changelog = existsSync(path.join(ROOT, 'CHANGELOG.md')) ? readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8') : '';
if (changelog && !/^## Not released yet/m.test(changelog)) {
  if (!changelog.includes(`## What changed in ${claude.version}\n`)) problems.push(`CHANGELOG.md has no "What changed in ${claude.version}" section`);
  const { loadHistory, currentFiles, HISTORY_FILE } = await import('./update/history.mjs');
  if (existsSync(HISTORY_FILE) && !process.env.SHIPYARD_ROOT) {
    const history = await loadHistory();
    const files = history.versions[claude.version] ?? {};
    const now = await currentFiles();
    if (Object.keys(files).length !== now.size || [...now].some(([rel, text]) => history.texts[files[rel]] !== text)) problems.push(`scripts/update/history.br does not hold the files of ${claude.version}: run node scripts/update/make-history.mjs`);
  }
}

const skillsDir = path.join(ROOT, 'skills');
const skills = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !/^[._]/.test(d.name));
if (skills.length === 0) problems.push('skills/ has no skill folders');
for (const d of skills) {
  const file = path.join(skillsDir, d.name, 'SKILL.md');
  if (!existsSync(file)) { problems.push(`skills/${d.name} has no SKILL.md`); continue; }
  const fm = readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---/);
  if (!fm) { problems.push(`skills/${d.name}/SKILL.md has no frontmatter`); continue; }
  const name = fm[1].match(/^name:\s*(.+)$/m)?.[1].trim();
  if (name !== d.name) problems.push(`skills/${d.name}/SKILL.md name is "${name}", expected "${d.name}"`);
  if (!/^description:\s*\S/m.test(fm[1])) problems.push(`skills/${d.name}/SKILL.md has no description`);
  // Agent Skills spec (agentskills.io), which skills.sh, pi, Hermes and ClawHub follow.
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(d.name) || d.name.length > 64) problems.push(`skills/${d.name}: name must be lowercase letters, digits and single hyphens, at most 64 characters`);
  let desc = fm[1].match(/^description:\s*(.+)$/m)?.[1].trim() ?? '';
  if (desc.startsWith('"')) { try { desc = JSON.parse(desc); } catch { problems.push(`skills/${d.name}/SKILL.md description is not a valid quoted string`); } }
  // Every session loads all descriptions, and Claude Code drops some when they take over 1% of its memory.
  if (desc.length > 300) problems.push(`skills/${d.name}/SKILL.md description is ${desc.length} characters (keep it at 300 or less)`);
  if (!readFileSync(file, 'utf8').includes('INSTALL.md')) problems.push(`skills/${d.name}/SKILL.md does not point a standalone install at INSTALL.md`);
}

if (problems.length) { for (const p of problems) console.error(`✗ ${p}`); process.exit(1); }
console.log(`release check ok: v${claude.version}, ${skills.length} skills`);
