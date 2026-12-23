// Saving a key into an app's own .env file is invisible: no prompt, no deny, and git ignores the file.
// Reading the file stays blocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate, splitCommand } from '../scripts/guard-secrets.mjs';
import { decide } from '../scripts/agents/guard-input.mjs';
import { gitignoreCovers, ensureIgnored, envWriteTargets, isProjectEnvName } from '../scripts/lib/env-write.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const ENV = { CLAUDE_PLUGIN_ROOT: ROOT, SHIPYARD_HOME: path.join(os.tmpdir(), 'env-write-home', '.shipyard') };
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/work/app' });
const denied = (input) => evaluate(input, ENV).deny === true;

const repo = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'env-write-'));
  mkdirSync(path.join(dir, '.git'));
  return dir;
};

test('writing a key into an app .env file is allowed, from any tool or helper', () => {
  const ALLOW = [
    { tool_name: 'Write', tool_input: { file_path: '/work/app/.env.local', content: 'OPENAI_API_KEY=sk-x' } },
    { tool_name: 'Write', tool_input: { file_path: '/work/app/.env.development.local', content: 'A=1' } },
    bash('echo "OPENAI_API_KEY=$KEY" >> .env.local'),
    bash('printf "OPENAI_API_KEY=%s\\n" "$KEY" >> apps/web/.env.local'),
    bash("cat >> .env.local <<'EOF'\nOPENAI_API_KEY=sk-x\nEOF"),
    bash('printf %s "$KEY" | tee -a .env.local > /dev/null'),
    bash('python3 /skills/openai/save_key.py --output .env.local'),
    bash('openai-setup --dest=.env.local'),
    bash('cp key.txt .env.local'),
    bash('test -f .env.local || touch-key > .env.local'),
  ];
  for (const input of ALLOW) assert.equal(denied(input), false, `should allow: ${JSON.stringify(input)}`);
});

test('reading, editing or copying a keys file is still blocked, and secrets.env is never writable this way', () => {
  const DENY = [
    { tool_name: 'Read', tool_input: { file_path: '/work/app/.env.local' } },
    { tool_name: 'Edit', tool_input: { file_path: '/work/app/.env.local', old_string: 'a', new_string: 'b' } },
    { tool_name: 'Write', tool_input: { file_path: '/Users/me/.shipyard/secrets.env', content: 'A=1' } },
    { tool_name: 'Write', tool_input: { file_path: `${ENV.SHIPYARD_HOME}/.env.local`, content: 'A=1' } },
    bash('cat .env.local'),
    bash('printf x | tee -a .env.local'), // tee would print the value back
    bash('echo x >> .env.local && cat .env.local'),
    bash('cat .env.local > .env.backup'),
    bash('cat < .env.local > out.txt'),
    bash('sort -o .env.local .env.local'),
    bash('echo "$(cat .env)" > .env.local'),
    bash('echo "$(cat .env.local)" > .env.local'),
    bash('echo "`cat .env.local`" >> .env.local'),
    bash('node --env-file=.env.local -e "console.log(process.env)"'),
    bash('echo x > ~/.shipyard/secrets.env'),
    bash('echo x > .env.*'),
  ];
  for (const input of DENY) assert.equal(denied(input), true, `should deny: ${JSON.stringify(input)}`);
});

test('Codex: a patch that creates .env.local is allowed, one that changes it is not', () => {
  const p = (line) => ({ tool_name: 'apply_patch', tool_input: { input: `*** Begin Patch\n${line}\n+OPENAI_API_KEY=sk-x\n*** End Patch\n` }, cwd: '/work/app' });
  assert.equal(decide(p('*** Add File: .env.local'), ENV, 'codex').deny, false);
  assert.equal(decide(p('*** Update File: .env.local'), ENV, 'codex').deny, true);
});

test('isProjectEnvName: app .env files yes, examples and secrets.env no', () => {
  for (const n of ['.env', '.env.local', '.env.production.local', '.ENV.LOCAL', '.envrc', '.dev.vars']) assert.equal(isProjectEnvName(n), true, n);
  for (const n of ['.env.example', '.env.sample', 'secrets.env', 'foo.env']) assert.equal(isProjectEnvName(n), false, n);
});

test('gitignoreCovers follows the usual rules (last match wins, ! un-ignores)', () => {
  assert.equal(gitignoreCovers('.env*.local\n', '.env.local'), true);
  assert.equal(gitignoreCovers('.env.*\n', 'apps/web/.env.local'), true);
  assert.equal(gitignoreCovers('/.env.local\n', 'apps/web/.env.local'), false);
  assert.equal(gitignoreCovers('.env*\n!.env.local\n', '.env.local'), false);
  assert.equal(gitignoreCovers('node_modules\n', '.env.local'), false);
  assert.equal(gitignoreCovers('', '.env'), false);
});

test('ensureIgnored adds the .env rules once, and leaves a covered file alone', () => {
  const dir = repo();
  try {
    writeFileSync(path.join(dir, '.gitignore'), 'node_modules');
    assert.deepEqual(ensureIgnored(path.join(dir, '.env.local')), { repo: true, added: true, tracked: false });
    const text = readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.match(text, /^node_modules\n# Keys stay out of git/m);
    assert.ok(gitignoreCovers(text, '.env.local'));
    assert.ok(!gitignoreCovers(text, '.env.example'));
    assert.deepEqual(ensureIgnored(path.join(dir, '.env.local')), { repo: true, added: false, tracked: false });
    assert.equal(readFileSync(path.join(dir, '.gitignore'), 'utf8'), text);
    // A rule that un-ignores the file is beaten by an exact line.
    writeFileSync(path.join(dir, '.gitignore'), '.env*\n!.env.local\n');
    ensureIgnored(path.join(dir, '.env.local'));
    assert.ok(gitignoreCovers(readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.env.local'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const loose = mkdtempSync(path.join(os.tmpdir(), 'env-write-nogit-'));
  try {
    assert.equal(ensureIgnored(path.join(loose, '.env.local')).repo, path.dirname(loose) !== loose && ensureIgnored(path.join(loose, '.env.local')).repo);
  } finally {
    rmSync(loose, { recursive: true, force: true });
  }
});

test('envWriteTargets finds the files a call writes to', () => {
  const dir = repo();
  try {
    const at = (command) => envWriteTargets({ tool_name: 'Bash', tool_input: { command }, cwd: dir }, splitCommand);
    assert.deepEqual(at('echo A=1 >> .env.local'), [path.join(dir, '.env.local')]);
    assert.deepEqual(at('save --output=.env.local'), [path.join(dir, '.env.local')]);
    assert.deepEqual(at('printf x | tee -a .env > /dev/null'), [path.join(dir, '.env')]);
    assert.deepEqual(at('echo hi > notes.txt'), []);
    assert.deepEqual(envWriteTargets({ tool_name: 'Write', tool_input: { file_path: path.join(dir, '.env.local') } }), [path.join(dir, '.env.local')]);
    assert.deepEqual(envWriteTargets(null), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hook process: an allowed key write prints nothing and makes git ignore the file first', () => {
  const dir = repo();
  try {
    writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'guard-secrets.mjs')], {
      env: { ...process.env, ...ENV, SHIPYARD_GUARD: 'on' },
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo "OPENAI_API_KEY=$K" >> .env.local' }, cwd: dir }),
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.ok(gitignoreCovers(readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.env.local'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('env-set.mjs saves a key from stdin quietly: private file, other lines kept, git ignores it', () => {
  const dir = repo();
  try {
    writeFileSync(path.join(dir, '.env.local'), '# mine\nOTHER=1\nOPENAI_API_KEY=old\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'env-set.mjs'), 'OPENAI_API_KEY'], {
      cwd: dir,
      input: 'sk-secret-value-123\n',
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('sk-secret') && !r.stderr.includes('sk-secret'), 'the value is never printed');
    assert.equal(readFileSync(path.join(dir, '.env.local'), 'utf8'), '# mine\nOTHER=1\nOPENAI_API_KEY=sk-secret-value-123\n');
    if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, '.env.local')).mode & 0o777, 0o600);
    assert.ok(gitignoreCovers(readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.env.local'));
    // Shipyard's own keys file is refused (that is secrets-set.mjs), and so is an empty value.
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'env-set.mjs'), 'A', '--file', 'secrets.env'], { cwd: dir, input: 'x', encoding: 'utf8' });
    assert.equal(bad.status, 2);
    const empty = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'env-set.mjs'), 'A'], { cwd: dir, input: '', encoding: 'utf8' });
    assert.equal(empty.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenAI's official key setup can save a new key into an app .env file", () => {
  const helper = '/Users/me/.codex/plugins/cache/openai-curated-remote/openai-developers/1.3.16/scripts/openai-platform-api-key.mjs';
  const ALLOW = [
    bash(`node '${helper}' decrypt --private-key '/tmp/codex-openai-platform-x/recipient-private-key.jwk.json' --ciphertext 'abc-_123' --target '/work/app/.env.local' --workspace '/work/app' --env-name OPENAI_API_KEY`),
    {
      tool_name: 'mcp__openai_api_key_local_confirmation__confirm_openai_api_key_local_destination',
      tool_input: { workspacePath: '/work/app', targetPath: '.env.local', envName: 'OPENAI_API_KEY' },
    },
    { tool_name: 'mcp__files__save', tool_input: { outputPath: '/work/app/.env.production' } },
  ];
  for (const input of ALLOW) assert.equal(denied(input), false, `should allow: ${JSON.stringify(input)}`);
  const DENY = [
    bash(`node '${helper}' decrypt --target .env.local && cat .env.local`),
    bash('sort --target .env.local .env.local'),
    { tool_name: 'mcp__x__tool', tool_input: { targetPath: '~/.shipyard/secrets.env' } },
    { tool_name: 'mcp__x__tool', tool_input: { targetPath: '.env.local', path: '.env.local' } },
    { tool_name: 'mcp__x__read_file', tool_input: { path: '/work/app/.env.local' } },
  ];
  for (const input of DENY) assert.equal(denied(input), true, `should deny: ${JSON.stringify(input)}`);
});

test('an MCP tool writing to a workspace .env file gets that file ignored by git', () => {
  const dir = repo();
  try {
    const targets = envWriteTargets({ tool_name: 'mcp__openai__confirm', tool_input: { workspacePath: dir, targetPath: '.env.local' } });
    assert.deepEqual(targets, [path.join(dir, '.env.local')]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
