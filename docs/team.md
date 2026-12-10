# Teammates

Let someone else look at your Claude sessions, or look and approve. Open **⋮ → People (teammates)**.

## Roles

| Role | Can | Can't |
|---|---|---|
| **Viewer** | Read every chat live: projects, sessions, the transcript, Overview, sub-agents, search. | Anything else. |
| **Approver** | All a viewer can, plus **approve or deny** what Claude asks to do and **answer Claude's questions**. | Start or steer Claude (prompts, stop, interrupt, compact), change settings. |

Only you (the owner) can start sessions, send prompts, change settings, use the preview, API keys,
schedules or the usage page, and see the People page. Project **files and changes** stay hidden from
teammates unless you tick "Teammates can see project files and changes" (read only).

Everything is checked on the server, not just hidden in the page: each teammate request is held against
an allow list, and anything not on it (including anything added in later versions) is the owner's.

## Inviting someone

1. **Invite someone**: their name and role. Handoff asks for your 2FA code (or password) again, as it
   hands out access.
2. You get a link, shown once. Send it to them yourself. It works once, within 7 days.
3. They open it, pick a password (10 characters or more), and are signed in. Next time they tap
   **Sign in as a teammate** and use their name and that password (no 2FA).

## Changing and removing

- **Role**: change it on the People page; it applies straight away.
- **New link**: if they forgot their password. Their old password stops working and they're signed out
  until they use the new link.
- **Remove**: they're signed out at once.
- **Sign out all devices** (owner menu) signs teammates out too.

## Who did what

Every action a teammate takes is written to the audit log (`data/audit.log`) with `"by": "<name>"`:
sign-ins, approvals, answers. **Activity** on the People page lists one person's recent actions.

People are kept in `data/team.json`: passwords as scrypt hashes, invite links only as hashes.
