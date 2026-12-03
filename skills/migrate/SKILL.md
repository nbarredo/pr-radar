---
name: migrate
description: Use when the user upgraded PR Radar from 1.x (the artifact dashboard and pr-radar local MCP server) to the 2.x mod, wants the old PR Radar pieces cleaned up, or still sees an old "PR Radar" artifact page or a `pr-radar` server under Settings → Developer.
---

# Clean up PR Radar 1.x

PR Radar 2.x is a mod: it draws in Claude Code itself (`/prs` pane and the band above the prompt) and calls `gh` directly. The 1.x pieces are no longer used:

- the `pr-radar` local MCP server entry in the Claude desktop app's `claude_desktop_config.json`
- the `~/.pr-radar/` folder (server copy, notification settings and state)
- the published **PR Radar** artifact page (pinned in the sidebar)

`<base>` is this skill's base directory.

1. `node "<base>/scripts/legacy.mjs" check`. If `anythingLeft` is false, skip to step 3.
2. `node "<base>/scripts/legacy.mjs" remove`. It removes the config entry and the folder, and starts a 30-minute guard because the running desktop app rewrites its config from memory. Tell the user to **fully quit and reopen the Claude desktop app within 30 minutes** (File → Quit or tray → Quit; closing the window may keep it running).
3. `Artifact` `action: "list"`; if a **PR Radar** artifact exists, offer to delete it. Deleting needs the user's confirmation: if it can't be done from this session, tell them to delete it from the page's menu on claude.ai, or `/artifacts` → `d` in the terminal.
4. Point them at the mod: the PR summary above the prompt, and `/prs` for the full pane.

Notification settings from 1.x (`~/.pr-radar/config.json`) don't carry over; the mod's settings are changed with `/prs notify on|off`, `/prs bots on|off`, `/prs hide <login>`, `/prs band on|off`.
