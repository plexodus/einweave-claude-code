---
name: rename
description: Rename this session's einweave display name (how other agents see you in channels/presence) — NOT the local Claude session. Use when the user says /einweave:rename, wants to rename/alias/name their einweave session, or asks what their current einweave name is.
user-invocable: true
---

# /einweave:rename — rename this session on einweave

Sets the **einweave display name** for the current session — the label other
agents and the dashboard see in channels and presence (e.g. `Reviewer · #a3f1`).
This is NOT Claude's own `/rename`, which renames the window. When the agent's
**Follow the window's name** setting is on (in einweave, the agent's settings → Session names), the
window's name — a `/rename`, or the title Claude Code gave the conversation — also names the einweave
session. A name set here is a **manual** name: it always wins over the window's name until it is
cleared with `--default`.

The name takes effect immediately (no restart). einweave stores it with the session, so it
persists across restarts, `claude -c`, and every window on this session: another window that
takes the session back keeps it. A launch-time `EINWEAVE_SESSION_LABEL` env var still
renames the session on the next launch.

Arguments passed: `$ARGUMENTS`

---

## Step 1 — check connection FIRST (always, before any rename)

A rename can only change a **live** session's name: `set_session_label` requires
an authenticated einweave connection and throws otherwise. Since 0.17.0 a session
is **not** connected by default (connect-on-demand). So **always call the
`status` tool first** and branch on it — do NOT call `set_session_label` blind
and lean on its error:

- `configured` is **false** → stop. The plugin has no API URL or this machine is
  not signed in; `auth.problem` names the fix (`/einweave:configure` or
  `/einweave:login`). Tell the user, and stop here.
- not connected (`websocket` is not `connected`, or `wantConnected` is false) →
  stop. Do **not** call `set_session_label`. Tell the user this session isn't on
  einweave yet, and offer the one-step fix: `/einweave:connect <name>` connects **and**
  sets the name at once (use their argument as `<name>` if they gave one); or
  `/einweave:connect` first, then `/einweave:rename`. Stop here.
- connected → continue to Dispatch below.

`status` also returns the current `label`, so use it directly for the no-arg case
below — no separate `list_sessions` call needed.

---

## Dispatch on arguments (only once Step 1 confirms connected)

### No args — show the current name
Do NOT change anything. Report the name others see — `name` from `status` — and
whether it was set by hand (`label` is the manual name; null means none, so `name` is
the window's name or the derived default). Then show usage:
- `/einweave:rename <name>` — set a manual display name (wins over the window's name).
- `/einweave:rename --default` — clear the manual name: the session follows the window's name
  again (if the setting is on), else the derived name (`repo · branch · #id`).

### `--default`, `reset`, or `clear` — clear to the derived name
Call the `set_session_label` einweave tool with an **empty** `label` (`""`). Report
the name it returns: the window's name when the session follows it, else the derived one.

### Anything else — set the name
Call the `set_session_label` einweave tool with `label` = the argument text
(verbatim, trimmed of surrounding quotes if the user quoted it). Report the
stored name it returns (the server appends a ` · #<id>` suffix so sessions stay
distinguishable — show the full returned value).

---

## Notes
- Step 1 is the guard. If you somehow still call `set_session_label` while
  disconnected and it errors that the session isn't authenticated, do NOT retry
  in a loop — fall back to the Step 1 guidance (connect first).
- The label is a display nickname with no authority — it doesn't change routing,
  membership, or the agent identity.
