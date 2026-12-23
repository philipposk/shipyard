# Changelog

Release notes, newest first. Moved out of README.md on 8 Nov 2026; add a new section per release.

## What changed in 0.12.0

- New `insights` skill: counts what keeps going wrong in your Claude Code chats (on your computer, numbers only unless you ask for samples), proposes at most 3 fixes and later says whether each one helped.
- New `prior-art` skill: before building a tool or a skill, looks on GitHub for projects that already do it and answers Adopt, Extend, Compose or Build.
- New `live-check.mjs` proves a change is really live (the page, the new text, the commit). `ops` has a release guide built on it. New `key-push.mjs` sends a named key to Vercel or GitHub, and shows where a key is, never its value.
- The habits that `setup` offers now sit between two marker lines, so running setup again updates them in place. Three new ones: do what was asked, do not stop the whole job at one block, say "live" only after seeing it live.
- Deploy only uses addresses Vercel confirms, checks that the address really shows your app, and never takes over another project with the same name. Two apps in one shared Supabase project can no longer end up in the same place.
- Verify now proves privacy on the live database, opens every API route signed out, looks for keys in the browser files, signs in through the real form and checks that the live site runs this commit. A check that could not run counts as not tested, never as safe. Deliberate exceptions go in the app's `.shipyard-verify.json` with a reason.
- Key guard: everyday work passes (`grep -rn x src/`, `cp .env.example .env.local`, a commit message that names `.env.local`, `node --env-file=.env.local`, `vercel env pull .env.local`, `source .env.local && npm run x`), because searches are judged by the files really in the folder. More accidents are caught (`find -exec cat`, `bash -c env`, `sudo env`, `docker compose config`, `echo $OPENAI_API_KEY`, `~/.npmrc`, `~/.aws/credentials`, `.dev.vars`). A refusal names the command that works.
- Key guard, after a second review: `git diff --stat -p`, `git diff -b`, a `cd` inside brackets, `grep -R` through a linked folder and `find -not -name '.env*'` over your home folder no longer slip past. Cursor now also gets the step that keeps a written `.env` file out of git.
- Saving keys: two scripts can never save over each other (the second one waits, or says so), a value that runs over several lines stays whole, and `env-set --list` never shows a piece of a key. A key that a service refuses with 403 is reported as refused, unless only a permission is missing.
- `env-set.mjs --list` shows which names an app's `.env.local` holds, never the values.
- Keys written in a subfolder are kept out of git too, and you are told when git already holds the file.
- New Google Gemini keys (`AQ.`) are accepted. A key with limited permissions is no longer called wrong.
- Two scripts saving at the same moment no longer undo each other. A VAT number stays text. A damaged settings file is reported and kept. A stuck program is stopped together with what it started.
- Payments: test and live customers no longer mix, a second checkout cannot start a second subscription, withdrawing within 14 days refunds by itself, and deleting an account cancels its plan first. A database that does not answer is an error, not "no plan". Existing apps need the new `billing_modes.sql` migration together with the new files.
- Stripe setup refuses a publishable key that is not one before sending anything, and makes the new webhook before it deletes the old one.
- Legal pages know 13 more services (AI models, voices, web search), say which keys they do not recognise, keep your earlier answers, and include a withdrawal form.
- Domains: `www` is added as a redirect, a domain used by another project or showing another app is never switched over, and `.co.uk` style addresses get the right DNS lines.
- New apps, sign-up: with checked emails on, people choose their password after opening the emailed link, so whoever typed the address first never holds a password to it. Switching to checked emails also resets the accounts made before (their data stays). A slow answer no longer leaves an address that can neither sign up nor sign in.
- New apps, data: length limits in the database, a request limit that every server shares, deletion of uploaded files with the account, and tests that catch a table or bucket account deletion would miss. Shared data and triggers on the app's own tables now pass the tests.
- New apps: `/api/health` notices a missing table, private pages check the login themselves, and links with a query survive signing in.
- New apps, pages: a failed read can no longer empty a profile or say "No items yet", crashed pages offer a way back, "Get started" opens the sign-up form, privacy and terms are linked from every menu, public page and the sign-up form, and each public page has its own title and share card.
- New apps, looks: Tailwind classes now win over the ready-made ones, links and field outlines are dark enough in every look, public pages use the whole width on a computer, and the app gets its own icon and share picture (verify fails while the starter letter is there).
- Newsletter: who got each update is saved, so nobody is mailed twice, and a send stopped by a daily limit goes on with "Continue". A tick counts only from an address that was really checked, and the footer carries your postal address. Existing apps need the new `newsletter_deliveries` migration.
- Error log: crashes on the server are saved with their real cause, "Try again" really tries again, and strangers' reports can no longer bury yours.
- Backups can be restored: new `scripts/backup-restore.mjs` loads one into an empty project, accounts included, and shows the numbers first with `--dry-run`. Backups now hold the sign-in list (`--no-auth` leaves it out) and keep large numbers exact.
- **Update an app you already have:** new `scripts/update-app.mjs` brings the newer files of the template and the add-ons into an app made with an older Shipyard. Files you never changed are replaced, changed ones are combined with yours, and where both changed the same lines yours stays and the combination waits for you. `--dry-run` shows it first. Shipyard now says when an app is behind.
- Updating an app also adds the new scripts to `package.json`, brings the faster database rules as a new file, and never touches the look described in `DESIGN.md`.
- New apps: "Forgot password" works with the emails Supabase sends when the app has no email service of its own yet. The checks also run on `main` after a merge, and name packages with a known security hole.
- Phone app: signing in with Google no longer reloads forever, the "offline" page blames the connection only when there is none, the iOS privacy file names what the app keeps, and no prices are shown inside it (the stores refuse that). Store check now fails, instead of only warning, until you decide on Apple's rules for Google sign-in and paid plans. Capacitor 9, which needs Node 24.
- Desktop app: the Mac app is signed again after it is built (without that it does not open on Apple silicon), and the release job starts it once to prove it. Electron 45, and a reminder when it falls behind.
- A script piped into `head` no longer crashes.
- Automatic checks: a health check that stopped running or was switched off is reported, and updates wait 7 days (14 for big ones). An update that adds an install script waits for you.
- Looks: a look you pick is applied as pictured, its menu included, and the script says when the menu changed. A file you changed by hand is kept aside before a new look replaces it, and your own notes in `DESIGN.md` stay. Error messages and main text are now checked for readability too, and `--fix` repairs them.
- `theme-picker` is now part of `look-packs`, and its colours use the names your app really has. "Too dark" or "too purple" goes to `design`.
- Logo: the review sheet draws every size right (small ones were cut off), and a drawing may only hold shapes. The share picture no longer cuts the tails of letters.
- Look from a website: cookie notices no longer decide the colour, a page that never stops is given up in time, and unknown sites open with the browser's own protection on.
- Video: a second video no longer replaces the first, each has its own captions, and a render without internet says so instead of blaming memory.
- Ideas: an idea saved while others are being sent is kept, and none is filed twice.
- Sketches warn when something does not fit, and moving sketches are sharp.
- `stickman-shorts`: more owner rules (17-18 Dec): free picture and clip routes and no bought credits, frame-check every AI clip, upbeat intro songs with loop stings, no digital silence between voice pieces, cutting the teaser off old videos with a 3-part check, one queue for a shared free voice quota, check your own fixes, long jobs as background agents.
- `stickman-shorts`: new "owner's standing rules" section (one playable link instead of instructions, looping shorts with no next-episode teaser, native second-language take, one voice per character, physics, samples first, keep every version). Steps 2 and 9 follow it.
- `stickman-shorts`: new `references/social-research.md` on finding topics and studying formats read-only with yt-dlp, Agent-Reach and Apify actors: install, working commands, which sites need a login, and what each costs.
- Setup follows today's Supabase and Stripe pages: which button makes a Supabase token Shipyard can use, sandboxes instead of the old test switch, and a live Stripe key that is shown only once. A refused Supabase token now says which permission is missing.
- A first version can be made and looked at on your own computer before you have any account: the public pages open without a database.
- A new database goes near your country, and the app's server is placed next to it by itself.
- `verify` writes the publishing checklist from what it measured (`.shipyard/publication.md`), so nobody fills in a "passed" from memory. The long rules are read only at launch.
- `new-app` keeps the menu you asked for when it applies your default look, asks once per piece of work before saving to GitHub, and reads the lessons of your earlier apps.
- `profile.mjs set owner.languages en,el` saves a list, and a setting that does not exist is refused.
- AI crawlers are let in by default everywhere; the advice no longer contradicts itself.
- The rules file inside every app is shorter: sign-up, account deletion, legal pages and add-ons moved to `docs/LAUNCH-RULES.md`. `next dev` no longer writes its own block into it.

## What changed in 0.11.0

- New `stickman-shorts` skill: one fact-checked vertical 3D stickman short per run, in English and a second language, from topic to MP4 (research, fact-check before any voice cost, ElevenLabs or free Kokoro voices with word timings, timeline-driven Remotion and three.js scenes, sound mix at -14 LUFS, stills and contact sheet checks, render). `references/video-tools.md` covers ten outside video tools and skills: when each one earns its place and how to install only the one you need, pinned and recorded, instead of the whole list.

## What changed in 0.10.4

- Tests pass on Windows: messages from `verify` show paths with `/` on every system, and the tests no longer expect `/` in paths or Unix line ends from git.
- Windows: the key guard reads a quoted path like `"C:\Users\me\shipyard/scripts/x.mjs"` as bash does, so Shipyard's own scripts are no longer refused there. Saving the profile or a key retries for a moment when Windows briefly holds the file, instead of failing.

## What changed in 0.10.3

Fixes from a full review of 0.10.0.

- Releases happen on their own: every merge to `main` that bumps the version runs both test suites, then creates the tag `v<version>` and the GitHub release, which is what the update notice reads. Before this, nothing had been tagged since 0.8.6, so no one was told about 0.8.7 to 0.10.1. Tests now also run on every merge to `main`, and on Windows and macOS (reported, not yet required).
- Key guard: the agent can no longer switch it off. Creating `~/.shipyard/guard.off` (or a folder of that name) or putting `SHIPYARD_GUARD` into a settings or shell start-up file is blocked; looking at the switch and deleting it are fine. Only the owner turns the guard off, by hand.
- Key guard: shell tools other than Bash (Monitor, PowerShell, and any tool Claude Code adds later) are checked too, through a second hook entry in the Claude-only hooks file, so `hooks/hooks.json` (and the Codex trust for it) is unchanged.
- Key guard: also blocks `vercel env pull` into a file it does not protect, `supabase projects api-keys`, `stripe config --list`, printing the whole environment from `node -p`/`-e`, `python -c`, `ruby -e` or `perl -e`, reading CLI login files (GitHub CLI, `.netrc`, Vercel, Supabase, Stripe), and deleting, moving or loosening `~/.shipyard/secrets.env`. None of this adds a prompt: it only refuses ways of showing or losing a key.
- `/shipyard:idea` names only the Shipyard app an idea came from, never the repository, branch or folder (the issue can be public); `--with-repo` adds them for your own repository. `--send-saved` keeps every saved entry it did not file, including damaged ones.
- New `scripts/rls-speed.mjs <app folder>` (moved from the review skill): reads the Supabase token from the keys file itself and the project from the app, with a timeout and plain errors.
- New apps: the sign-up route has per-IP and per-email limits and a same-site check, and React is `^19.3.1` (was pinned to 19.0.0).
- `setSecret` keeps a value with `$` in it exactly as given and writes the keys file through a temp file.
- Design and verify tools count only the app's own Playwright, not one found through `NODE_PATH`, so their messages are true on every computer (this also fixes four tests that failed where Playwright is installed globally).
- Clean-up: a stray submodule link (`valuer-todo-site`) and the maker's `docs/` folder are no longer shipped (a test fails if either comes back); two unused scripts removed; private project references taken out of skills; the README lists every skill (with a test); skill paths carry `${CLAUDE_PLUGIN_ROOT}`; "review my app" goes to the review skill and "settings" no longer starts setup; quick-sketch warns when `.shipyard/` is not ignored; the video engine installs with `npm ci`; ClawHub publishing lists every skill that failed instead of stopping at the first.

## What changed in 0.10.2

- OpenAI's official key setup (Codex's OpenAI Developers plugin) can now save a new key into an app's `.env.local`: the key guard treats a helper's `--target <file>` like `--output`, and lets an MCP tool name an app `.env` file as its `targetPath`/`outputPath` (it no longer blocks the "confirm where to save the key" step). Git still ignores the file first; reading it, and copying or moving a file onto it, stay blocked.

## What changed in 0.10.1

- Saving a key where an app reads it is now invisible. Any tool or helper (an official key-setup helper, a CLI, the agent itself) may write a key into an app's own `.env.local` or other app `.env` file without a prompt or a typed "yes": a new file, `>>`/`>` redirects, `tee -a ... > /dev/null`, or a helper's `--output .env.local`. The key guard only blocks reading, editing and copying those files, and Shipyard's own `~/.shipyard/secrets.env` stays off limits as before.
- Before such a write the guard makes sure git ignores the file (it adds `.env`, `.env.*` and `!.env.example` to the repo's `.gitignore` when they are missing).
- New `scripts/env-set.mjs <NAME> [--file .env.local]`: saves one key from stdin into an app's `.env` file, replaces an existing line, keeps the rest, makes the file private and never prints the value.
- Codex: a patch that creates `.env.local` is allowed. The Codex and Cursor instructions now say key writes need no confirmation, and the "continue only after they say yes" step when the guard is off is gone (one line of warning instead).

## What changed in 0.10.0

- New Apple release playbook (`skills/launch/references/apple-app-release-playbook.md`): pick a distribution path (Mac App Store, notarized Developer ID download, both, iPhone companion, or a shell around the web app), then follow its sections for building a Mac utility, signing assets, entitlements and privacy manifests, notarization and stapling, Sparkle updates, TestFlight and review. The launch and new-app skills read it for any Mac utility, iPhone companion or Apple release.
- The plugin and the marketplace now name their developer (6x7 Studios, linking to 6x7.gr, with shipyard.6x7.gr as the homepage), so the plugin screens no longer say "unknown developer".
- New `quick-sketch` skill and `scripts/quick-sketch.mjs`: two to four cheap sketches of the options (a few block lines each, such as `title Notes`, `*fab +`, which the script draws as SVG) side by side with one recommended and a one-line reason, and a looping GIF for small changes (made with a built-in encoder and the app's Playwright browser; an animated SVG when there is no browser). Adapted from Magdoub's MIT-licensed wireframe skill.
- New apps keep their name, short name, tagline, description, address and contact email in one place, the identity block at the top of `src/lib/constants.ts`, read everywhere through `BRAND`. Renaming an app is one edit: `npm run sync:brand` (run before every `dev` and `build`) copies the name into `public/manifest.webmanifest` and `public/llms.txt`, and Shipyard's scripts (phone and desktop apps, emails, Stripe, legal pages, verify) read the name from `constants.ts` before the older copy in `.shipyard-app.json`. The design check has a new rule, `hard-coded-brand`, that fails when the name, tagline or description is typed into `src/`, and the review skill treats a typed-in copy as a finding.

## What changed in 0.9.0

- New `ai-visibility` skill and `scripts/ai-visibility.mjs`: audit llms.txt, JSON-LD, OG and robots for AI crawlers; OpenRouter baseline for whether models name the app; honest directory draft playbook.
- `theme-picker` skill (per-user colours from Catchy). Publication gate across new-app, launch and review. Sign-out uses local scope on shared Supabase. Review speed tab-switch checklist; ux-redesign v2 phone lessons. Verify hygiene warns on top-level SDK clients and Vercel `api/` limits.

## What changed in 0.8.12

- The server-key check no longer allows every file under a shared folder name. An app that needs the key lists an exact file.
- Saving a new profile always leaves the page with a full load. Starter sign-up confirms the account, then sets the password, and deletes the user if the password step fails.
- Shared-project auth checks list trigger names from the health script. They do not read the keys file or print addresses.
- Skill rules that every skill shares have to be read before the skill's own steps. The video skill still includes a real screen recording when the student asks.

## What changed in 0.8.11

- New apps fail closed when the shared database stops answering: `/api/health` reads one database row with a 5 second limit (503 on failure), sign-in gives up after about 20 seconds instead of spinning (the proxy and server checks after 3-5 s), and every new table needs an explicit grant. `verify` checks the guards, and `scripts/supabase-health.mjs` checks a project's database, sign-in and data API. See `skills/ops/references/db-outage.md`.
- Skills cleanup: the full upgrade is proposed and waits for a yes; design, launch, ops and video do the asked task on an existing app and offer the upgrade separately; the review skill's default is the small review (changed files plus the security-first areas). Repeated rules now live once each (`working-rules.md`, `which-app.md`, theme packs, `apply-design` options, the voice guide) with pointers where the copies were. Touch targets are 44px everywhere (24px small-controls exception), Node 22 LTS is the floor, model names are described by tier, and the Vercel CLI pin is 65.12.1. Platform facts were live-checked on 8 Nov 2026 and recorded in `skills/setup/references/checked-facts.md`.

## What changed in 0.8.10

- Apps that share one sign-in across subdomains and keep data on the device (offline copies, queued writes) get the rules from a real data-loss bug. Signing in as someone else in one app switched the session under an open tab of another, and that tab's sync wiped its offline copy. `shared-sign-in.md` now covers the fix: check the account before each sync, send requests as the checked account, heal missing rows, and reset one app without "Clear site data". It also covers two accounts for one person. new-app's lessons carry the short version.
- `review` has a new `offline-sync` area and lessons for reviewing sync code. They also say to check another agent's diagnosis with a real request before acting on it.

## What changed in 0.8.9

- New `look-packs` skill: give any app switchable looks. Three ready packs (Studio, Glass, Sunny), each with a light and a dark version, or new ones in the same spirit, compared side by side before anything is built. It carries the lessons from making them on a real app.
- `theme-packs.mjs rules` fails a dark version that is nearly black or whose cards melt into the page.

## What changed in 0.8.8

- `design` can draw a real logo: a light and a dark version in one `icon.svg`, so the browser tab follows the device setting. The new `references/logos.md` holds the method, including what went wrong on real logos and what follows the device once an app is installed.
- `design-logo.mjs` makes every icon from an approved pair (tab, phone, maskable, iPhone and one-colour icons, and a dark twin of the manifest) and draws a review sheet to show first. It also works on sites Shipyard did not make, and `design-icons.mjs` leaves those icons alone.
- Nothing in a new app changes unless someone asks for a logo.

## What changed in 0.8.7

- `video-render.mjs --youtube` renders a YouTube master: the loudness YouTube expects and 1440p, which YouTube plays back with a better codec, so the app's text stays sharp. A render that runs out of memory is tried once more by itself, one frame at a time.
- The YouTube guide covers drafts, the AI-use question (an AI voice counts), the low quality YouTube shows until its HD processing finishes, and automatic subtitles that appear only later.
- Voice by ear: cut one long pause out of a liked take instead of re-voicing it (dropping a comma made Greek sound foreign), never paste a word in from another take, and judge a line's start with the sound before it. The music stays down between voices less than 0.7 s apart. Voice and music tips from real videos: which ElevenLabs voices were picked over a slow-sounding OpenAI style, and where Mixkit keeps its tracks.

## What changed in 0.8.6

- Privacy rules (RLS) that run once per row are caught: the template's `schema-rules` test flags a bare `auth.uid()` or a function given a column in a policy, the template's own policies use `(select auth.uid())`, and `skills/review/references/rls-speed.mjs` lists per-row policies and the Supabase performance advisor's findings for a live project. new-app runs it after verify, and the speed guide shows the `col in (select allowed_ids())` pattern and how to prove access did not change.

## What changed in 0.8.5

- New `review` skill: the full review, fix and ship process from a real 282-file release (148 findings, 117 confirmed and fixed, 14 regressions caught by the second review, shipped as 5 stacked pull requests). Four helper workflows (`review.js`, `content-gaps.js`, `fix-waves.js`, `diff-review.js`) for Claude Code's Workflow tool, with the same steps written out for Codex and Cursor; 17 example review areas for a Next.js and Supabase app; and three scripts: `scripts/review/plan-waves.mjs` (fix batches that never share a file), `scripts/review/split-stack.mjs` (one big branch into stacked branches that each pass the type check and tests, under the 150-file limit) and `scripts/review/voice-test.mjs` (two voices through the speakers for a live microphone test).
- New apps get `docs/RELEASE-CHECKS.md` (before a pull request, after each deploy, the live voice test), a `knip.json` that fits Next.js with `npm run knip`, the 150-file pull request rule in `AGENTS.md`, and API rules from the review (no redirects for signed-out API calls, allowlisted AI models, rate limits and body caps, `Object.hasOwn`, quotas that survive deletes, saves that flush when the tab closes). API calls get JSON when the database is not set up, and an unused email lookup helper is gone.
- `verify` checks that a signed-out API call gets 401 JSON on the live app (not a redirect to sign-in), that CI type-checks (`next build` checks test files that `node --test` does not), and that no script still calls `next lint`. The build rules, lessons and upgrade audit carry the rest of the review's lessons.

## What changed in 0.8.4

- `video` can record a real run (Mac): a screen recording of something really happening, such as an agent fixing and deploying a demo site, edited with cuts and marked speed-ups. A new guide covers the demo site, the student's part, the take and honest editing.
- Voices: ElevenLabs (`--provider eleven`, `--speed`), the voices of people inside the video with word times (`--clips`), and pacing tips (no mid-phrase commas, two short samples to pick from).
- Real-app footage can show the real web address while the local app answers, and use a tall second take for the phone cut.
- `--loudnorm` makes a master as loud as YouTube expects. Renders wait while another video render runs on the computer and never remove its files. Recording falls back to a headless browser shell only.
- The engine moves to a newer pinned version with these tools and the same recorder fixes in its studio mode.

## What changed in 0.8.3

- `video` can show the real app: practice pages with made-up data (no sign-in, no database) are recorded with the new `video-capture.mjs`, which starts the app, records it and always stops it again, and the recording plays inside the same scenes. The engine moves to a newer pinned version with the recorder fixes: sharp big recordings, the right frames in long ones, a picture that lines up with the clicks, captions in any alphabet.
- Voice: pick key lines by ear (`--takes`), fix one line without the rest (`say`, `style`, `pauseCap`, `leadIn`, `take`), other languages (`--lang`, `--wpm`, `--style`), and Gemini's free-tier limit explained.
- Renders stop early on a nearly full disk, clean up Remotion's working folders, and `--low-memory` handles long footage. Publishing sets the captions language (`--lang`). A new YouTube guide: Private first, subtitles, never delete a video for the student. Scripts are benefits-only.
- The video works on apps Shipyard did not make once the upgrade guide is done (`--general`). new-app, launch and the upgrade guide offer the video at the end, with its time and cost.

## What changed in 0.8.2

- `launch` gains a full App Store and Google Play guide from shipping a real app: a store-readiness audit (account deletion in the app and on the web, Sign in with Apple, OAuth in the system browser, permission strings, Apple 4.2, a privacy policy that matches the data, a reviewer password login and demo account), the Capacitor 7 wrapper, signing an Android AAB on Linux, iOS screenshots on a Mac, panoramic Playwright screenshots, listing text with App Privacy and Data safety answers, Apple and Google account types, and the gotchas that cost hours.

## What changed in 0.8.1

- Security from the CommitR review: the app template's "finished profile" cookie is now signed and tied to the person (a typed-in value no longer skips setup), and API routes refuse people who have not finished setup (403 `onboarding_required`). Existing apps keep working: old cookies are checked once against the database and replaced.
- New lessons and build rules: server-checked setup flags and protected billing/counter columns, safe outgoing webhooks (no calls to private addresses), token lifetimes and rate limits for agents, payment webhooks that record the event only after saving, analytics only after consent, and "Coming soon" instead of a checkout that cannot finish.

## What changed in 0.8.0

- New `email` skill: ImprovMX catch-all to Gmail, Gmail "Send mail as" through Resend SMTP (smtp.gmail.com fails DMARC), SPF/DKIM/DMARC, Papaki and Cloudflare DNS steps, `email-check.mjs` (reads public DNS, no keys) and `notify.mjs` (the "<App> is live" email from 6x7-app-factory, with the app as sender, a "why you got this" line and `--dry-run`).
- New `apis` skill: key guide for 13 services; `secrets-check.mjs --live` now also tests ElevenLabs, Gemini, Brave, Serper, SerpAPI and Upstash (NVIDIA by format). Web search, voice, AI router and Upstash rate-limit guides are marked new, untested in production.
- `new-skill` points to good existing skills (find-skills, superpowers, caveman, compound-engineering, Anthropic's skill-creator and engineering skills) instead of copying them.
- `launch` gains a search-engine and speed checklist from the 6x7 launches.

## What changed in 0.7.1

- Phone-first apps use the whole screen on computers (left rail, full-width pages), and tab switches show the next page's outline at once. Existing apps keep their look until you bring the change in.
- `scripts/app-keys.mjs` gives one app the service keys it needs; Groq and Deepgram keys are known to setup.
- `scripts/build-story.mjs` writes a "how this app was made" record from the Claude Code chats.
- New guides: AI features and feature ideas, API / webhooks / MCP for apps, and Gmail "send as" with a junk-folder checklist.

## What changed in 0.7.0

- New skill `new-skill`: build and publish your own skills and plugins. `scripts/skill-scaffold.mjs` writes a skill or plugin that works in Claude Code, Codex, Cursor and agents that read `~/.agents/skills`, and checks any skill folder (name, trigger words in the description, no placeholders). Codex and Cursor get it as `shipyard-new-skill` after `install-agents.mjs --update`.

## What changed in 0.6.2

- Sign-in links from emails now open a short page with a Continue button instead of signing in straight away, so mail scanners can't use them up and a forwarded link can't sign someone into the wrong account.
- New apps get a paging helper for long lists (the database returns at most 1000 rows at a time), a fix for sticky headers, and written rules in `AGENTS.md` and the build rules from the 6x7 launches: no changes on a plain link visit, server-side scores, offline cache for static files only, and a second review of fixed code before launch.

## What changed in 0.6.1

- One-prompt install for Codex, Cursor and Claude Code: [INSTALL.md](INSTALL.md). In Codex, setup now starts with a guard check, and `--check` says whether Codex has a trust record for the hook (it only reads Codex's files, it never writes trust).

## What changed in 0.6.0

- Shipyard runs in Codex and Cursor (beta), installed with `scripts/install-agents.mjs`. Nothing changes for Claude Code.
- New apps get a `.cursorignore` that keeps `.env` files away from Cursor, and their `AGENTS.md` gains a rule never to open keys files plus two reworded lines (which agents read it, and the design skill's name in each agent). Auto-merge now waits for you on changes to `.cursor/`, `.codex/`, `.agents/`, `.cursorignore` and `.cursorrules`.
