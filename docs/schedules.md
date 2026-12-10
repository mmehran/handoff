# Scheduled prompts

"Every weekday at 9: run the tests and tell me what failed." Open **⋮ → Scheduled prompts** and tap
**New schedule**.

| Field | What it does |
|---|---|
| Prompt | What Claude is asked each time. |
| Project folder | Where Claude works. |
| When | **At a time, on days** (pick the weekdays), **every few hours** (1 to 24), or **once** at a date and time. Times are the laptop's local time. |
| Chat | **A new chat each time**, or **continue the same chat** (Claude keeps the context of earlier runs). |
| Model · effort · mode | As for a new session. Nobody is there to approve tools while it runs: with "Ask permissions" Claude waits for you (you get the usual approval alert); Accept edits or Bypass lets it work alone. |
| Send me the reply | When Claude has finished, its last reply (up to 1,500 characters) goes to WhatsApp and your phone, with a link to the chat. |

Each schedule shows when it runs next and how the last run went, with **Run now**, an on/off switch,
**Edit**, and a **History** of the last 20 runs.

## When a run doesn't happen

- **The laptop was off or asleep.** A run missed by less than 3 hours is made up when Handoff is
  running again; an older one is skipped and noted in the history.
- **The daily spending cap** (Usage page) has been reached: the run is refused, noted and alerted.
- **Continue the same chat**, and Claude is still busy in it, or the chat is open in Claude Desktop or a
  terminal: the run is left out rather than interrupting it, noted and alerted.
- A run still not finished after 6 hours (for example waiting for an approval) stops being tracked.

Scheduled prompts run only while Handoff runs on the laptop (see [Start automatically](autostart.md)).
They are kept in `data/schedules.json`.
