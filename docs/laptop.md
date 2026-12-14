# Laptop: battery and keep awake

**Menu → Laptop** (or the 💻 button on the home page) shows the computer Handoff runs on:

- **Battery**: how full, plugged in or not, charging, and (on battery) roughly how long it lasts.
- **Sleep**: after how long idle it sleeps or hibernates by itself, how long it has been idle, and so
  how soon it would sleep. And what closing the lid does.
- The computer's name, how long it has been on, and free memory.

## Keep awake

A sleeping computer can't run Claude or answer your phone. Pick one:

| | |
|---|---|
| **Off** | The computer sleeps as its power settings say. |
| **While Claude works** | Awake while any session is busy or waiting for you (in Handoff, Claude Desktop or a terminal), and for 10 minutes after, so you have time to reply. |
| **Always** | Awake until you turn this off. |

The choice is kept across restarts (`data/laptop.json`).

It uses the system's own "busy, don't sleep" request, the one video players use: on Windows a small
helper calls `SetThreadExecutionState`, on macOS `caffeinate`, on Linux `systemd-inhibit`. No power
setting is changed, the screen can still turn off, and the helper ends with Handoff.

It stops **sleeping when idle**. Closing the lid, pressing the power button or choosing Sleep still
sleeps; the page says what the lid does. To keep working with the lid closed, change "When I close the
lid" in the computer's power settings yourself.

Sleep timers and the lid are read on Windows. On macOS and Linux the page shows the battery only.

## Approvals from Desktop and terminal chats

A chat open in Claude Desktop or a terminal stops at a permission dialog ("Allow Bash?") until someone
at the laptop answers. Handoff can send that question to your phone instead: it shows in Handoff like
its own approvals, with **Allow** / **Deny** on the notification itself and on WhatsApp ("yes" / "no").

On the Laptop page (tap the battery on the home page):

1. **Add hook** (once). Handoff adds a `PermissionRequest` hook to `~/.claude/settings.json`, keeping
   everything else in the file and a copy of it as `settings.json.handoff-backup`. Chats started after
   that use it; restart chats that were already open. **Remove hook** takes it out again.
2. Pick when to ask on the phone:

| | |
|---|---|
| **Off** | The laptop asks, as usual. |
| **When I'm away** | Only when nobody has touched the keyboard or mouse for a while (1 to 30 minutes, 3 by default) or the laptop is locked. |
| **Always** | Every time, until you touch the laptop. |

Nothing is decided without you. If you come back to the laptop (a key press or mouse move) while a
question waits on the phone, or nobody answers within 9 minutes, the hook lets go and the laptop shows
its own dialog. If Handoff isn't running the hook does nothing. Multiple-choice questions stay on the
laptop, and "Allow all edits" is offered only for Handoff's own runs.

How it works: Claude Code runs `scripts/permission-hook.js` just before it would show a dialog. The
script asks the Handoff server on `127.0.0.1` with a secret kept in `data/hook.json` (readable by you
only; the address refuses anything coming through the tunnel) and prints Claude Code's decision when
you answer. Handoff's own runs are skipped: they already ask through Handoff. "Away" is told from
Windows' last-input time; on macOS and Linux use **Always**.

## Self-repair

On by default (Laptop page → Self-repair). Handoff watches its two links to you and fixes what it can:

- **The tunnel** (your own domain). cloudflared is already restarted by its watchdog when it loses
  Cloudflare or https://your-domain stops reaching this server. When Handoff was unreachable for more
  than a minute you get "Handoff is reachable again" (how long, why, whether the tunnel was restarted)
  on WhatsApp and your phone, which both go out from the laptop rather than through the tunnel. Still
  down after 10 minutes: said once.
- **The WhatsApp sender** (the `handoff-whatsapp` Docker container). Stopped, or running but cut off
  from WhatsApp for 2 minutes: the container is started or restarted, and Docker Desktop is started if
  Docker itself isn't running. Tries again after 5, 15 and 60 minutes, then says it couldn't. When it
  works again you get a WhatsApp message. An **unlinked** phone can't be fixed by a restart: a phone
  notification says to scan the QR again (`http://127.0.0.1:7870/qr` on the laptop).

The last repairs are listed on the Laptop page (`data/repairs.json` keeps 30). Only a sender on this
computer is restarted; with `HANDOFF_WHATSAPP_URL` pointing elsewhere, problems are only reported.
