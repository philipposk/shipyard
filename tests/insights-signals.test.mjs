// The insights signals: what each built-in catches (and does not), and how private signals are checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUILTIN_SIGNALS, matchMessage, parsePrivateSignals, toolResultNeedles, USER_MAX, isRelease, isLiveCheck, shouting } from '../scripts/lib/insights-signals.mjs';

const ids = (text, role, opts) => matchMessage(text, role, BUILTIN_SIGNALS, opts);

test('built-in ids are unique, lowercase, and every signal has a label and patterns', () => {
  const all = BUILTIN_SIGNALS.map((s) => s.id);
  assert.equal(new Set(all).size, all.length);
  for (const s of BUILTIN_SIGNALS) {
    assert.match(s.id, /^[a-z][a-z0-9_]+$/);
    assert.ok(s.label.length > 10, s.id);
    if (s.kind !== 'release') assert.ok(s.patterns.length > 0, s.id);
    if ([].concat(s.role).includes('tool_result')) assert.ok(s.needles?.length, `${s.id} needs needles so a run stays fast`);
  }
});

test('the person: corrections, still broken, stop asking, too long, restarts', () => {
  assert.deepEqual(ids("no, that's not what i asked for", 'user'), ['correction']);
  assert.deepEqual(ids('wrong repo, the backend one', 'user'), ['correction']);
  assert.deepEqual(ids('still not working after the deploy', 'user'), ['still_broken']);
  assert.deepEqual(ids('same error as before', 'user'), ['still_broken']);
  assert.deepEqual(ids('login button doesnt work', 'user'), ['still_broken']);
  assert.deepEqual(ids("it's not working, the page is blank", 'user'), ['still_broken']);
  assert.deepEqual(ids('you have access, just do it', 'user'), ['stop_asking']);
  assert.deepEqual(ids('way too long, make it shorter', 'user'), ['too_long']);
  assert.deepEqual(ids('continue', 'user'), ['resume_chore']);
  assert.deepEqual(ids('you stopped halfway', 'user'), ['resume_chore']);
});

test('corrections the way people type them: a bare "no, ...", "nooo", "i meant", "why did you"', () => {
  for (const t of ['no, keep it as two steps', 'no u do the click test first', 'nooo not like that', 'i meant the other file', 'like i said, the blue one', 'why did you delete that?', 'i told you not to push', 'wrong branch', 'not that one'])
    assert.ok(ids(t, 'user').includes('correction'), t);
  for (const t of ['no', 'no.', 'no need to ship it on its own', 'no worries', 'no thanks', 'no my bad, it works', 'nobody uses that page', 'what i said earlier still stands']) assert.deepEqual(ids(t, 'user'), [], t);
});

test('frustration: shouting, "wtf" and "why are you so slow", but not names in capitals or one person\'s slang', () => {
  for (const t of ['YOU KEEP BREAKING THE BUILD', 'wtf is this', 'why are you so slow today', 'what does this mean?????', 'you are lying to me', 'you keep forgetting the tests']) assert.ok(ids(t, 'user').includes('frustration'), t);
  for (const t of ['set RESEND_FROM and NEXT_PUBLIC_SITE_URL for me', 'add the API to the README', 'bro thanks, perfect', 'OK']) assert.deepEqual(ids(t, 'user'), [], t);
  // Slang is personal: the built-ins leave it to a private signal (the example in references/signals.md).
  for (const t of ['bro nothing works', 'broooo it failed again', 'u r lying']) assert.ok(!ids(t, 'user').includes('frustration'), t);
  assert.equal(shouting('USE THE KEY I GAVE YOU'), true);
  assert.equal(shouting('HANDOFF_TEST.md (see notes)'), false);
});

test('releases and live checks are actions, not words', () => {
  assert.ok(isRelease('Bash', { command: 'gh pr merge 12 --squash' }));
  assert.ok(isRelease('Bash', { command: 'git push origin main' }));
  assert.ok(isRelease('Bash', { command: 'npx vercel deploy --prod' }));
  assert.ok(isRelease('mcp__db__deploy_edge_function', {}));
  assert.ok(!isRelease('Bash', { command: 'git push origin feat/booking' }));
  for (const b of ['feature/main-menu', 'fix/prod-bug', 'feat/main', 'main-menu', 'main:preview']) assert.ok(!isRelease('Bash', { command: `git push origin ${b}` }), b);
  for (const b of ['HEAD:main', 'HEAD:refs/heads/main', '+main', 'main && echo ok', 'main; ls']) assert.ok(isRelease('Bash', { command: `git push origin ${b}` }), b);
  assert.ok(!isRelease('mcp__host__list_deployments', {}));
  assert.ok(!isRelease('Bash', { command: 'git commit -m "run gh pr merge after review"' }), 'quoted text is not run');
  assert.ok(!isRelease('Bash', { command: "cat > notes.md <<'EOF'\nthen vercel --prod\nEOF" }), 'a here-document is not run');
  assert.ok(isRelease('Bash', { command: 'cd "/home/jane/apps/salon" && gh pr merge 3 --squash' }));
  assert.ok(isLiveCheck('Bash', { command: 'curl -s "https://salon.example.com/api/health"' }));
  assert.ok(isLiveCheck('Bash', { command: 'curl -sI https://salon.example.com' }));
  assert.ok(isLiveCheck('mcp__browser__navigate', { url: 'https://salon.example.com' }));
  assert.ok(!isLiveCheck('Bash', { command: 'curl http://localhost:3000' }));
  assert.ok(!isLiveCheck('mcp__browser__navigate', { url: 'http://localhost:5173' }));
  assert.deepEqual(ids("Merged, but I haven't tested it live yet.", 'assistant'), [], 'words alone never count: silence must not look better');
});

test('ordinary messages match nothing', () => {
  for (const t of ['add a dark mode toggle to settings', 'continue with the plan and then deploy it', 'looks good, merge it', 'what does this error mean?', 'the list is long']) {
    assert.deepEqual(ids(t, 'user'), [], t);
  }
  assert.deepEqual(ids('Deployed and checked live: the page loads.', 'assistant'), []);
});

test('a role only matches its own signals', () => {
  assert.deepEqual(ids('still not working', 'assistant'), []);
  assert.deepEqual(ids('Shipyard keeps your keys out of the chat.', 'user'), []);
  assert.deepEqual(ids('PreToolUse:Bash hook error: Shipyard keeps your keys out of the chat. Use the Shipyard scripts.', 'tool_result'), ['guard_block']);
  assert.deepEqual(ids('Permission for this action was denied by the Claude Code auto mode classifier. Reason: x', 'tool_result'), ['permission_stall']);
  assert.deepEqual(ids("The user doesn't want to proceed with this tool use.", 'tool_result'), ['rejected_action']);
  assert.deepEqual(ids('Error: No such tool available: bash', 'tool_result'), ['missing_tool']);
  assert.deepEqual(ids('The Gmail connector is not available in this session, so I drafted it here.', 'assistant'), ['missing_tool']);
});

test('long "person" turns (briefs, pasted logs, script prompts) are not matched', () => {
  assert.deepEqual(ids(`still not working ${'x'.repeat(USER_MAX)}`, 'user'), []);
});

const draft = {
  version: 1,
  signals: [
    { id: 'draft_correction', label: 'Corrects a drafted message', role: 'user', patterns: ['sounds (like )?(an? )?AI', 'make it shorter'], requires_previous_assistant: ['^>', '\\bdraft\\b'] },
    { id: 'click_chore', label: 'Hands over manual steps', role: 'assistant', patterns: ['^\\**Your part:?\\**:?\\s*$'], requires_following_list: true },
  ],
};

test('private signals load, and their extra conditions apply', () => {
  const { signals, problems } = parsePrivateSignals(draft);
  assert.deepEqual(problems, []);
  assert.deepEqual(signals.map((s) => s.id), ['draft_correction', 'click_chore']);
  assert.ok(signals.every((s) => s.private));
  const all = [...BUILTIN_SIGNALS, ...signals];
  assert.deepEqual(matchMessage('this sounds like AI', 'user', all, { previousAssistant: 'Here is the draft:\n> Hi Tom' }), ['draft_correction']);
  assert.deepEqual(matchMessage('this sounds like AI', 'user', all, { previousAssistant: 'The tests pass.' }), [], 'not after a draft');
  assert.deepEqual(matchMessage('Done.\n\n**Your part:**\n- open the dashboard\n- click save', 'assistant', all), ['click_chore']);
  assert.deepEqual(matchMessage('**Your part:**\nnothing, it is all done', 'assistant', all), [], 'no list after it');
});

test('a broken private signal is refused with a plain reason, the good ones still load', () => {
  const { signals, problems } = parsePrivateSignals({
    signals: [
      { id: 'guard_block', role: 'user', patterns: ['x'] },
      { id: 'Bad Id', role: 'user', patterns: ['x'] },
      { id: 'bad_role', role: 'system', patterns: ['x'] },
      { id: 'bad_regex', role: 'user', patterns: ['(unclosed'] },
      { id: 'no_patterns', role: 'user', patterns: [] },
      { id: 'fine_one', role: 'user', patterns: ['hello there'] },
      { id: 'fine_one', role: 'user', patterns: ['again'] },
    ],
  });
  assert.deepEqual(signals.map((s) => s.id), ['fine_one']);
  assert.equal(problems.length, 6);
  assert.match(problems.join('\n'), /built-in/);
  assert.match(problems.join('\n'), /not valid/);
  assert.match(problems.join('\n'), /used twice/);
  assert.deepEqual(parsePrivateSignals({}).problems, ['the file has no "signals" list']);
});

test('tool result needles: the built-ins have them; a private tool signal without needles means "parse every result"', () => {
  const needles = toolResultNeedles(BUILTIN_SIGNALS);
  assert.ok(needles.includes('Shipyard keeps your keys out of the chat'));
  const { signals } = parsePrivateSignals({ signals: [{ id: 'my_tool', role: 'tool_result', patterns: ['timed out'] }] });
  assert.equal(toolResultNeedles([...BUILTIN_SIGNALS, ...signals]), null);
});

test('the private signals example in references/signals.md loads and catches the slang the built-ins leave out', () => {
  const md = readFileSync(new URL('../skills/insights/references/signals.md', import.meta.url), 'utf8');
  const json = JSON.parse(md.match(/```json\n([\s\S]*?)\n```/)[1]);
  const { signals, problems } = parsePrivateSignals(json);
  assert.deepEqual(problems, []);
  assert.deepEqual(signals.map((x) => x.id), ['draft_correction', 'my_frustration', 'click_chore']);
  const mine = (t) => matchMessage(t, 'user', signals);
  for (const t of ['bro nothing works', 'broooo it failed again', 'its not working bro ...', 'u r lying']) assert.deepEqual(mine(t), ['my_frustration'], t);
  assert.deepEqual(mine('bro thanks, perfect'), []);
});
