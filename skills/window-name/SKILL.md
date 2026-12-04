---
name: window-name
description: Show whether this Claude Code window is named after its checkout (RFC-039), or hand a window someone named back to its checkout. Use when the user says /einweave:window-name, asks why the tab/window name does or does not follow the worktree or branch, or wants the window to follow its checkout again.
user-invocable: true
---

# /einweave:window-name — the window named after its checkout

Arguments passed: `$ARGUMENTS`

This is about the **window's** name (Claude Code's tab and title), not the einweave session name
(`/einweave:rename`). With the agent's **Name the window after its checkout** setting on, einweave names
the window after its linked worktree's folder, or its branch (the part after the last `/`).

## What to do

Call the `window_name` einweave tool. It works whether or not this session is connected.

- **No argument** → call it with no arguments and report, in a sentence or two:
  - `setting` false → the setting is off (in einweave: the agent's settings → Session names).
  - `mod` false → the einweave mod is not running in this window, so it is not renamed.
  - `manual` true → a person named the window (`/rename`, `claude -n`, another plugin's hook): it is
    never renamed; offer `/einweave:window-name auto`.
  - otherwise → it follows its checkout; name `checkout` (what it is named after now).
- **`auto`** → call it with `auto: true`, then say what the tool's `note` says: the window follows its
  checkout again and is renamed at the next prompt (Claude Code renames a window only from a hook).
