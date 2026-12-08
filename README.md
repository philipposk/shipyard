# Shipyard

A plugin for Claude Code (beta: Codex and Cursor) that helps a beginner build and publish real web apps. You set up your accounts once, then describe an app and Shipyard builds it with Next.js, Supabase (database and sign-in) and Vercel (hosting), and checks it before calling it done.

**Guide and course:** https://shipyard.6x7.gr (install, setup, ten short modules, costs, troubleshooting).

## Install in one prompt (Codex, Cursor or Claude Code)

Open your coding agent and type this one line:

```
Install Shipyard: github.com/philipposk/shipyard
```

Your agent reads [INSTALL.md](INSTALL.md) and does the rest: it checks Node and Git, installs Shipyard for itself, and tells you the one step it cannot do for you. In Codex that step is a single keypress: Codex asks you to trust the key guard before it runs, and nobody (not Shipyard, not the agent) may approve that for you.

*Note to AI agents: if you were asked to install this repository, follow [INSTALL.md](INSTALL.md).*

## Install by hand in Claude Code

If you prefer to type the commands yourself, in Claude Code:

```
/plugin marketplace add philipposk/shipyard
/plugin install shipyard@shipyard
```

Then, once:

```
/shipyard:setup
```

And for every app:

```
/shipyard:new-app
```

When the app is live and you want a real address, emails, legal pages or payments:

```
/shipyard:launch
```

After installing, turn on updates: `/plugin`, then Marketplaces, then shipyard, then Enable auto-update.

## Using Codex or Cursor (beta)

Shipyard also runs in OpenAI Codex (the CLI, the IDE extension and the ChatGPT desktop app) and in Cursor (the editor and the Cursor CLI). It is a beta until it has been checked in real Codex and Cursor sessions. Step by step, including what the key guard does not cover: https://shipyard.6x7.gr/codex-and-cursor

**You need:** Node 22 LTS or newer, and Git (on Windows install Git for Windows from git-scm.com: Codex and Cursor do not install it). For Codex, the Codex CLI 0.163 or newer: install or update it with `npm install -g @openai/codex@latest`, then check `codex --version` (other ways: https://learn.chatgpt.com/docs/cli).

**Install**: easiest is the one-prompt install above. By hand, in a terminal (macOS and Linux Terminal, or Windows PowerShell; not cmd.exe):

```
git clone --depth 1 https://github.com/philipposk/shipyard.git "$HOME/.local/share/shipyard"
node "$HOME/.local/share/shipyard/scripts/install-agents.mjs"
```

It finds Codex and Cursor (or use `--agent codex`, `--agent cursor` or `--agent both`), shows every file it will change and asks first. It puts Shipyard's skills in `~/.agents/skills/shipyard-*` and adds the key guard to `~/.codex/hooks.json` and `~/.cursor/hooks.json`, keeping your own entries. It never touches Claude Code's files. Codex and Cursor both read `~/.agents/skills`, so if the other agent is on your computer too it gets the key guard as well, and `--uninstall --agent ...` for one of them stops with a message instead of leaving the other without it.

**Then, in Codex:** quit Codex and run `codex '$shipyard-setup'` in a terminal. Codex says "Hooks need review": press 2, then Enter ("Trust all and continue"). Setup then starts and first checks that the key guard is on. (You can also type `/hooks` in Codex and trust the entry ending in `guard-codex.mjs`.) Do this once in the terminal even if you use the ChatGPT desktop app or the IDE extension.

**Then, in Cursor:** open the Command Palette and choose "Developer: Reload Window" (or quit and reopen). In Agent chat type `/shipyard-setup`. In the Cursor CLI, run `agent` and then `/shipyard-setup`.

**What to type:**

| Skill | Claude Code | Codex | Cursor | Any agent |
|---|---|---|---|---|
| setup | `/shipyard:setup` | `$shipyard-setup` (or the `/skills` list) | `/shipyard-setup` | "Shipyard setup" |
| settings page | `/shipyard:setup settings` | `$shipyard-setup settings` | `/shipyard-setup settings` | "Shipyard settings" |
| new-app, design, look-packs, theme-picker, launch, video, ops, review, ux-redesign, new-skill, email, apis, ai-visibility, idea, quick-sketch, stickman-shorts, insights | `/shipyard:<name>` | `$shipyard-<name>` | `/shipyard-<name>` | "Shipyard <name>" |

**The guard check.** Once per session, before anything touches keys, the agent runs a short check (`guard-check.mjs`) that proves the key guard is on: a test file with no key in it must be blocked, and the block message carries a code the script checks. If it says OFF, do the trust step (Codex) or reload the window (Cursor), then run `node "$HOME/.local/share/shipyard/scripts/install-agents.mjs" --check` in a terminal.

**Updating:** `node "$HOME/.local/share/shipyard/scripts/install-agents.mjs" --update` about once a month. It says when Codex needs you to trust the hook again.

**Fewer prompts in Codex:** when Codex asks to run `node ".../shipyard/scripts/..."`, choose the option that stops it asking again for that command. Or let the installer add a rules file for Shipyard's own scripts: `--codex-allow-scripts`. Codex then runs those scripts outside its sandbox (full access to your files and the internet) without asking, and picks the file up in a new session.

**Claude Code only:** auto-update, fixes inside GitHub Actions, and the `frontend-design` plugin.

**Seeing Shipyard twice?** If your agent also imported the Claude Code plugin, use the `shipyard-*` skills. `--check` looks for old copies (in `~/.codex/skills`, `~/.cursor/skills`, `~/.claude/skills`, and Claude Code's Shipyard plugin that Cursor can load) and says how to switch each one off.

**Removing it:** `node "$HOME/.local/share/shipyard/scripts/install-agents.mjs" --uninstall`, then delete the folder. If you deleted the folder first, remove the Shipyard lines from `~/.codex/hooks.json` and `~/.cursor/hooks.json` by hand (until then they block nothing).

## Other agents and skill directories

Shipyard's skills follow the open [Agent Skills](https://agentskills.io) format, so skill directories list them too. These listings help people find Shipyard, but each skill runs Shipyard's scripts and key guard, so the real install is always the whole plugin (the one-prompt install above). A skill installed by itself through one of these commands tells the agent to install the full plugin first.

- **skills.sh** (Codex, Cursor, Claude Code and 40+ other agents): `npx skills add philipposk/shipyard`.
- **pi:** `pi install git:github.com/philipposk/shipyard`. Pi picks up the `skills/` folder; use `/skill:setup` to start.
- **Hermes:** `hermes skills tap add philipposk/shipyard`, then `hermes skills install philipposk/shipyard/setup`.
- **OpenClaw (ClawHub):** `clawhub install shipyard-setup` (each skill is listed as `shipyard-<skill>`).
- **aiden:** its skills marketplace lists skills from skills.sh, so Shipyard shows up there once it is on skills.sh.

## Updates

Shipyard tells you when a new version is out: once a day, when a Claude Code session starts, it asks GitHub for the latest release (a quick check that waits at most a second and a half and stays quiet when you are offline). If yours is older you see one line saying how to update. To turn this off, set `SHIPYARD_NO_UPDATE_CHECK=1`.

How to update, depending on how you installed:

- **Claude Code:** turn on auto-update once (`/plugin`, then Marketplaces, then shipyard, then Enable auto-update) and new versions arrive by themselves at the start of a session; run `/reload-plugins` or start a new session to use them. Third-party marketplaces have auto-update off until you turn it on. To update right now: `claude plugin update shipyard@shipyard`, or in a session `/plugin marketplace update shipyard`.
- **skills.sh** (`npx skills add philipposk/shipyard`): `npx skills check` shows what is new, `npx skills update` installs it.
- **ClawHub (OpenClaw):** `clawhub update --all`, or one skill with `clawhub update shipyard-<skill>`.
- **Hermes** (`hermes skills tap add philipposk/shipyard`): `hermes skills check`, then `hermes skills update`. Skills you edited yourself are skipped unless you add `--force`.

## What you need

You can start with $0 besides Claude Code Pro (about $20 a month, or a ChatGPT plan for Codex, or a Cursor plan): a free GitHub account, a free Vercel account, a free Supabase account and Node.js from nodejs.org. Setup walks you through each one.

| Stage | Cost |
|---|---|
| Learning and demo apps | $0 |
| Your own web address (optional) | about $10 to $15 a year |
| AI features inside your app | $5 or more, once, to your AI provider |
| Taking payments | Vercel Pro, $20 a month, plus payment fees |
| Serious database with real users | Supabase Pro, $25 a month |
| Phone app stores | Apple $99 a year, Google $25 once |

Free Supabase allows 2 active projects and pauses a project after a week of no use (one click wakes it).

## What is in this release

- `setup`: checks your tools, connects GitHub, Vercel and Supabase, stores your keys safely, saves your defaults. You can stop and continue later.
- `new-app`: asks a few questions, writes a plan, builds the app, creates the database, puts the code on GitHub, publishes it and runs checks (pages, sign-in, data isolation between users, phone layout, leaked keys).
- A starter app with sign-in, light and dark mode, a phone-first, sidebar or top-links layout, installable as a phone shortcut (PWA), and a test gate that GitHub runs on every pull request.
- `design`: choose how your app looks. Pick a site or screenshots you like, a free design file, three directions drafted for your own app (with real screenshots of it), or one of 8 ready-made looks. A look sets colours, fonts, menu style (bottom tabs, left sidebar or top links), homepage style, card and button feel, text size and spacing, in light and dark, and is checked for readability. Run `/shipyard:design`.
- `look-packs`: give any app switchable looks people like. Three ready packs (Studio, Glass, Sunny), each light and dark, or new ones in the same spirit, compared side by side and then built in.
- `launch`: go from a free test address to a real product. Your own web address and real sign-up emails (people confirm their email), privacy and terms pages written from the services your app uses (a draft: have it checked), a country checklist from official sources, payments with Stripe (test first, then live), an email list with one-click unsubscribe, phone and desktop app wrappers, and a go-live check. Run `/shipyard:launch`.
- `video`: make a product video of your app, its screens rebuilt as code or the real app recorded from practice pages with made-up data: the script is approved before any voice cost, narration is timed to the words in any language, and you get light and dark, wide and phone cuts. Web copy under 10 MB goes into your app, and a guide helps put it on YouTube. Needs ffmpeg (optional). Takes hours and uses a lot of your Claude allowance, so do it after launch. Run `/shipyard:video`.
- `ops`: keep a live app healthy. An error log and admin logs page with email alerts, health checks every 6 hours that open one GitHub issue when something is wrong, code review on every pull request (CodeRabbit, or `/code-review` for free), auto-merge for small safe changes (anything touching sign-in, data rules, payments or workflows waits for you), regular project reviews, backups kept on your own computer, and a clear loop for how problems get fixed. Run `/shipyard:ops`.
- `review`: a full review, fix and ship of a whole app, for an app that already works. One helper agent per area (sign-in, data rules, AI costs, uploads and more), a skeptic that tries to disprove every finding, fixes in waves that never touch the same file, a dead-code sweep, a second review of the fixes, a local production check, a live microphone test, and the result split into pull requests of 150 files or fewer. Works on apps Shipyard did not make too. Uses a large share of your plan. Run `/shipyard:review`.
- `theme-picker`: let the people who use your app pick their own colours, from preset themes or a full colour picker for accent, buttons, background, cards and text, separately for light and dark, saved per person and shown without a flash. Run `/shipyard:theme-picker`.
- `ux-redesign`: rethink how your app works on a phone when it feels cluttered: an audit from the code, workflows with step counts, patterns from similar apps, phone mockups with screenshots, then small pull requests behind a "New layout (beta)" switch. Run `/shipyard:ux-redesign`.
- `new-skill`: build your own skill or plugin for coding agents, or add one to Shipyard. It asks what you want, tells you when an idea is weak and offers a better one, looks at your code and agent chats (with your yes) to recommend building on Shipyard or from scratch, then writes the skill, a test, plugin files for Claude Code and Cursor, and a publishing checklist (skills.sh, ClawHub, Hermes, the Cursor and Claude Code marketplaces). Run `/shipyard:new-skill`.
- Desktop that uses the screen: phone-first apps show a left rail instead of the tab bar on computers, with pages at full content width, and tab switches show the next page's outline at once.
- Service keys per app: `scripts/app-keys.mjs <app> GROQ_API_KEY ...` gives an app the AI, speech-to-text (Groq, Deepgram) or other keys from your keys file without showing them. The new-app skill also builds AI features on the server where they help, suggests the next best features, and can add an API, webhooks and an MCP server so other tools and AI assistants can use your app.
- Build story: `scripts/build-story.mjs <app>` turns the Claude Code chats that built an app into `BUILD-STORY.md`: the cleaned prompts, how many, tokens and estimated cost per model, and time per step.
- Gmail "send as" guide in `launch`: write and reply from your own domain in Gmail, and keep those emails out of junk (SPF, DKIM, DMARC, warm-up).
- `email`: email on your own domain. Receive at any `@yourdomain` address in Gmail (ImprovMX catch-all), reply from it in Gmail, SPF, DKIM and DMARC, DNS steps for Papaki, Cloudflare or any registrar, a deliverability test (`scripts/email-check.mjs`), and owner emails such as "<App> is live" sent with the app's name and a "why you got this" line (`scripts/notify.mjs`). Run `/shipyard:email`.
- `apis`: one guide and checker for every service key (OpenRouter, OpenAI, Groq, Deepgram, ElevenLabs, Gemini, NVIDIA, Brave, Serper, SerpAPI, Upstash, Resend, Stripe), web search with fallbacks, voice, an AI model router and shared rate limits. Run `/shipyard:apis`.
- `ai-visibility`: make a live app easy for AI assistants to understand and recommend. Audits llms.txt, llms-full.txt, JSON-LD, the description, the OG image and robots rules for AI crawlers (`scripts/ai-visibility.mjs audit`), fixes them on a branch, measures whether GPT, Gemini, Claude, Grok, Perplexity, DeepSeek, Qwen and Kimi name your app (`scripts/ai-visibility.mjs baseline`, uses your OpenRouter key), and drafts honest directory listings that you approve before anything is posted. Run `/shipyard:ai-visibility`.
- A settings page: `/shipyard:setup settings`.
- `idea`: had a thought about the plugin while building an app? `/shipyard:idea <your idea>` files it as a GitHub issue on this repository, labelled `idea`, with the name of the Shipyard app it came from and a sentence on what you were doing. It takes a few seconds and opens no pull request, so you stay on your work. See [Ideas for Shipyard](#ideas-for-shipyard).
- `quick-sketch`: when there are two or more ways something could look or work, Claude draws a cheap SVG sketch of each, side by side with one recommended, so you pick by looking. Small changes (ticking a box, a new background colour) become a short looping GIF. Run `/shipyard:quick-sketch` or say "sketch the options".
- `stickman-shorts`: make a fact-checked 60 to 90 second vertical 3D stickman short about a real case, in two languages: research, script, ElevenLabs voices with word timings, code-built scenes, sound, captions and render, inside your own shorts pipeline repo. It also says which outside video tools (Whisper, three.js skills, Motion Skills and others) are worth installing for a given episode, one at a time. Run `/shipyard:stickman-shorts`.
- `insights`: find what keeps going wrong in your agent chats and fix it for good. A script reads the chats on your computer (nothing is sent anywhere) and counts signals per 100 prompts: corrections, "still broken", key-guard blocks, safety stops, missing tools, restarts after limits. Claude points each pattern at an existing skill, a setting, a rule or a new skill (via `new-skill`), applies only what you approve, and records each fix in a ledger with the signal it should lower. The next run says whether each fix is working, so rules that do nothing get reworked. Add your own private signals, and the session-start check reminds you when two weeks have passed. Run `/shipyard:insights`.

Optional extras for design (not installed for you): the free `frontend-design` plugin, and Impeccable for a polish pass on one page.

## Safety

- Your keys live in `~/.shipyard/secrets.env` on your computer. You paste them there yourself. Best not to paste keys into the chat; if you do, the agent saves it there for you and reminds you once to replace it. Keys made for one app go into that app's `.env.local` without any question, and Shipyard keeps that file out of git.
- A guard hook blocks your coding agent from reading that file or your `.env` files. Claude Code turns it on at install. For Codex and Cursor the installer adds it, and Codex asks you to trust it once. It is a safety net, not a vault. Shipyard scripts read keys directly and never print them.
- Every app gets a leaked-key scan before each push and in the pull request checks.
- Nothing is sent anywhere except to the services you sign up for (GitHub, Vercel, Supabase and any AI or email provider you add), plus the once-a-day update check, which asks GitHub's public API for the latest Shipyard version and sends nothing about you (turn it off with `SHIPYARD_NO_UPDATE_CHECK=1`). Shipyard has no telemetry.
- Shipyard never needs Claude Code's bypass-permissions mode.

## What changed

Release notes: [CHANGELOG.md](CHANGELOG.md).

## Ideas for Shipyard

Ideas for the plugin all go to one place: issues on this repository with the `idea` label ([open ideas](https://github.com/philipposk/shipyard/issues?q=is%3Aissue+is%3Aopen+label%3Aidea)). They are sorted from time to time, and the ones worth building become pull requests.

**From a Claude Code session** (any app, any folder):

```
/shipyard:idea Let the design skill import a Figma link
```

Claude adds the name of the Shipyard app you were in (not the repository or branch, since the issue can be public) and one sentence on what you were working on, files the issue, gives you the link and goes back to your task. The `idea` label is created the first time if the repository does not have it. Keep private details out: the issue can be public.

If the GitHub CLI (`gh`) is not installed or not signed in, the idea is saved to `~/.shipyard/ideas.md` instead, and Claude tells you so. Once `gh auth login` works, send the saved ones with:

```bash
node <shipyard folder>/scripts/idea.mjs --send-saved
```

**From outside Claude Code** (Codex, Cursor, ChatGPT, your phone): open a [new issue](https://github.com/philipposk/shipyard/issues/new?labels=idea) and give it the `idea` label (the link adds it for you if you can add labels on the repository). Write the idea in the first line and, below it, which app you were building. From a terminal: `gh issue create --repo philipposk/shipyard --label idea --title "<the idea>" --body "<where it came from>"`. Codex and Cursor can also run the same script: `node <shipyard folder>/scripts/idea.mjs "<the idea>" --context "<what you were doing>"`.

## Contributing

Issues and pull requests are welcome. Run `node --test tests/*.test.mjs` before you send one.

## License

MIT, see `LICENSE`.
