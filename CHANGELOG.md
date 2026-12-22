# Changelog

## Unreleased

### Security
- **API keys without tools (`none`) are now only text.** Claude Code itself could still put a file into the prompt (`@"path"`), load `CLAUDE.md`, hooks and settings, and drop questions starting with `/`. Now it does none of that, and an older Claude Code that can't be closed off this way is refused. Comparing models uses `none` unless told otherwise, so it no longer sees `CLAUDE.md` either.
- `@"a path"` in a prompt is refused outside the session's folder, like `@path`; so are paths with quotes in them and mentions straight after `。、？！`.
- A limited key continuing its own session after you used it in the web app keeps its limits; it could get the web app's process, with every tool.

### Added
- **Send a test** on the Laptop page: a made-up approval that shows in Handoff and on your phone and waits for your answer, even while you're using the laptop. Nothing runs, whatever you answer.
- **Edit an API key**: menu → API access → Edit changes a key's permissions, projects, tools, modes, answers and limits. The key itself, its webhook secret and its history stay the same, and programs using it get the new settings at once.
- Fixed: on Windows, `scripts\autostart.ps1` `stop`, `restart` and `uninstall` also ended Docker Desktop, and every container on the PC, when self-repair had started it. They now leave it running.
- Fixed: cancelling an API turn that Claude hadn't picked up yet left it, and everything queued behind it in that chat, waiting for a minute or more; it now ends at once. `/limits` gave reset times thousands of years out. Unknown schedule, approval and share ids now say so instead of "No such endpoint". Clearer reasons when an action needs a full-access key.
- **An Anthropic-compatible endpoint**: `POST /api/v1/messages` in the Messages API's shapes (replies, streaming events, errors), so the official Anthropic SDKs work with base URL `https://<host>/api` and a Handoff key. `GET /models` answers in both OpenAI's and Anthropic's shapes, and `GET /models/{id}` is new. See docs/api.md section 10b.
- **The API covers the rest of the web app** (docs/api.md section 14): scheduled prompts; a chat's context % and compact; following any chat live (Desktop and terminal ones too) and an event stream of every alert; an account-wide webhook per key; chained prompts; renaming, pinning, tagging and archiving; Markdown export and share links; the plan's limits and spending cap; sub-agents. Changing schedules, compacting and chained prompts take a full-access key. The Python and JavaScript clients have them too.
- Menu → **Approvals from laptop chats**: the Off / When I'm away / Always switch, the hook and Send a test, one tap from the menu (also still on the Laptop page).

## 1.8.0 (2026-12-14)

### Added
- **Drafts**: a message you typed but didn't send (text and photos) stays with its chat on this device and is back when you return; chats with one show a ✎ draft badge. The New session page keeps its prompt too. Drafts are cleared once sent and dropped after 30 days.
- **Mark up photos before sending**: tap a photo waiting to be sent (✏️) to draw on it with a pen, arrow, box, circle or text, in six colours, with undo. Open it again to carry on or undo; the original is kept until you send.
- **Approve Desktop and terminal chats from your phone** (Laptop page): a Claude Code `PermissionRequest` hook, added with one tap, sends a chat's permission dialog to Handoff when you're away from the laptop (or always): answer it in the app, from the notification or on WhatsApp. Touch the laptop, or leave it unanswered for 9 minutes, and the laptop asks as usual. See docs/laptop.md.
- Answering from a notification's **Allow / Deny** now shows "✓ Allowed" or "✕ Denied" for a moment (or "Already answered"), instead of nothing or opening the app.
- **Self-repair** (Laptop page): the WhatsApp sender is started or restarted when it stops or loses WhatsApp for 2 minutes (and Docker Desktop is started if Docker isn't running), with back-off; an unlinked phone is reported, not restarted. Tunnel outages longer than a minute are reported when they're over (and once after 10 minutes if still down), on the channel that still works. The last repairs are listed on the Laptop page.

## 1.7.0 (2026-12-10)

### Added
- **Teammate access** (menu → People): invite someone with a one-time link (7 days, asks for your 2FA code); they pick their own password and sign in with their name. **Viewers** can read chats live; **approvers** can also approve tools and answer Claude's questions. Only you can start or steer Claude, change settings or reach files (files and changes can be opened to teammates with a switch). Every action a teammate takes is in the audit log under their name, with an Activity view per person; changing a role applies at once, and removing someone or making a new link signs them out.
- **Scheduled prompts** (menu → Scheduled prompts): "every weekday at 9: run the tests and tell me what failed". Daily at a time on chosen days, every few hours, or once; a new chat each time or the same chat continued; model, effort and mode. When Claude finishes, its reply goes to WhatsApp and your phone. Run now, an on/off switch, and the last 20 results. A run missed by under 3 hours (laptop asleep) is made up; the daily spending cap stops them too.
- **Share to Handoff** from any Android app: text, links, screenshots and files of any kind (PDFs, logs, CSVs…) open a share page that asks where to send them: a running or recent chat, a pinned one, or a new session. Photos go to Claude as images; other files are saved in the project's .handoff-uploads folder and named in the message so Claude reads them. Install Handoff to the Home Screen once to see it in the share sheet.
- **How full a chat's context is**: a small meter under the chat's header ("Context 43%"), from the last reply's size and the model's window (learned from Claude Code at the end of Handoff's turns; 200k or 1M assumed until then). Tap it for details, when it was last compacted, and **Compact now** (with an optional focus) for Handoff's sessions and chats not running anywhere. Chats open in Claude Desktop say to type /compact there.
- **Limit alerts and a daily spending cap** (Usage page): a WhatsApp and phone alert when the 5-hour or weekly plan limit passes your level (80% by default) and when it runs out, once per window. An optional daily cap on the estimated cost pauses Handoff's own runs (new prompts, chained and scheduled ones) until midnight or until it is raised; sessions open on the laptop keep going.
- **Claude's questions open as a popup**, as in Claude Desktop: one question per step (tabs when there are several), options with their descriptions, several choices where Claude allows it, "Something else" to type an answer, and Back / Next / Submit. Keys 1–9 pick an option. A short chime plays when a question arrives (menu → "Sound when Claude asks a question", on by default, per device), and phones vibrate. It opens by itself while Claude waits; closing it keeps the question open, and the card in the chat opens it again.
- **The step list Claude Desktop shows under a message**, pinned at the top of the chat: "1 of 7 done", the step in progress, and the whole list with ticks, a spinning ring and dashed rings, as in Claude Desktop. It follows the list as Claude moves through it. The raw step-list tool calls no longer show as rows in the chat.
- **What Claude is doing right now, and for how long:** "Running subagent: Implement phase 2 · 7m 11s", "Running: Run the tests · 12s", "Running 5 subagents", and how many are working in the background.
- **Subagents, as in Claude Desktop:** "5 subagents working ›" under the step in progress (or tapping the working line) opens the list: each subagent with how long it has run, how many steps it took and what it is doing now, the working ones first. Tap one for its whole run, which keeps updating while it works, with "‹ All subagents" to go back.
- **Handoff's own sessions can ask questions** (they couldn't before), answered as the question's real result, the way Claude Desktop answers it. API sessions still can't, as a program can't answer one it doesn't expect.

### Changed
- **Answering a question in a session open in Claude Desktop or a terminal no longer waits for someone to close the picker on the laptop:** the answer is sent with "now" priority, which ends the waiting turn, closes the picker, and becomes Claude's next message.
- The answer API (`POST /sessions/{id}/answer`) also takes `perQuestion: [{ picks, text }]`, one answer per question.

## 1.6.0 (2026-11-27)

### Added
- **Preview the app Claude is building, on your phone** (`HANDOFF_PREVIEW_HOSTNAME`): pick a dev server running on the computer (found automatically, or the port Claude mentioned) and it opens on its own hostname behind your Handoff sign-in, with live reload. `npm run setup:domain -- --preview <host>` adds the hostname to the tunnel. See docs/preview.md.
- **Usage and limits** (menu → Usage and limits): tokens and estimated cost per day, project, session and model, read from the transcripts, and how much of the 5-hour and weekly plan limits is used, with when each resets. See docs/usage.md.
- **Chained prompts:** ⏭ Then queues the next steps ("run the tests", "then commit"). Each is sent when Claude finishes the last one; the chain pauses on an error or a question, and steps can be reordered, removed or paused. The "finished" alert waits for the last step.
- **Laptop status:** battery, charging, idle time and when the computer will sleep, and a keep-awake switch (off, while Claude works, or always). See docs/laptop.md.
- **Organise and share:** rename, pin, tag and archive chats in Handoff (Claude's files are untouched); export a chat as Markdown or PDF; share a read-only link that expires. See docs/organise.md.

### Changed
- One-off runs Handoff makes for itself (commit messages, the limits check) no longer send "finished" alerts.
- **Sign out all devices** also ends previews, and with Revoke ticked removes share links.

## 1.5.0 (2026-11-26)

### Added
- **The API**, Handoff's third part (`HANDOFF_API`, off by default): your own programs, scripts and phone shortcuts use the Claude Code on your computer. See docs/api.md.
  - **Keys** made in the web app (menu → API access, with your 2FA code) or with `node scripts/api-key.js`; only their hash is kept. Each key has scopes, projects, permission modes, tools, defaults (model, effort, plain text, language, length), limits and an expiry, with presets for a phone shortcut, automation or a chat app.
  - **Send and answer:** `/chat` (continues the selected session or starts one), new sessions, messages to any session (with its context), and "ask without a trace" (an unsaved copy answers). Answers wait up to 90 s, then can be polled, or stream as Server-Sent Events, or come back as plain text.
  - **Sessions:** every session across projects, paged; full messages; activity; search; pick one with `/selection`.
  - **Photos, files and @mentions**, as JSON or multipart; the project's files, changes and git (commit, push, discard, worktrees) with their own permissions.
  - **Approvals** reach your phone as before, naming the key; a key can also allow or deny. Sessions open on the computer get prompts through their inbox, answers read from their transcript.
  - **Compare models:** one prompt, 2–3 models, side by side, nothing saved.
  - **Webhooks**, signed, when a turn needs approval and when it ends.
  - **An OpenAI-compatible endpoint** (`/chat/completions`): chat apps and SDKs continue the same session as they resend the history.
  - **A Swagger page** (`/api/v1/docs`) and OpenAPI description; a **"Try it" page** in the web app; **ready-made clients** in `clients/` (Python, JavaScript, a `handoff` command).
  - Clear errors for Claude's own usage limit (`claude_limit`) and a signed-out Claude Code (`claude_signed_out`); each answer's cost; a link to the chat (`webUrl`); queue positions; recent turns; an activity log per key in the web app.
- `npm run setup` asks about the API too, and can make a first key.

### Changed
- Processes the API starts stop after 60 s idle (`HANDOFF_API_IDLE_SECONDS`) and leave the web app a place; restarting a session's process waits for the old one to exit, so two never write one chat (this also fixes changing the effort).
- Photos saved for a session open on the computer: never through a `.handoff-uploads` link, and cleanup only deletes files Handoff named.
- Setup keeps answers typed (or pasted) before their question.

## 1.4.0 (2026-11-26)

### Added
- **Choose what to run.** The web app (`HANDOFF_WEB`, on by default) and WhatsApp alerts (`HANDOFF_WHATSAPP_ENABLED`) can each be used on their own or together. `npm start` starts only the parts that are on; with WhatsApp alerts alone nothing listens on a port and no password or tunnel is needed. See docs/services.md.
- **`npm run setup` asks which parts you want** and sets up only what they need: a password and 2FA for the web app, the receiving number for WhatsApp alerts. Enter keeps each current answer; `--services web,whatsapp` skips the questions; nothing is written if setup stops halfway.
- `npm start` stops with the command to run when a part that is on isn't set up yet, or when nothing is on.

### Changed
- `npm run whatsapp-only` and `autostart … -WhatsAppOnly` still work, as `npm start` with the web app off. The autostart task otherwise just follows `.env`.
- Turning WhatsApp alerts off in setup keeps their number and token for later.
- For contributors: the server is split into a shared core (`src/core.js`), the web app (`src/web.js`) and the HTTP server (`src/server.js`); the parts are listed in `src/services.js`.

## 1.3.0 (2026-11-26)

### Added
- **Commit and push from the Changes tab**: tick the files, write the message or let Claude write it (a quick one-off call: no tools, nothing saved as a chat), commit just those files, and push. A branch without an upstream gets one, and the pull request link the hosting site prints is shown.
- **Discard one file's changes** from its diff, after a confirm. A copy of the file is kept in `data/discarded` for 30 days.
- **Comments on diff lines**: the diff has line numbers; tap a line to comment, then send every comment to Claude as one message with the file, line and code of each.
- **Folder picker** on the New session page: the home folder and every drive (or only `HANDOFF_ALLOWED_ROOTS`), git projects marked, and a new folder (optionally a new git repository) for a new project. Recent project folders are one tap away.
- **Sessions in their own git worktree**: a new folder and branch (`handoff/<name>`) under `.claude/worktrees`, made from the last commit and kept out of the main checkout's git status. Remove the worktree from its Changes tab once its work is committed; the branch stays.
- `HANDOFF_GIT_ACTIONS` (on by default) turns commit, push, discard and worktrees off.

### Changed
- Worktree projects are named "project · worktree" in the lists.
- On phones, the file path sits on its own line above a diff.

## 1.2.0 (2026-11-25)

### Added
- **New look**: light and dark themes (Auto follows the system), a compact message box, and a chat header that stays pinned with the status, folder, search, mute and tabs.
- **Sidebar layout** on tablets and computers (1000px and wider): live sessions and projects next to the open chat.
- **Live to-do list**: Claude's checklist (TaskCreate/TaskUpdate, or TodoWrite) pinned in the chat header.
- **Plan approval**: Claude's plan (ExitPlanMode) as a card; approve, approve and accept edits, or send it back with what to change.
- **Overview tab**: time, your messages, tool calls, files changed, commands run, plan, to-do list and sub-agents (`GET /api/sessions/:id/activity`).
- **Sub-agent runs**: open what each sub-agent did, from the chat or the overview (`GET /api/sessions/:id/agents`).
- **Quick replies** above the message box, editable.
- **Allow / Deny on approval notifications** (where the phone shows notification buttons).
- **Share to Handoff** from other apps on Android, and **home-screen shortcuts** (New session, Search all chats).
- **Mute a single chat**, besides whole projects; a project's mute also covers its worktrees.

### Changed
- Markdown is rendered properly: tables (scrolling sideways on a phone), links, numbered/nested/task lists, quotes, and code blocks with a language label and a Copy button.
- Tool rows show paths from the project folder; to-do updates are one quiet line; search rows show the pattern.
- The page loads its script and styles by versioned addresses, so a CDN or browser cache can't serve old ones after an update.
- Resetting the password keeps the 2FA you already set up.

### Fixed
- A muted project still got alerts from chats that had moved to another folder or ran in a worktree.
- The sign-in page said "missing header" after an update until the page was reloaded; it now says to reload.

## 1.1.0 (2026-11-25)

### Added
- **Phone push notifications**: each device turns them on from the menu and gets the same alerts as WhatsApp, even with the app closed. Web Push is implemented on `node:crypto` (RFC 8291 / 8292), with no libraries.
- **Search** across every chat, inside one chat, and a hit shown in context. Only prompts and replies are indexed (`data/search/`).
- **Changes tab**: the project's uncommitted git changes, with a coloured diff per file.
- **Files tab** (`HANDOFF_FILE_BROWSER=true`): browse the session's folder, find files by name, code colouring, Markdown preview, view images, download any file.
- **Photos** attached to a prompt (up to 4, scaled down on the phone).
- **Quiet hours** for alerts (`HANDOFF_WHATSAPP_QUIET`), with one summary afterwards, and **per-project mute**.
- **Remember me** on the sign-in page (`HANDOFF_REMEMBER_DAYS`, 30 days).
- A warning at the top of the page while WhatsApp alerts can't be delivered.
- The page reloads itself after an update (unless there's unsent text).
- `scripts/autostart.sh` for Linux (systemd) and macOS (launchd).
- CI on Windows, macOS and Linux, running the autostart scripts for real; screenshots in the README.

### Changed
- Transcripts are read without blocking the server, so a busy disk delays only the request that needs it.
- The tunnel switches from QUIC to HTTP/2 for a while when QUIC keeps failing, as on some VPNs (`HANDOFF_TUNNEL_PROTOCOL`).
- The WhatsApp sender follows the maintained Baileys 6.7 line; `npm run update:whatsapp` rebuilds it.
- Phone numbers are masked in the logs; the audit log rotates at 5 MB and can leave prompt text out (`HANDOFF_AUDIT_TEXT=false`).

### Fixed
- The tunnel watchdog restarted `cloudflared` again and again on a busy machine, mistaking stalls for sleep.

## 1.0.0 (2026-11-02)

First release: browse every Claude Code project and session from a phone, watch live, send prompts into running sessions, answer questions and approve tools, with optional WhatsApp alerts and a WhatsApp-only mode.
