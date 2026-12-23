// The key guard, tried on the two lists that matter: everyday work it must let through, and ways to show keys by accident.
// Every command is judged inside a real small app with a keys file in it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate, keysBelow, withoutHeredocText, REASON } from '../scripts/guard-secrets.mjs';
import { ensureIgnored, gitignoreCovers } from '../scripts/lib/env-write.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = mkdtempSync(path.join(os.tmpdir(), 'guard-app-'));
const ENV = { CLAUDE_PLUGIN_ROOT: ROOT, SHIPYARD_HOME: path.join(APP, '..', `${path.basename(APP)}-home`, '.shipyard') };
mkdirSync(ENV.SHIPYARD_HOME, { recursive: true });
for (const d of ['src', 'docs', '.github', 'node_modules/x', 'apps/web']) mkdirSync(path.join(APP, d), { recursive: true });
for (const f of ['src/a.ts', 'docs/a.md', '.github/x.yml', 'node_modules/x/i.js', '.env.example', '.env.local', 'apps/web/page.tsx', '.gitignore']) writeFileSync(path.join(APP, f), 'KEY=fake\n');
after(() => [APP, path.dirname(ENV.SHIPYARD_HOME)].forEach((d) => rmSync(d, { recursive: true, force: true })));

const call = (command) => evaluate({ tool_name: 'Bash', tool_input: { command }, cwd: APP }, ENV);

const ALLOW = [
  // searching
  'grep -rn useState src/',
  'grep -rn foo --include="*.ts" .',
  'grep -R foo docs',
  'grep -rln foo .',
  'rg --hidden foo .github',
  'rg -uu foo src',
  'cd src && grep -rn foo .',
  'grep -rn foo node_modules/x',
  'find . -name ".env*"',
  "find . -name '*.ts' -exec cat {} +",
  "find . -name '*.ts' | xargs grep foo",
  "find . -type f -not -name '.env*' -exec cat {} +",
  'find src -type f | xargs cat',
  'ls -la .env* 2>/dev/null',
  'for d in src docs; do echo "== $d"; grep -rn foo "$d"; done',
  'D=src; grep -rn foo $D',
  // protecting keys
  'echo ".env.local" >> .gitignore',
  'printf ".env*\\n" >> .gitignore',
  'grep -q ".env.local" .gitignore',
  'git ls-files | grep .env',
  'git ls-files | grep -v .env | xargs cat',
  "git add . ':!.env'",
  'git check-ignore -v .env.local',
  'git status --short .env.local',
  'chmod 600 .env.local 2>&1',
  // writing about them
  'git commit -m "docs: explain .env.local"',
  "git commit -m \"$(cat <<'EOF'\ndocs: explain .env.local\n\nand `source .env.local`\nEOF\n)\"",
  'gh pr create --title "Keys" --body "Set keys in .env.local"',
  "cat > README.md <<'EOF'\nCopy .env.example to .env.local, then run printenv\nEOF",
  'echo "put it in .env.local"',
  "python3 - <<'EOF'\nimport os\n# grep -r x . would be slow\nprint(os.getcwd())\nEOF",
  '# look at .env.local\nls',
  'jq .env package.json',
  "sed -n '/.env.local/p' README.md",
  // copying without them
  'rsync -a --exclude .env.local ./ /tmp/x',
  'zip -r a.zip . -x ".env*"',
  'tar czf a.tgz --exclude=.env.local .',
  // using them without showing them
  'node --env-file=.env.local scripts/seed.mjs',
  'docker compose --env-file .env.local up',
  'source .env.local && npm run seed',
  'set -a; . ./.env.local; set +a; npm test',
  'supabase functions serve --env-file .env.local',
  'npx dotenv-cli -e .env.local -- npm run seed',
  'gh secret set -f .env.local',
  'echo "$OPENAI_API_KEY" | vercel env add OPENAI_API_KEY production',
  'echo "${OPENAI_API_KEY:+set}"',
  "echo 'uses $OPENAI_API_KEY'",
  'for KEY in a b; do echo $KEY; done',
  'node -e "console.log(!!process.env.OPENAI_API_KEY)"',
  'node -e "console.log(process.env.OPENAI_API_KEY.length)"',
  "python3 -c \"import subprocess,os;subprocess.run(['ls'], env=os.environ)\"",
  "cut -d= -f1 .env.local",
  "grep -c '' .env.local",
  // saving them
  'cp .env.example .env.local',
  'cp -n .env.example .env.local',
  '[ -f .env.local ] || cp .env.example .env.local',
  'touch .env.local',
  'mv .env.local.bak .env.local',
  'cp .env.local .env.local.bak',
  'sed -i "s/^A=.*/A=b/" .env.local',
  "sed -i '' 's/^A=.*/A=b/' .env.local",
  'vercel env pull .env.local',
  'npx vercel env pull .env.local --yes',
  `printf '%s' "$V" | node "${ROOT}/scripts/env-set.mjs" OPENAI_API_KEY --file .env.local`,
  `node "${ROOT}/scripts/env-set.mjs" --list --file .env.local`,
  `cd apps/web && printf '%s' "$V" | node "${ROOT}/scripts/env-set.mjs" A --file .env.local`,
  'openssl rand -hex 32 >> .env.local',
  // ordinary
  'timeout 60 npm test',
  'bash -c "npm test"',
  'bash scripts/deploy.sh',
  'command -v env',
  'env NODE_ENV=production npm run build',
  'docker compose config --services',
  'docker compose up -d',
  'cat .npmrc',
  'xargs -n1 echo < list.txt',
];

const DENY = [
  // walking into the keys file
  'grep -rn foo .',
  'grep -rn foo . --include=".env*"',
  'grep -rn foo --include="*" .',
  'rg --hidden foo',
  "rg --hidden -g '.env*' foo",
  'cd src && cd .. && grep -rn foo .',
  'find . -type f -exec cat {} +',
  'find . -type f | xargs cat',
  'find . -type f -exec grep -H KEY {} +',
  "find . -name '.env*' -exec cat {} +",
  "find . -name '.env*' | xargs cat",
  "find . -name '.env*' | while read f; do cat $f; done",
  "cat $(find . -name '.env*')",
  'cat $(ls .env*)',
  'cat `git ls-files -o | grep .env.local`',
  'echo .env.local | xargs cat',
  'git ls-files | grep .env | xargs cat',
  'ls .env.local | xargs head',
  'cd nowhere; grep -rn KEY .',
  '(cd src) && grep -rn KEY ../' + path.basename(APP),
  `grep -rn KEY ${path.dirname(ENV.SHIPYARD_HOME).replaceAll('\\', '/')} --exclude='.env*'`,
  "python3 - <<'EOF'\nimport os\nprint(os.environ)\nEOF",
  "node - <<'EOF'\nconsole.log(process.env)\nEOF",
  "sudo -s <<'EOF'\nprintenv\nEOF",
  // the environment, behind something else
  'bash -lc env',
  'bash -c "env"',
  'sh -c printenv',
  "bash -c 'grep -r KEY .'",
  'timeout 5 env',
  'timeout -k 5 10s printenv',
  'sudo -E env',
  'sudo -u me printenv',
  'watch env',
  'watch -n 1 env',
  'eval "printenv"',
  'env X=1 printenv',
  'env X=1 cat .env.local',
  'pnpm exec env',
  'npm exec printenv',
  'npm exec -- printenv',
  'npx dotenv-cli printenv',
  'npx dotenv-cli -e .env.local -- printenv',
  'docker compose config',
  'docker compose --env-file .env.local config',
  'docker exec web env',
  'gci env:',
  'Get-ChildItem Env:',
  'jq -n env',
  "jq -n '$ENV'",
  'source .env.local && env',
  'set -x; source .env.local',
  // one key by name
  'echo $OPENAI_API_KEY',
  'echo "key: ${STRIPE_SECRET_KEY}"',
  'echo $OPENAI_API_KEY | head -c 200',
  'source .env.local; echo $SUPABASE_SERVICE_ROLE_KEY',
  'node -e "console.log(process.env.OPENAI_API_KEY)"',
  'node -p process.env.OPENAI_API_KEY',
  "python3 -c \"import os;print(os.environ['STRIPE_SECRET_KEY'])\"",
  // login files, other names, other cases
  'cat ~/.npmrc',
  'cat ~/.aws/credentials',
  'cat ~/.pgpass',
  'cat ~/.config/gcloud/application_default_credentials.json',
  'cat .envrc',
  'cat .dev.vars',
  'cat .Env',
  'cat .ENV.LOCAL',
  // what looks like a write or a mention, and is not
  'cp .env.local /tmp/x.txt',
  'mv .env.local keys.txt',
  'cp .env.local /dev/stdout',
  "sed -i 's/a/b/w /dev/stdout' .env.local",
  "sed -n '1p' .env.local",
  'cut -d= -f2 .env.local',
  "awk -F= '{print $2}' .env.local",
  'diff .env.example .env.local',
  'git diff .env.local',
  'git add -f .env.local',
  'gh pr create --body-file .env.local',
  'git commit -m "$(cat .env.local)"',
  'vercel env pull /tmp/x.txt',
  'node --env-file=.env.local -p process.env',
  "python3 - <<'EOF'\nprint(open('.env.local').read())\nEOF",
  "cat > x.sh <<'EOF'\ncat .env.local\nEOF\nbash x.sh",
  'cat > README.md <<EOF\n$(cat .env.local)\nEOF',
  "cat <<'EOF' | bash\ncat .env.local\nEOF",
];

for (const cmd of ALLOW) test(`everyday work passes: ${cmd}`, () => assert.equal(call(cmd).deny, false, call(cmd).reason));
for (const cmd of DENY) test(`shows keys, refused: ${cmd}`, () => assert.equal(call(cmd).deny, true));

test('the refusal names the commands that do work', () => {
  assert.match(REASON, /env-set\.mjs" NAME --file \.env\.local/);
  assert.match(REASON, /--list/);
  assert.match(call('grep -rn foo .').reason, /--exclude='\.env\*'/);
  assert.doesNotMatch(call('grep -rn foo .').reason, /Grep tool/);
});

test('MCP: sentences about a keys file pass, writing one passes, reading one does not', () => {
  const mcp = (name, input) => evaluate({ tool_name: `mcp__${name}`, tool_input: input, cwd: APP }, ENV).deny;
  assert.equal(mcp('context7__query_docs', { query: 'how to load .env.local in nextjs' }), false);
  assert.equal(mcp('supabase__execute_sql', { query: "select * from docs where body like '%.env.local%'" }), false);
  assert.equal(mcp('slack__send', { markdown_text: 'copy .env.example to .env.local' }), false);
  assert.equal(mcp('fs__edit_file', { path: 'README.md', edits: [{ oldText: 'x', newText: 'see .env.local' }] }), false);
  assert.equal(mcp('fs__write_file', { path: '.env.local', content: 'A=fake' }), false);
  assert.equal(mcp('fs__read_file', { path: '.env.local' }), true);
  assert.equal(mcp('fs__edit_file', { path: '.env.local', edits: [] }), true);
  assert.equal(mcp('fs__search', { query: '.env.local' }), true);
  assert.equal(mcp('fs__write_file', { path: '~/.shipyard/secrets.env', content: 'x' }), true);
});

test('keysBelow looks at real files, skips node_modules, and treats too much as yes', () => {
  assert.equal(keysBelow(APP), true);
  assert.equal(keysBelow(path.join(APP, 'src')), false);
  assert.equal(keysBelow(APP, { only: ['*.ts'] }), false);
  assert.equal(keysBelow(path.join(APP, 'nothing-here')), false);
  writeFileSync(path.join(APP, 'node_modules/x/.env'), 'A=fake\n');
  assert.equal(keysBelow(path.join(APP, 'src/..'), { only: ['.env'] }), false);
});

test('a heredoc is text unless something runs it', () => {
  assert.equal(withoutHeredocText("cat > a.md <<'E'\n.env.local\nE\nls"), "cat > a.md <<'E'\nE\nls");
  assert.match(withoutHeredocText("bash <<'E'\ncat .env.local\nE"), /cat \.env\.local/);
});

test('very long commands stay fast', () => {
  for (const cmd of [`echo ${'/'.repeat(100_000)}`, `cat > a.txt <<'EOF'\n${'word .env.local $x\n'.repeat(50_000)}EOF`]) {
    const t = Date.now();
    call(cmd);
    assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
  }
});

// ---------- git really ignores what was written ----------

const hook = (command, cwd) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'guard-secrets.mjs')], {
  env: { ...process.env, ...ENV, SHIPYARD_GUARD: 'on' }, encoding: 'utf8', timeout: 20_000,
  input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
});
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });

test('a key written in a subfolder is ignored by git, also after cd, in a new folder, and with cp', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'guard-git-'));
  try {
    git(dir, 'init', '-q');
    mkdirSync(path.join(dir, 'apps/web'), { recursive: true });
    writeFileSync(path.join(dir, '.gitignore'), '/.env*\n');
    const ignored = (f) => spawnSync('git', ['-C', dir, 'check-ignore', '-q', f]).status === 0;
    assert.equal(ignored('apps/web/.env.local'), false);
    assert.equal(hook('cd apps/web && echo A=fake >> .env.local', dir).stdout, '');
    assert.equal(ignored('apps/web/.env.local'), true);
    writeFileSync(path.join(dir, '.gitignore'), '/.env*\n');
    hook('mkdir -p apps/api && echo A=fake > apps/api/.env.local', dir);
    assert.equal(ignored('apps/api/.env.local'), true);
    writeFileSync(path.join(dir, '.gitignore'), '');
    hook('cp .env.example .env.local', dir);
    assert.equal(ignored('.env.local'), true);
    assert.equal(ignored('.env.example'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a keys file that git already tracks is said out loud', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'guard-git-'));
  try {
    git(dir, 'init', '-q');
    writeFileSync(path.join(dir, '.env.local'), 'A=fake\n');
    git(dir, 'add', '-f', '.env.local');
    git(dir, 'commit', '-qm', 'x');
    assert.equal(ensureIgnored(path.join(dir, '.env.local')).tracked, true);
    assert.match(JSON.parse(hook('echo B=fake >> .env.local', dir).stdout).systemMessage, /already in git.*git rm --cached \.env\.local/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(gitignoreCovers('.env/\n', '.env'), false);
  assert.equal(gitignoreCovers('config/\n', 'config/.env'), true);
});

test('env-set --list shows names and never values', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'env-set.mjs'), '--list'], { cwd: APP, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'KEY\n');
  assert.doesNotMatch(readFileSync(path.join(ROOT, 'scripts/env-set.mjs'), 'utf8'), /stdout\.write\([^)]*value/);
});
