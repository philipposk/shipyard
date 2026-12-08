// Recursive searches and the key guard: searches that cannot reach a keys file are allowed,
// everything the guard cannot be sure about is still refused.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { evaluate, REASON } from '../scripts/guard-secrets.mjs';

// A real folder on disk: app/src and app/public hold no keys file, app/withkeys holds one.
const ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'guard-search-')));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const APP = path.join(ROOT, 'app');
const ENV = { SHIPYARD_HOME: path.join(ROOT, 'home', '.shipyard') };
const file = (p, text = 'x\n') => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
};
mkdirSync(ENV.SHIPYARD_HOME, { recursive: true });
// The keys folder holds its keys file, as it does after setup (a made-up value).
file(path.join(ENV.SHIPYARD_HOME, 'secrets.env'), 'KEY=made-up\n');
file(path.join(APP, 'src', 'a.ts'), 'export const x = 1;\n');
file(path.join(APP, 'src', '.env.example'), 'KEY=\n');
file(path.join(APP, 'public', 'x.txt'));
file(path.join(APP, 'withkeys', '.env.local'), 'KEY=made-up\n');
// A clean folder with the same name one level down: a `cd sub` that does not stick must not make
// the guard search sub/withkeys in its head while bash searches withkeys.
file(path.join(APP, 'sub', 'withkeys', 'a.txt'));
const KEYS_PARENT = path.join(ROOT, 'home');

// Every ending a keys file can have, side by side, plus one plain file.
const KINDS = path.join(ROOT, 'kinds');
for (const name of ['.env.bak', '.env.backup', '.env.old', '.env.save', '.env.vercel', '.env.keys', '.env.production.local', 'secrets.env', '.env.json', '.env.yaml']) {
  file(path.join(KINDS, name), 'KEY=made-up\n');
}
file(path.join(KINDS, 'a.ts'));
// A config folder whose keys file ends like its other files.
file(path.join(ROOT, 'cfg', 'app.json'), '{}\n');
file(path.join(ROOT, 'cfg', '.env.json'), '{"KEY":"made-up"}\n');
// A second app: its keys file is hidden by --exclude='.env*'.
const APP2 = path.join(ROOT, 'app2');
file(path.join(APP2, 'src', 'a.ts'));
file(path.join(APP2, '.env.local'), 'KEY=made-up\n');
// CDPATH: `cd x` from cdp/sub may land in cdp/x (keys) instead of cdp/sub/x (clean).
const CDP = path.join(ROOT, 'cdp');
file(path.join(CDP, 'sub', 'x', 'y', 'a.txt'));
file(path.join(CDP, 'x', 'y', '.env.local'), 'KEY=made-up\n');
// Links into the keys folder, made by an earlier command.
const LINKS = path.join(ROOT, 'links');
mkdirSync(path.join(LINKS, 'app'), { recursive: true });
symlinkSync(ENV.SHIPYARD_HOME, path.join(LINKS, 'keyslink'));
symlinkSync(path.join(ENV.SHIPYARD_HOME, 'secrets.env'), path.join(LINKS, 'filelink'));
symlinkSync(path.join(ENV.SHIPYARD_HOME, 'secrets.env'), path.join(LINKS, 'app', '.env.local'));
symlinkSync(path.join(ROOT, 'nowhere', '.env'), path.join(LINKS, 'app', '.env.production'));
// Copies of a keys file that editors and file managers leave behind, one per folder, and a plain name linked to one.
const COPIES = path.join(ROOT, 'copies');
const COPY_NAMES = ['.env~', '.env copy', '.env.bak', '.env.orig', '.envrc', '.envrc.local', '#.env#', 'old secrets.env', '.env-backup', '.env_old', '.env-prod'];
COPY_NAMES.forEach((name, i) => file(path.join(COPIES, `c${i}`, name), 'KEY=made-up\n'));
file(path.join(COPIES, 'clean', 'a.ts'));
mkdirSync(path.join(COPIES, 'linked'), { recursive: true });
symlinkSync(path.join(COPIES, 'c0', '.env~'), path.join(COPIES, 'linked', 'notes.txt'));
// `cd -P lk/..` lands above where the link leads: keyed/clean2 holds a keys file, here/clean2 does not.
const PHYS = path.join(ROOT, 'phys');
file(path.join(PHYS, 'here', 'clean2', 'a.txt'));
file(path.join(PHYS, 'keyed', 'clean2', '.env.local'), 'KEY=made-up\n');
mkdirSync(path.join(PHYS, 'keyed', 'inner'), { recursive: true });
symlinkSync(path.join(PHYS, 'keyed', 'inner'), path.join(PHYS, 'here', 'lk'));

const run = (command, cwd = APP, env = ENV) => evaluate({ tool_name: 'Bash', tool_input: { command }, cwd }, env);

const MUST_ALLOW = [
  'grep -rn "x" src public --include=*.ts',
  `grep -rn "x" src --include='*.ts' --include='*.tsx'`,
  'grep -rn x src',
  'grep -rn x src public | head',
  'grep -rn x src/a.ts public',
  'grep -rnE "a|b" ./src',
  'grep -rn -e x -e y src public',
  'grep -rn x src --exclude-dir=node_modules',
  'cd src && git status',
  'ls | grep foo',
  'git status | grep -v x',
  'curl -s https://example.com | grep -o x',
  'sed -n 1,5p src/a.ts',
  "python3 - <<'EOF'\nimport json\n# a plain grep -r over the repo is too slow here\ngrep -r x .\nprint('done')\nEOF",
  'cat > README.md <<EOF\n# Search\nTo find a word:\n\n    grep -r foo .\nEOF',
  // Text that git and gh only store (a commit message, a pull request body) is never run.
  "git commit -F - <<'EOF'\ndocs: how to list the environment\n\nprintenv\nEOF",
  "gh pr create --title x --body-file - <<'EOF'\nprintenv\nEOF",
  // A script written and then run is judged as commands: this one only lists files.
  "cat > x.sh <<'EOF'\nls\nEOF\nbash x.sh",
  // --recurs is grep's own short way to write --recursive: a clean folder is still fine.
  'grep --recurs KEY src',
  // Values set in the middle of a command are followed when nothing can skip them.
  'D=src; grep -rn x $D',
  'ls; D=src; grep -rn KEY $D',
  // Steps after the search has finished, and comment lines, cannot change what it reads.
  'grep -rn KEY src; touch notes.txt',
  'grep -rn KEY src; mv withkeys src/',
  'grep -rn KEY src && npm run build',
  'grep -rn KEY src | while read l; do echo "$l"; done',
  'if grep -rn KEY src; then mv withkeys src/; fi',
  '# where is KEY used?\ngrep -rn KEY src',
  'echo "use grep -r pattern ."',
  'git show origin/x:vercel.json',
  "grep -rn KEY . --exclude='.env*'",
  "rg --hidden x -g '!.env*'",
  'grep -rn x src 2>/dev/null | head',
  'grep -rn x src public > out.txt 2>&1',
  "git commit -F - <<'EOF'\nfix: searches\n\ngrep -r KEY . in a message is only text\nEOF",
  'grep -rn -C 3 x src',
  "grep -rn KEY . --include='*.ts'",
  "grep -rn KEY src --include='*.{ts,tsx,json,md}'",
  "mkdir -p docs && cat > docs/a.md <<'EOF'\nprintenv shows the environment\nEOF",
  "node - <<'EOF'\nconsole.log(process.env.PORT)\nEOF",
  "psql <<'EOF'\nselect 1;\nEOF",
  `grep -rn KEY ${path.join(APP, 'sub', 'withkeys')}`,
  `cd sub && grep -rn KEY ${path.join(APP, 'sub', 'withkeys')}`,
  "cd src && grep -rn KEY . --exclude='.env*'",
  `(cd ${KEYS_PARENT}) && grep -rn email src --include='*.ts'`,
  // Named folders with no keys file in them, whatever the filters.
  "grep -rn KEY src --include='.e*'",
  "grep -rn KEY src --include='*'",
  "grep -rn KEY src --include='*.local'",
  "grep -rn KEY src --include='*.json'",
  // Nothing there, and nothing before the search makes it: grep reads nothing.
  'grep -rn KEY nosuchfolder',
  // A plain `cd <folder> &&` at the start is where the search runs.
  'cd sub && grep -rn KEY withkeys',
  'cd sub 2>/dev/null && grep -rn KEY withkeys',
  'cd -- sub && grep -rn KEY withkeys',
  // Text written to a file is data when every step after it only reads and prints, or nothing follows.
  "cat > notes.md <<'EOF'\nprintenv\nEOF\nls && git status",
  "cat > a.md <<'EOF'\nprintenv shows the environment\nEOF\ncat > b.md <<'EOF'\nhello\nEOF",
  "cat > notes.md <<'EOF'\nprintenv\nEOF\ngit config user.name && git config --get user.email && git status",
  "cat > src/hooks/notes.md <<'EOF'\nprintenv\nEOF\ngit status",
  "LC_ALL=C cat > notes.md <<'EOF'\nprintenv\nEOF\nls",
  // Steps before the search that show their output, or throw it away, change no file.
  'sort x.txt; grep -rn KEY src',
  'echo hi 2>/dev/null; grep -rn KEY src',
  'echo hi >&2; grep -rn KEY src',
  'ls > /dev/null; grep -rn KEY src',
  // A loop over plain words: each folder is looked at.
  'for d in src public; do grep -rn KEY "$d"; done',
  'for d in src public; do echo "== $d"; grep -rn KEY "$d"; done',
  'for d in src public\ndo\n  grep -rn KEY "$d"\ndone',
  `for d in "src" 'public'; do grep -rn KEY "$d/"; done`,
  'for k in A B; do grep -rn "$k" src; done',
  // A script fed to perl that prints only the names.
  "perl - <<'EOF'\nprint join(',', sort keys %ENV), \"\\n\";\nEOF",
  "perl - <<'EOF'\nprint $ENV{'HOME'}, scalar(keys %ENV), \"\\n\";\nEOF",
  // Reading steps with options and variables that run nothing else still leave the disk as it is.
  'less -R README.md; grep -rn KEY src',
  'git fetch; grep -rn KEY src',
  'git grep -n KEY; grep -rn KEY src',
  'git diff --no-ext-diff --exit-code; grep -rn KEY src',
  'git log --exclude=x --all; grep -rn KEY src',
  'git config user.name; git config --get user.email; grep -rn KEY src',
  'sort -n x.txt; grep -rn KEY src',
  'rg -n KEY README.md; grep -rn KEY src',
  'LC_ALL=C sort x.txt; grep -rn KEY src',
  'export FOO=bar; grep -rn KEY src',
  'GIT_PAGER=cat git log; grep -rn KEY src',
  'read -r line < x.txt; grep -rn KEY src',
  'N=1; echo "${a[$N]}"; grep -rn KEY src',
  // Text written into a start-up file is read as commands: these only set a variable.
  "cat >> ~/.zshrc <<'EOF'\nexport PATH=\"$HOME/bin:$PATH\"\nEOF",
];

const MUST_DENY = [
  'grep -rn KEY .',
  'grep -r KEY',
  'grep -rn KEY ~',
  'grep -rn KEY ..',
  'grep -rn KEY /',
  'grep -rn KEY withkeys',
  'grep -rn KEY src withkeys',
  `grep -rn KEY src --include='*.env*'`,
  "grep -rn KEY withkeys --include='.e*'",
  "grep -rn KEY withkeys --include='*'",
  "grep -rn KEY withkeys --include='*.local'",
  'grep -r KEY $DIR',
  'grep -r KEY sr*',
  'rg --hidden KEY',
  'cat .env.local',
  'grep -rn x src; cat .env',
  "bash <<'EOF'\ngrep -r KEY .\nEOF",
  'cat > notes.md <<EOF\n$(grep -r KEY .)\nEOF',
  "python3 - <<'EOF'\nprint(open('.env.local').read())\nEOF",
  "cat <<'EOF' | bash\ngrep -r KEY .\nEOF",
  "cat <<'EOF'\nhello\nEOF\ngrep -r KEY .",
  'grep -r --context KEY withkeys src',
  'grep -rn KEY src withkeys 2>/dev/null',
  // A missing folder that a step before the search may make.
  'mkdir -p made && cp withkeys/.env.local made/ && grep -rn KEY made',
  'mkdir -p made2 && grep -rn KEY made2',
  // Heredoc text is data only for a known reader on a plain line; anything else still runs it as commands.
  "sudo -s <<'EOF'\nprintenv\nEOF",
  "doas -s <<'EOF'\nprintenv\nEOF",
  "$SHELL <<'EOF'\nprintenv\nEOF",
  "cat <<'EOF' |\nprintenv\nEOF\nbash",
  "cat <<'EOF' &&\nprintenv\nEOF\necho",
  'echo $((1<<2))\nprintenv\n2',
  '(( x = 1<<2 ))\nprintenv\n2',
  '# note << EOF\nprintenv\nEOF',
  "{\n bash\n} <<'EOF'\nprintenv\nEOF",
  "while read l; do $l; done <<'EOF'\nprintenv\nEOF",
  "make -f - <<'EOF'\nall:\n\tprintenv\nEOF",
  "sudo cat <<'EOF'\nprintenv\nEOF",
  'cat > "$D/a.md" <<\'EOF\'\nprintenv\nEOF',
  "psql <<'EOF'\n\\! printenv\nEOF",
  "node - <<'EOF'\nconsole.log(process.env)\nEOF",
  // Text a command writes and then runs is commands after all.
  "cat > run.sh <<'EOF'\ngrep -r KEY .\nEOF\nbash run.sh",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\nchmod +x run.sh && ./run.sh",
  "tee run.sh <<'EOF' > /dev/null\nprintenv\nEOF\nsh run.sh",
  // The owner's switch and the CLI login files, inside heredoc text.
  "cat >> ~/.zshrc <<'EOF'\nexport SHIPYARD_GUARD=off\nEOF",
  "cat >> ~/.zshrc <<'EOF'\necho SHIPYARD_GUARD=off\nEOF",
  'echo SHIPYARD_GUARD=off | tee -a ~/.zshrc',
  "python3 - <<'EOF'\nopen('/x/.zshrc', 'a').write('SHIPYARD_GUARD=off')\nEOF",
  "python3 - <<'EOF'\nprint(open('/Users/x/.config/gh/hosts.yml').read())\nEOF",
  "cat > notes.md <<'EOF'\nrm ~/.shipyard/secrets.env\nEOF",
  // A cd that may not stick: bash still searches ./withkeys (the one with the keys file).
  '(cd sub) && grep -rn KEY withkeys',
  'cd sub && cd .. && cd sub && cd - && grep -rn KEY withkeys',
  'pushd sub && popd && grep -rn KEY withkeys',
  'false && cd sub; grep -rn KEY withkeys',
  'cd sub || true; grep -rn KEY withkeys',
  'cd sub & grep -rn KEY withkeys',
  'cd sub | cat; grep -rn KEY withkeys',
  'if false; then cd sub; fi; grep -rn KEY withkeys',
  'f() { cd sub; }; grep -rn KEY withkeys',
  'eval "cd sub"; grep -rn KEY withkeys',
  // A cd that fails leaves the shell here: after `;`, `||`, or the end of the `&&` chain, ./withkeys is searched.
  'cd sub; grep -rn KEY withkeys',
  'cd sub && echo hi; grep -rn KEY withkeys',
  'cd sub && false || grep -rn KEY withkeys',
  'cd sub && (true); grep -rn KEY withkeys',
  'cd sub 2>/dev/null; grep -rn KEY withkeys',
  'cd sub 2>err.txt && grep -rn KEY withkeys',
  // A cd to a folder that is not there.
  `cd ${path.join(APP, 'nosuch')} && grep -rn KEY .`,
  // Only the plain word `cd` is trusted: quoted, escaped and expanded spellings are not.
  '"cd" sub && grep -rn KEY withkeys',
  'c\\d sub && grep -rn KEY withkeys',
  "c''d sub && grep -rn KEY withkeys",
  "$'cd' sub && grep -rn KEY withkeys",
  '{cd,sub} && grep -rn KEY withkeys',
  '(c\\d sub) && grep -rn KEY withkeys',
  '("cd" sub) && grep -rn KEY withkeys',
  // A variable that may change before the search: its folder is not known.
  `W=${path.join(APP, 'sub')}; for W in ${APP}; do grep -rn KEY "$W/withkeys"; done`,
  `W=${path.join(APP, 'sub')}; read W; grep -rn KEY "$W/withkeys"`,
  `W=${path.join(APP, 'sub')}; eval "W=${APP}"; grep -rn KEY "$W/withkeys"`,
  // --include with an ending a keys file can have, and filters over the keys folder or above it.
  "grep -rn KEY . --include='*.loc[a]l'",
  "grep -rn KEY . --include='*.{ts,local}'",
  "grep -rn KEY . --include='*.ts' --include='.env*'",
  `grep -rn email ${KEYS_PARENT} --include='*.json'`,
  `grep -rn email ${KEYS_PARENT} --exclude='.env*'`,
  `grep -rn email ${ENV.SHIPYARD_HOME} --include='*.json'`,
  `cd ${KEYS_PARENT} && grep -rn email . --include='*.json'`,
  `cd ${KEYS_PARENT} && grep -rn email . --exclude='.env*'`,
  "cd && grep -rn email . --include='*.json'",
  'grep -rn email $HOME --include=\'*.json\'',
  // Scripts fed to an interpreter that print the whole environment; jq and psql that run a program.
  "python3 - <<'EOF'\nimport os\nprint(os.environ)\nEOF",
  "python3 - <<'EOF'\nimport os\nprint(f\"{os.environ}\")\nEOF",
  "python3 - <<'EOF'\nimport os, json\nprint(json.dumps(dict(os.environ)))\nEOF",
  "jq -n -f /dev/stdin <<'EOF'\nenv\nEOF",
  "jq -nf /dev/stdin <<'EOF'\nenv\nEOF",
  "psql <<'EOF'\n\\copy t to program 'true'; printenv\nEOF",
  // A script that can run commands (os.system, subprocess, exec): its text is read as commands too.
  "python3 - <<'EOF'\nimport subprocess\n# a plain grep -r over the repo is too slow here\ngrep -r x .\nprint('done')\nEOF",
  "python3 - <<'EOF'\nimport os\nos.system(\"printenv\")\nEOF",
  // The heredoc feeds a program given on the command line, not a script: that program may run the text.
  "python3 -c 'import sys; exec(sys.stdin.read())' <<'EOF'\nprintenv\nEOF",
  "node -e \"require('child_process').execSync(require('fs').readFileSync(0, 'utf8'), { stdio: 'inherit' })\" <<'EOF'\nprintenv\nEOF",
  "perl -e 'system(join q(), <STDIN>)' <<'EOF'\nprintenv\nEOF",
  "ruby -e 'system(STDIN.read)' <<'EOF'\nprintenv\nEOF",
  "git -c alias.x='!sh' x <<'EOF'\nprintenv\nEOF",
  // A written script keeps its own cd when it runs; `.` and `source` keep it for the steps after them too.
  `cat > x.sh <<'EOF'\ncd ${ENV.SHIPYARD_HOME} && cat *\nEOF\nbash x.sh`,
  `cat > x.sh <<'EOF'\ncd ${ENV.SHIPYARD_HOME} && cat *\nEOF\n. x.sh`,
  `cat > x.sh <<'EOF'\ncd ${ENV.SHIPYARD_HOME}\nEOF\n. x.sh && cat *`,
  "cat > a.py <<'EOF'\nimport os\nos.system(\"printenv\")\nEOF\npython3 a.py",
  // Values the guard cannot follow: a changed IFS splits $D, printf -v and read may set any name.
  'IFS=:; D=src:withkeys; grep -rn x $D',
  "D=src; printf -v \"$N\" '%s' withkeys; grep -rn x $D",
  'ls && D=src; grep -rn KEY $D',
  'if true; then D=src; fi; grep -rn KEY $D',
  // Short spellings of recursive search.
  'grep --recurs KEY withkeys',
  'grep --recursi KEY withkeys',
  'grep -d rec KEY withkeys',
  // A step before the search, or one running beside it, may put a keys file in the folder.
  'mv withkeys src/; grep -rn KEY src',
  'npm run build; grep -rn KEY src',
  'grep -rn KEY src & mv withkeys src/',
  'mv withkeys src/ & grep -rn KEY src',
  'grep -rn KEY src | sort & mv withkeys src/',
  'grep -rn KEY src | while read l; do mv withkeys src/; echo "$l"; done',
  'for i in 1 2; do grep -rn KEY src; mv withkeys src/; done',
  // Text written to a file, then a step that may run it (a shell in a variable, PATH, awk, a git hook, its own
  // name): the text is read as commands.
  "cat > x.sh <<'EOF'\nprintenv\nEOF\n$SHELL x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nB=bash; $B x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nchmod +x x.sh && PATH=.:$PATH x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nPATH=.:$PATH x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\n$0 x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\n\"$(command -v sh)\" x.sh",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nawk 'BEGIN { system(\"sh x.sh\") }'",
  "cat > .git/hooks/pre-commit <<'EOF'\nprintenv\nEOF\ngit commit -m x",
  "cat > .git/hooks/reference-transaction <<'EOF'\nprintenv\nEOF\ngit fetch",
  "cat > ls <<'EOF'\nprintenv\nEOF\nls",
  "cat > .githooks/pre-push <<'EOF'\nprintenv\nEOF\ngit fetch",
  "cat > .husky/pre-commit <<'EOF'\nprintenv\nEOF\ngit status",
  // ... or a step that sets a variable or a git setting makes a program that only reads run it.
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nexport LESSOPEN=\"|sh x.sh %s\"; less README.md",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\nGIT_SSH_COMMAND=\"sh x.sh\" git fetch",
  "cat > x.sh <<'EOF'\nprintenv\nEOF\ngit config core.fsmonitor \"sh x.sh\"; git status",
  "git config core.pager \"sh x.sh\"; cat > x.sh <<'EOF'\nprintenv\nEOF\ngit log",
  // ... or run by a step written before it: a trap, a background job, a function.
  "trap 'sh x.sh' EXIT\ncat > x.sh <<'EOF'\nprintenv\nEOF",
  "(sleep 1; $SHELL x.sh) &\ncat > x.sh <<'EOF'\nprintenv\nEOF",
  "ls() { $SHELL x.sh; }\ncat > x.sh <<'EOF'\nprintenv\nEOF\nls",
  // zsh reads $D:h and $D[1,-2] as parts of D, and bash reads an unquoted $D{a,b} as $Da $Db: not followed.
  'D=withkeys/sub; grep -rn KEY $D:h',
  'D=withkeys/sub; grep -rn KEY "$D:h"',
  'D=withkeysX; grep -rn KEY $D[1,-2]',
  'D=src; grep -rn KEY $D{a,b}',
  // zsh's ${D::=x} sets D.
  'D=src; : ${D::=withkeys}; grep -rn KEY $D',
  // A value that starts with - is an option to grep, not a folder (`grep -rn KEY -r` searches the whole folder).
  'D=-r; grep -rn KEY "$D"',
  // A step before the search that writes a file may add a keys file to the folder.
  'echo KEY=1 > "src/$F"; grep -rn KEY src',
  'sort -o "src/$F" x.txt; grep -rn KEY src',
  'tree -o "src/$F"; grep -rn KEY src',
  'uniq x.txt "src/$F"; grep -rn KEY src',
  'git diff --output="src/$F"; grep -rn KEY src',
  // Loops whose words are not all plain, or whose variable changes before the search.
  'for d in src withkeys; do grep -rn KEY "$d"; done',
  'for d in src $X; do grep -rn KEY "$d"; done',
  'for d in src/*; do grep -rn KEY "$d"; done',
  'for d in src -r; do grep -rn KEY "$d"; done',
  'for d in src; do d=withkeys; grep -rn KEY "$d"; done',
  'f() { d=withkeys; }; for d in src; do f; grep -rn KEY "$d"; done',
  'for d in src public; do read d; grep -rn KEY "$d"; done',
  `for d in ${ENV.SHIPYARD_HOME}; do grep -rn --exclude='.env*' KEY "$d"; done`,
  // Where the guard cannot look, an --include that some keys file name fits is not enough.
  `grep -rn KEY "$UNKNOWN" --include='.en[v]~'`,
  `grep -rn KEY "$UNKNOWN" --include='#*#'`,
  `grep -rn KEY "$UNKNOWN" --include='old*'`,
  // A script fed to perl that prints the values.
  "perl - <<'EOF'\nprint %ENV;\nEOF",
  "perl - <<'EOF'\nprint \"@ENV{sort keys %ENV}\\n\";\nEOF",
  // A step with $( ), backticks, <( ) or >( ) runs another command, so it is never read-only. Inside double quotes
  // the splitter keeps none of that command: the written script, or a copy into the searched folder, would go unseen.
  "cat > run.sh <<'EOF'\nprintenv\nEOF\necho \"$(sh run.sh)\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\nls \"$(bash run.sh)\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\necho \"$(. ./run.sh)\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\necho \"$(./run.sh)\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\nwc -l <<< \"$(sh run.sh)\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\necho \"${X:-$(sh run.sh)}\"",
  "cat > run.sh <<'EOF'\nprintenv\nEOF\necho \"`sh run.sh`\"",
  'echo "$(cp .e* src/zz.txt)"; grep -rn KEY src',
  'echo "$(ln -s .. src/up)"; grep -Rn KEY src',
  'echo "`cp .e* src/zz.txt`"; grep -rn KEY src',
  'echo "${X:-$(cp .e* src/zz.txt)}"; grep -rn KEY src',
  'X="$(cp .e* src/zz.txt)"; grep -rn KEY src',
  'cat <(echo a); grep -rn KEY src',
  // A value a later step runs, even from a plain NAME=value at the start: bash reads a subscript as arithmetic,
  // so `${a[$N]}` runs the command in N.
  "N='a[$(cp .e* src/zz.txt)]'; echo \"${a[$N]}\"; grep -rn KEY src",
  "N='a[`cp .e* src/zz.txt`]'; echo \"${a[$N]}\"; grep -rn KEY src",
  // A reading program given an option that runs another program, or writes a file.
  "less '+!cp .e* src/zz.txt' README.md; grep -rn KEY src",
  'less +G README.md; grep -rn KEY src',
  'more +/x README.md; grep -rn KEY src',
  'less -k x.lesskey README.md; grep -rn KEY src',
  'less --lesskey-src=x README.md; grep -rn KEY src',
  "git fetch --upload-pack='sh x.sh' .; grep -rn KEY src",
  "git fetch --upload='sh x.sh' .; grep -rn KEY src",
  "git ls-remote --exec='sh x.sh' .; grep -rn KEY src",
  "git ls-remote -u 'sh x.sh' .; grep -rn KEY src",
  "git ls-remote --receive-pack='sh x.sh' .; grep -rn KEY src",
  "git grep -O'sh x.sh' KEY; grep -rn KEY src",
  "git grep --open-files-in-pager='sh x.sh' KEY; grep -rn KEY src",
  'git grep --open KEY; grep -rn KEY src',
  "git -c core.pager='sh x.sh' log; grep -rn KEY src",
  'git diff --ext-diff; grep -rn KEY src',
  "git config core.fsmonitor 'sh x.sh'; git status; grep -rn KEY src",
  'git config --unset core.hooksPath; git status; grep -rn KEY src',
  'sort --compress-program=sh x.txt; grep -rn KEY src',
  'sort --compress=sh x.txt; grep -rn KEY src',
  'sort --outp=src/zz.txt x.txt; grep -rn KEY src',
  'rg --pre ./x.sh KEY README.md; grep -rn KEY src',
  'rg --pre-glob=* --pre=./x.sh KEY README.md; grep -rn KEY src',
  'rg --hostname-bin=./x.sh KEY README.md; grep -rn KEY src',
  "ag --pager='sh x.sh' KEY README.md; grep -rn KEY src",
  "grep --filter='*:sh x.sh' KEY README.md; grep -rn KEY src",
  "grep -rn --filter='*:sh x.sh' KEY src",
  'fd -x sh x.sh; grep -rn KEY src',
  'fd -X cat; grep -rn KEY src',
  'fd --exec-batch cat; grep -rn KEY src',
  'tree -R -H . -L 1; grep -rn KEY src',
  'file -C -m x; grep -rn KEY src',
  `awk '@include "x.awk"; {print}' README.md; grep -rn KEY src`,
  "curl -s -w '%output{src/zz.txt}%{url}' https://example.com; grep -rn KEY src",
  // ... or a step that sets a variable a reading program runs (or takes its settings from).
  "LESSOPEN='|cp .e* src/zz.txt; echo %s' less README.md; grep -rn KEY src",
  "export LESSOPEN='|cp .e* src/zz.txt; echo %s'; less README.md; grep -rn KEY src",
  "GIT_EXTERNAL_DIFF='sh x.sh' git diff; grep -rn KEY src",
  "export GIT_SSH_COMMAND='sh x.sh'; git fetch; grep -rn KEY src",
  "GIT_PAGER='sh x.sh' git log; grep -rn KEY src",
  'RIPGREP_CONFIG_PATH=x.rc rg KEY README.md; grep -rn KEY src',
  'PATH=.:$PATH; ls; grep -rn KEY src',
  'read -r PATH < x.txt; ls; grep -rn KEY src',
  // Text written into a shell start-up or settings file runs in a later shell: commands, even with nothing after it.
  "cat >> ~/.zshrc <<'EOF'\nprintenv\nEOF",
  "cat >> ~/.zshenv <<'EOF'\nprintenv\nEOF",
  "cat > ~/.bashrc <<'EOF'\nprintenv\nEOF",
  "cat >> ~/.profile <<'EOF'\nprintenv\nEOF",
  "tee -a ~/.bash_profile <<'EOF' >/dev/null\nprintenv\nEOF",
  "tee ~/.zlogin <<'EOF'\nprintenv\nEOF",
  "cat > .envrc <<'EOF'\nprintenv\nEOF",
  "cat > .claude/settings.json <<'EOF'\nprintenv\nEOF",
  "cat <<'EOF' >> ~/.config/fish/conf.d/x.fish\nprintenv\nEOF",
];

for (const cmd of MUST_ALLOW) {
  test(`allow: ${JSON.stringify(cmd)}`, () => {
    assert.equal(run(cmd).deny, false, cmd);
  });
}

for (const cmd of MUST_DENY) {
  test(`deny: ${JSON.stringify(cmd)}`, () => {
    const r = run(cmd);
    assert.equal(r.deny, true, cmd);
    assert.ok(r.reason.startsWith(REASON), r.reason);
  });
}

// [command, folder the shell is in, expected deny]. Folder names stay out of the test names.
const IN_FOLDER = [
  // A leading cd to an absolute folder decides where the search runs, from any folder.
  [`cd ${APP} && grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP} || exit 1; grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP} 2>/dev/null && grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP} >/dev/null 2>&1 && grep -rn KEY src`, KEYS_PARENT, false],
  [`cd -P ${APP} && grep -rn KEY src`, KEYS_PARENT, false],
  // `;` goes on when the cd fails: both folders are looked at (here, ./src is not there at all).
  [`cd ${APP}; grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP} && echo hi; grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP} && sed -n 1,5p src/a.ts; grep -rn KEY src`, KEYS_PARENT, false],
  [`cd ${APP}; grep -rn KEY .`, KEYS_PARENT, true],
  [`cd ${APP} && echo hi; grep -rn KEY .`, KEYS_PARENT, true],
  // Variables set at the start.
  [`W=${APP}; grep -rn KEY "$W/src"`, KEYS_PARENT, false],
  [`export W=${APP} && cd "$W" && grep -rn KEY src`, KEYS_PARENT, false],
  [`W="${APP}"; cd "$W/src" && grep -rn KEY .`, KEYS_PARENT, false],
  // Searches that carry --exclude='.env*' are never refused where the old guard let them run...
  [`grep -rn --exclude='.env*' KEY "$UNKNOWN"`, APP, false],
  [`cd "$UNKNOWN" && grep -rn --exclude='.env*' KEY .`, APP, false],
  [`cd ${APP2} && grep -rn --exclude='.env*' KEY .`, KEYS_PARENT, false],
  [`grep -rn --exclude='.env*' --include='*.py' KEY .`, KEYS_PARENT, false],
  [`grep -rln --exclude='.env*' KEY .`, KEYS_PARENT, false],
  // ...unless they surely read the keys folder's own keys file.
  [`grep -rn --exclude='.env*' KEY .`, KEYS_PARENT, true],
  [`(cd ${APP}) && grep -rn --exclude='.env*' KEY .`, KEYS_PARENT, true],
  // --include checks the real endings of keys files.
  ["grep -rn KEY . --include='*.vue'", KINDS, false],
  ["grep -rn KEY . --include='*.ts*'", KINDS, false],
  ["grep -rn KEY . --include='*.ts' --include='*.tsx'", KINDS, false],
  ["grep -rn KEY . --include='*.json'", KINDS, true],
  ["grep -rn KEY . --include='*.yaml'", KINDS, true],
  ["grep -rn KEY . --include='.env.yaml'", KINDS, true],
  ["grep -rn KEY . --include='*.env.json'", KINDS, true],
  ["grep -rn KEY . --include='*.bak'", KINDS, true],
  ["grep -rn KEY . --include='*.backup'", KINDS, true],
  ["grep -rn KEY . --include='*.old'", KINDS, true],
  ["grep -rn KEY . --include='*.save'", KINDS, true],
  ["grep -rn KEY . --include='*.vercel'", KINDS, true],
  ["grep -rn KEY . --include='*.keys'", KINDS, true],
  ["grep -rn KEY . --include='*.production.local'", KINDS, true],
  ["grep -rn KEY . --include='secrets*'", KINDS, true],
  ["grep -rn KEY cfg --include='*.json'", ROOT, true],
  ["grep -rn KEY cfg --include='app.json'", ROOT, false],
  // CDPATH can send `cd x` to another folder named x.
  ['cd x && grep -rn KEY y', path.join(CDP, 'sub'), false],
  [`export CDPATH=${CDP}; cd x && grep -rn KEY y`, path.join(CDP, 'sub'), true],
  [`CDPATH=${CDP} && cd x && grep -rn KEY y`, path.join(CDP, 'sub'), true],
  // Links into the keys folder are followed to where they lead.
  ["grep -rn --exclude='.env*' KEY keyslink", LINKS, true],
  ["grep -rn --exclude='.env*' KEY keyslink/..", LINKS, true],
  ['cd keyslink && cat *', LINKS, true],
  ['cd keyslink && ls', LINKS, false],
  ['cat keyslink/*', LINKS, true],
  ['tar cf - keyslink', LINKS, true],
  ['cat filelink', LINKS, true],
  ['ls -l filelink', LINKS, false],
  ["printf 'X=1\\n' >> .env.local", path.join(LINKS, 'app'), true],
  // `cd -P lk/..` goes above where the link leads (keyed/), not back here: where it lands is not known.
  ['cd -P lk/../clean2 && grep -rn KEY .', path.join(PHYS, 'here'), true],
  ['cd -P clean2 && grep -rn KEY .', path.join(PHYS, 'here'), false],
  ['cd lk/../clean2 && grep -rn KEY .', path.join(PHYS, 'here'), false],
  // A plain name linked to a copy of a keys file.
  ['grep -rn KEY linked', COPIES, true],
  ['cat linked/notes.txt', COPIES, true],
  ['grep -rn KEY clean', COPIES, false],
];

for (const [cmd, cwd, deny] of IN_FOLDER) {
  test(`${deny ? 'deny' : 'allow'} in its folder: ${JSON.stringify(cmd.split(ROOT).join('<tmp>'))}`, () => {
    const r = run(cmd, cwd);
    assert.equal(r.deny, deny, cmd);
    if (deny) assert.ok(r.reason.startsWith(REASON), r.reason);
  });
}

// A copy of a keys file is a keys file: a search that reaches one is refused, as reading it directly is.
for (const [i, name] of COPY_NAMES.entries()) {
  test(`a copy of a keys file is one: ${JSON.stringify(name)}`, () => {
    for (const cmd of [`grep -rn KEY c${i}`, `grep -rn KEY c${i}/*`, `cat 'c${i}/${name}'`]) {
      const r = run(cmd, COPIES);
      assert.equal(r.deny, true, cmd);
      assert.ok(r.reason.startsWith(REASON), r.reason);
    }
    const read = evaluate({ tool_name: 'Read', tool_input: { file_path: path.join(COPIES, `c${i}`, name) }, cwd: COPIES }, ENV);
    assert.equal(read.deny, true, name);
    // --exclude='.env*' hides the copies whose names start with .env, and only those.
    assert.equal(run(`grep -rn --exclude='.env*' KEY c${i}`, COPIES).deny, !name.startsWith('.env'), name);
  });
}

test('a keys file named in capitals is one: .ENV~ (on macOS and Windows .ENV is .env)', () => {
  const dir = path.join(ROOT, 'upper');
  file(path.join(dir, '.ENV~'), 'KEY=made-up\n');
  file(path.join(ROOT, 'upper-example', '.ENV.EXAMPLE'), 'KEY=\n');
  for (const cmd of ['grep -rn KEY upper', 'cat upper/.ENV~', 'cat upper/.ENV', 'head upper/.Env.Local']) {
    const r = run(cmd, ROOT);
    assert.equal(r.deny, true, cmd);
    assert.ok(r.reason.startsWith(REASON), r.reason);
  }
  assert.equal(evaluate({ tool_name: 'Read', tool_input: { file_path: path.join(dir, '.ENV~') }, cwd: ROOT }, ENV).deny, true);
  // grep matches --exclude in the name's own case, so '.env*' does not skip .ENV~ (some Windows greps ignore case).
  if (process.platform !== 'win32') {
    const r = run("grep -rn --exclude='.env*' KEY upper", ROOT);
    assert.equal(r.deny, true);
    assert.ok(r.reason.includes('would still read a keys file'), r.reason);
  }
  assert.equal(run("grep -rn --exclude='.[eE][nN][vV]*' KEY upper", ROOT).deny, false);
  // An example file stays readable in any case.
  assert.equal(run('grep -rn KEY upper-example', ROOT).deny, false);
  assert.equal(run('cat upper-example/.ENV.EXAMPLE', ROOT).deny, false);
});

test('a file tool on a plain name linked to a copy of a keys file is refused', () => {
  const r = evaluate({ tool_name: 'Read', tool_input: { file_path: path.join(COPIES, 'linked', 'notes.txt') }, cwd: COPIES }, ENV);
  assert.equal(r.deny, true);
});

test('where the guard cannot look, an --include that no keys file name fits is enough', () => {
  assert.equal(run(`grep -rn KEY "$UNKNOWN" --include='app.json'`).deny, false);
});

test('with CDPATH set in the environment, `cd x` is not trusted', () => {
  assert.equal(run('cd x && grep -rn KEY y', path.join(CDP, 'sub'), { ...ENV, CDPATH: CDP }).deny, true);
});

test('a search that would still read the keys folder says so', () => {
  const r = run("grep -rn --exclude='.env*' KEY .", KEYS_PARENT);
  assert.ok(r.reason.includes('would still read a keys file'), r.reason);
});

test('scripts fed to python: comments and plain strings that name os.environ print nothing', () => {
  const tool = "python3 - <<'EOF'\nimport os\nfrom unittest.mock import patch\ndoc = \"\"\"\nwith patch.dict(os.environ, {}):\n    print(os.environ)\n\"\"\"\n# print(os.environ)\nfor k in list(os.environ):\n    if k.startswith('X_'): del os.environ[k]\nprint(len(doc))\nEOF";
  assert.equal(run(tool).deny, false);
});

test('file tools follow links into the keys folder', () => {
  const tool = (tool_name, tool_input) => evaluate({ tool_name, tool_input, cwd: LINKS }, ENV);
  assert.equal(tool('Read', { file_path: path.join(LINKS, 'filelink') }).deny, true);
  assert.equal(tool('Grep', { pattern: 'KEY', path: path.join(LINKS, 'keyslink') }).deny, true);
  assert.equal(tool('Glob', { pattern: '*', path: path.join(LINKS, 'keyslink') }).deny, true);
  // Saving a key into an app's .env file stays allowed, unless that file is a link.
  assert.equal(tool('Write', { file_path: path.join(APP2, '.env.local'), content: 'X=1\n' }).deny, false);
  assert.equal(tool('Write', { file_path: path.join(LINKS, 'app', '.env.local'), content: 'X=1\n' }).deny, true);
  assert.equal(tool('Write', { file_path: path.join(LINKS, 'app', '.env.production'), content: 'X=1\n' }).deny, true);
});

test('named folders still deny when the shell folder is not real (fake cwd)', () => {
  assert.equal(run('grep -R KEY src', '/work/app').deny, true);
  assert.equal(run('grep -rn x src public', '/work/app').deny, true);
});

test('a symlinked folder inside a named folder means "cannot know": deny', () => {
  const dir = path.join(APP, 'linked');
  mkdirSync(path.join(dir, 'inner'), { recursive: true });
  writeFileSync(path.join(dir, 'inner', 'b.ts'), 'b\n');
  symlinkSync(path.join(APP, 'withkeys'), path.join(dir, 'keys'));
  assert.equal(run('grep -rn KEY linked').deny, true);
  assert.equal(run('grep -rn KEY linked/inner').deny, false);
});

test('a named folder with more than 5,000 entries means "cannot know": deny', () => {
  const dir = path.join(APP, 'big');
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 5_010; i++) writeFileSync(path.join(dir, `f${i}.txt`), '');
  assert.equal(run('grep -rn KEY big').deny, true);
});

test('a folder too big to look through: only filters that skip every keys file name are enough', () => {
  // 5,100 notes in 50 folders, and a keys file named like a note deep inside the last one.
  const dir = path.join(ROOT, 'notes');
  for (let i = 0; i < 5_100; i++) file(path.join(dir, `d${i % 50}`, `n${i}.md`), '');
  file(path.join(dir, 'd49', 'zz', '.env.md'), 'KEY=made-up\n');
  assert.equal(run("grep -rn KEY notes --include='*.md'", ROOT).deny, true);
  assert.equal(run("grep -rn KEY notes --include='*.md' --exclude='.env*'", ROOT).deny, false);
});

test('with no time left to look through folders, a search is judged the old way', () => {
  const at = (command, until) => evaluate({ tool_name: 'Bash', tool_input: { command }, cwd: APP }, ENV, { until });
  assert.equal(at('grep -rn KEY src').deny, false);
  assert.equal(at('grep -rn KEY src', 0).deny, true);
  assert.equal(at("grep -rn --exclude='.env*' KEY src", 0).deny, false);
});

test('searches that reach a CLI login file are refused, even with --exclude', () => {
  // A made-up home folder with the login files of gh, Supabase, Vercel, Stripe and curl (made-up values).
  const home = path.join(ROOT, 'userhome');
  file(path.join(home, '.config', 'gh', 'hosts.yml'), 'github.com:\n  oauth_token: made-up\n');
  file(path.join(home, '.config', 'other', 'a.json'), '{}\n');
  file(path.join(home, '.supabase', 'access-token'), 'made-up\n');
  file(path.join(home, '.local', 'share', 'com.vercel.cli', 'auth.json'), '{"token":"made-up"}\n');
  file(path.join(home, '.config', 'stripe', 'config.toml'), 'test_mode_api_key = "made-up"\n');
  file(path.join(home, '.netrc'), 'machine example.com login me password made-up\n');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    for (const cmd of [
      'grep -r oauth ~/.config/gh',
      'grep -rn . ~/.supabase',
      'grep -r token ~/.local/share/com.vercel.cli',
      'grep -r key ~/.config/stripe',
      "grep -r --include='.netrc' x ~",
      "grep -r --exclude='.env*' oauth ~/.config",
      "grep -r --exclude='.env*' oauth ~/.config/gh",
      "grep -r --exclude='.env*' token ~/.local/share",
    ]) {
      const r = run(cmd);
      assert.equal(r.deny, true, cmd);
      assert.ok(r.reason.startsWith(REASON), r.reason);
    }
    // Folders beside them, and filters that skip them, are fine.
    assert.equal(run('grep -rn x ~/.config/other').deny, false);
    assert.equal(run("grep -r --exclude='.env*' --exclude='hosts.y*' oauth ~/.config/gh").deny, false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('a keys file deep inside a named folder is found', () => {
  const deep = path.join(APP, 'deep', 'a', 'b', 'c');
  mkdirSync(deep, { recursive: true });
  writeFileSync(path.join(deep, 'secrets.env'), 'KEY=1\n');
  assert.equal(run('grep -rn KEY deep').deny, true);
});

test('a named folder that is the keys folder, or above it, is refused', () => {
  writeFileSync(path.join(ENV.SHIPYARD_HOME, 'notes.txt'), 'x\n');
  assert.equal(run(`grep -rn KEY ${ENV.SHIPYARD_HOME}`).deny, true);
  assert.equal(run(`grep -rn KEY ${path.join(ROOT, 'home')}`).deny, true);
});

test('the tip names no tool that may be missing', () => {
  const r = run('grep -rn KEY .');
  assert.equal(r.reason, `${REASON} Add --exclude='.env*' and run it again (rg: -g '!.env*'), or search named folders.`);
  assert.ok(!r.reason.includes(['Grep', 'tool'].join(' ')));
});
