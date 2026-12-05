# PR Radar

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview) that keeps your open GitHub pull requests in view while you work, in the Claude desktop app's Code tab and in the terminal.

It refreshes every 5 minutes through your local `gh` login, so there are no tokens to manage. With several sessions open, only one of them calls GitHub each interval, and each update notifies you once.

## Features

**Seeing your PRs**
- **A line above the prompt in every session:** each open PR you authored, worst first, with a colored status (🔴 needs action, 🟡 waiting, 🟢 ready to merge) and an **Open** button. [More](docs/USAGE.md#the-line-above-the-prompt)
- **A `/prs` pane on the right** with a card per PR, grouped under **Needs action**, **Waiting** and **Ready to merge**. Cards fold to three lines and open with **▸**; the ones that need action start open. Opening the pane fetches again when its data is more than a minute old. [More](docs/USAGE.md#the-pane)
- **Everything about a PR on its card:** headline, title, tickets, size, comment count, last update, status chips for checks, reviews, merge state and unresolved threads, and each failing check linked to its run. [More](docs/USAGE.md#reading-a-pr-card)
- **The latest comments** as one-line previews. **Expand** shows one in full, formatted as on GitHub, and its header links straight to that comment. [More](docs/USAGE.md#comments)
- **Only open PRs:** a PR GitHub's search still lists after it closed or merged is left out.
- **Ask Claude:** the mod's `prs` tool lets you ask "how are my PRs?" in any session. [More](docs/USAGE.md#asking-claude)

**Acting on them**
- **A merge button** on PRs that are ready. It uses your usual merge method for the repo, asks you to confirm, and only merges the exact commit you saw. [More](docs/USAGE.md#merging)
- **Mark ready for review** takes a draft PR out of draft. [More](docs/USAGE.md#reading-a-pr-card)
- **Autofix:** when people or Copilot leave new review comments on a PR whose branch a Code session has checked out, PR Radar runs `/pr-radar:autofix` there (or a command of your own). It applies clear fixes and declines wrong Copilot suggestions on its own, and asks you about the rest. [More](docs/USAGE.md#fixing-review-comments-in-the-session)
- **Copy for Teams** copies a review request for the PR, with its ticket, ready to paste in Teams. It can run your own script for rich text. [More](docs/USAGE.md#sharing-a-pr-in-teams)
- **Focus** switches the desktop app to the session that opened the PR. [More](docs/USAGE.md#reading-a-pr-card)

**Keeping it focused**
- **This session's PRs:** a session that opened PRs shows only those and its sub-sessions' PRs, with **Show all** for the rest. [More](docs/USAGE.md#filtering-and-hiding-prs)
- **Tickets:** set your ticket format once (Azure DevOps, Jira or Linear, GitHub issues, or a regex) and filter the pane by ticket. A sub-session's PRs sit under its parent session's ticket, and tickets can link to your tracker. [More](docs/USAGE.md#filtering-and-hiding-prs)
- **Hide** takes a PR out of the pane, the line and notifications. PRs from sessions you filed under **Postponed** or **Old** in the desktop app's sidebar leave the pane and the line too (their notifications still arrive). [More](docs/USAGE.md#filtering-and-hiding-prs)
- **Only some organizations:** `/prs org <org>` limits the list to the GitHub organizations you name. [More](docs/USAGE.md#settings)

**Staying informed**
- **Notifications** when someone comments, requests changes or approves: a toast in Claude Code and a desktop notification. A pulsing **NEW** badge marks new comments in the pane. Your own comments, bots (unless you turn them on) and accounts you hide never notify. [More](docs/USAGE.md#notifications)
- **Small animations:** a spinner while refreshing or merging, the **NEW** badge fading after a minute, cards whose border takes their status color on hover, and a ✓ Merged flourish. In the desktop app the badge and spinners hold still, because redrawing the pane every frame there makes clicks miss.

<table>
<tr>
<td><img src="docs/images/desktop-pane.png" alt="PR Radar in the desktop app's Code tab" width="330"></td>
<td><img src="docs/images/pane.png" alt="PR Radar docked on the right in the terminal" width="560"></td>
</tr>
<tr>
<td align="center">Desktop app (Code tab)</td>
<td align="center">Terminal (fullscreen layout)</td>
</tr>
</table>

**New here?** Read the [usage guide](docs/USAGE.md), with screenshots of each part.

- [Requirements](#requirements) · [Install](#install): [let Claude do it](#let-claude-install-it) · [macOS](#macos) · [Windows](#windows) · [Linux](#linux)
- [Use it](#use-it) ([full usage guide](docs/USAGE.md)) · [Upgrading from 1.x](#upgrading-from-1x) · [How it works](#how-it-works) · [Troubleshooting](#troubleshooting) · [Development](#development)

## Requirements

| | Check it with |
|---|---|
| **Claude desktop app** whose Code tab runs **Claude Code 2.1.287 or later**. On Linux that's app build **2.19675.1** or newer. | In a Code session, type `/status` and read the Claude Code row |
| **Claude Code CLI** (`claude`), signed in, to install the plugin | `claude --version`, `claude auth status` |
| **GitHub CLI** (`gh`), signed in | `gh auth status` |
| **Git**, to download the plugin | `git --version` |
| **Access to this repo**, if it's private | You can open https://github.com/nbarredo/pr-radar |

The desktop app runs its own copy of Claude Code, separate from your terminal's `claude`, and updates it only when the app itself updates. Older app builds run the mod but can't draw its pane or band. There, `/prs` answers with your PRs as text instead. **Update the app first.**

Mods run in the desktop app's **Code** tab and in the terminal. They don't run in regular claude.ai chats or WSL sessions.

## Install

**Step 0, only if the repo is private:** ask the repo's owner to give your GitHub account access, then accept the invite from your email or https://github.com/notifications.

### Let Claude install it

Already have the Claude desktop app or the `claude` CLI? After Step 0, open a Code session (the desktop app's **Code** tab, or `claude` in a terminal), paste this prompt, and Claude does the rest for your OS. It asks before running each command, and hands you anything that needs your password or a browser sign-in.

```text
Install the PR Radar mod for Claude Code from https://github.com/nbarredo/pr-radar, following the Install section of its README for my operating system:

1. Detect my OS. Check what I already have: the Claude desktop app and its Claude Code version (it needs 2.1.287 or later; on Linux, app build 2.19675.1 or newer), gh, git and the claude CLI. Install only what's missing, with my OS's package manager (Homebrew on macOS, winget on Windows, apt, dnf or pacman on Linux).
2. For anything that needs my password, a browser sign-in or a restart (sudo, updating the desktop app, gh auth login, signing in to claude with /login), give me the exact command or steps to do it myself in my own terminal, and wait until I say it's done. Don't try to work around it.
3. Check gh auth status and claude auth status, run gh auth setup-git, then check I can see the repo with gh repo view nbarredo/pr-radar. If I can't, stop and tell me to ask the repo's owner for access.
4. Run claude plugin marketplace add nbarredo/pr-radar and claude plugin install pr-radar@pr-radar. If it's already installed, run claude plugin marketplace update pr-radar and claude plugin update pr-radar@pr-radar instead.
5. From a folder that isn't a plugin, run claude plugin test and explain the result using the README's Troubleshooting section.
6. Finish by telling me how to fully quit and reopen the desktop app on my OS, and what I should see afterwards: the PR Radar line above the prompt in a new Code session, and /prs to open the pane.
```

Prefer doing it yourself? Follow the steps for your OS below.

### macOS

1. **Install or update the Claude desktop app** from https://claude.ai/download. If you already have it, choose **Claude → Check for Updates…** and restart the app.
2. **Install the tools** in Terminal (this uses [Homebrew](https://brew.sh); skip what you already have):
   ```bash
   brew install gh git
   ```
   ```bash
   curl -fsSL https://claude.ai/install.sh | bash
   ```
3. **Sign in:**
   ```bash
   gh auth login
   ```
   ```bash
   gh auth setup-git
   ```
   ```bash
   claude auth status
   ```
   If that says `"loggedIn": false`, run `claude` once and sign in with `/login`.
4. **Install the plugin:**
   ```bash
   claude plugin marketplace add nbarredo/pr-radar
   ```
   ```bash
   claude plugin install pr-radar@pr-radar
   ```
5. **Use it:** quit the app with **⌘Q** and reopen it, then open a **new** Code session. See [Use it](#use-it).

### Windows

1. **Install or update the Claude desktop app** from https://claude.ai/download. The app updates itself; if it offers an update, accept it and restart. To be sure the new version is running, right-click the Claude icon in the system tray, choose **Quit**, and reopen it.
2. **Install the tools** in PowerShell (skip what you already have), then **open a new PowerShell window** so the new commands are on your PATH:
   ```powershell
   winget install --id GitHub.cli -e
   ```
   ```powershell
   winget install --id Git.Git -e
   ```
   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```
3. **Sign in:**
   ```powershell
   gh auth login
   ```
   ```powershell
   gh auth setup-git
   ```
   ```powershell
   claude auth status
   ```
   If that says `"loggedIn": false`, run `claude` once and sign in with `/login`.
4. **Install the plugin:**
   ```powershell
   claude plugin marketplace add nbarredo/pr-radar
   ```
   ```powershell
   claude plugin install pr-radar@pr-radar
   ```
5. **Use it:** quit Claude from the system tray icon and reopen it, then open a **new** Code session. See [Use it](#use-it).

### Linux

1. **Install or update the Claude desktop app** (Ubuntu, Debian, Pop!_OS and other apt-based distributions). If you don't have it yet, install it from Anthropic's apt repository following https://claude.ai/download. If you already have it, update **only** the app:
   ```bash
   sudo apt update && sudo apt install --only-upgrade claude-desktop
   ```
   Check you're on **2.19675.1 or newer**, since earlier Linux builds can't draw mod panes:
   ```bash
   dpkg -l claude-desktop | tail -1
   ```
2. **Install the tools.** For `gh` on Debian/Ubuntu/Pop!_OS, follow the apt steps at https://github.com/cli/cli/blob/trunk/docs/install_linux.md (Fedora: `sudo dnf install gh`; Arch: `sudo pacman -S github-cli`). Then install git and the Claude Code CLI:
   ```bash
   sudo apt install git
   ```
   ```bash
   curl -fsSL https://claude.ai/install.sh | bash
   ```
3. **Sign in:**
   ```bash
   gh auth login
   ```
   ```bash
   gh auth setup-git
   ```
   ```bash
   claude auth status
   ```
   If that says `"loggedIn": false`, run `claude` once and sign in with `/login`.
4. **Install the plugin:**
   ```bash
   claude plugin marketplace add nbarredo/pr-radar
   ```
   ```bash
   claude plugin install pr-radar@pr-radar
   ```
5. **Use it:** fully quit the app (**File → Quit** or the tray icon's **Quit**; `pgrep -f claude-desktop` should print nothing), reopen it, then open a **new** Code session. See [Use it](#use-it).

### Updating

If you installed PR Radar from another copy of this repository before, switch to this one first:

```bash
claude plugin marketplace remove pr-radar
```
```bash
claude plugin marketplace add nbarredo/pr-radar
```
```bash
claude plugin install pr-radar@pr-radar
```

Otherwise:

```bash
claude plugin marketplace update pr-radar
```
```bash
claude plugin update pr-radar@pr-radar
```

Then open a new Code session, or run `/reload-plugins` in one that's already open.

## Use it

![The PR Radar line above the prompt](docs/images/band.png)

The [usage guide](docs/USAGE.md) walks through the band, the pane, PR cards, comments, merging and notifications with screenshots.

| Type | What it does |
|---|---|
| `/prs` | Opens the PR Radar pane on the right (or click **Open** on the line above the prompt) |
| `/prs refresh` | Fetches now instead of waiting for the 5-minute refresh |
| `/prs org <org>` / `org all` | Shows only your PRs in that GitHub organization (several allowed, e.g. `/prs org my-company other-org`); `all` shows every org again. `/prs org` alone shows the current setting. |
| `/prs band on` / `off` | Shows or hides the line above the prompt |
| `/prs notify on` / `off` | Turns notifications on or off |
| `/prs autofix on` / `off` | When new review comments (from people or Copilot) arrive on a PR whose branch a Code session has checked out, runs `/pr-radar:autofix <PR>` in that session: it plans a fix or a reply for each comment, applies clear fixes and declines wrong Copilot suggestions without asking, and asks you about the rest. On by default. |
| `/prs autofix-command <command>` / `autofix-command default` | Runs another command or skill instead of `/pr-radar:autofix`, with the PR's link, such as your own review-comment skill. `default` goes back to `/pr-radar:autofix`. |
| `/prs teams-script <path>` / `teams-script off` | Has **Copy for Teams** run your own script, as `bash <script> Org/Repo#7 --copy`, to copy a richer message (rich text, say). The path is absolute or starts with `~/`. The script gets the GitHub token of the account PR Radar shows in `GH_TOKEN`. It counts as copied when it exits 0 and says `copied` on stderr; otherwise PR Radar copies its plain-text message. |
| `/prs tickets <format>` / `tickets off` | How your tickets look, so PR Radar can group PRs by ticket: `ado` (Azure DevOps, `AB#123`), `jira` (Jira or Linear, `ABC-123`), `github` (`#123`), or a regex whose match is the ticket. PR Radar asks for it the first time it runs; until it's set, PRs aren't grouped by ticket. `/prs tickets` alone shows the current setting. |
| `/prs ticket-url <link>` / `ticket-url off` | Makes tickets links. The link is an `https` address with `{ticket}` (the ticket as written) or `{number}` (its digits) in it, such as `https://acme.atlassian.net/browse/{ticket}` or `https://dev.azure.com/<organization>/_workitems/edit/{number}`. Until it's set, tickets show as text. |
| `/prs bots on` / `off` | Also notifies on bot comments (CI, Sonar, Copilot). Off by default. |
| `/prs debug` | Shows where this session can draw and what the app answered when `/prs` asked for a pane. Useful when the pane or band doesn't appear. |
| `/prs hide <login>` / `unhide <login>` | Hides an account's comments from the pane and notifications. `github-actions` is hidden by default. |

In a session that opened PRs, the pane and the band show only those and its sub-sessions' PRs; **Show all** lists every PR. In the pane, **Tickets ▾** shows only the PRs of the tickets you tick (in the title or branch, in the format you set with `/prs tickets`; `/prs ticket-url` links them), with a sub-session's tickets nested under its parent session's ticket, **Hide** on a card takes a PR out of the pane, the band and notifications, **Focus** switches the desktop app to the session that opened the PR, **Copy for Teams** copies a review request to paste in Teams, and **Mark ready for review** takes a draft PR out of draft. See [Filtering and hiding PRs](docs/USAGE.md#filtering-and-hiding-prs).

Claude can read the same report through the mod's `prs` tool, so asking "how are my PRs?" in any session works too.

**In the terminal**, the pane docks on the right only in Claude Code's fullscreen layout: run `/tui fullscreen` once (it's saved; `/tui default` switches back). In the classic layout it opens above the prompt, and PR Radar suggests the switch once per session. To focus the line above the prompt from the keyboard, press Ctrl+X then Tab, then Enter on **Open**.

The line above the prompt appears in every Code session; click **Open** on it, or type `/prs`, to open the pane. In an app build too old to draw mod panes, `/prs` answers in the conversation with the same information as text, so update the app. Before answering, it fetches if its data is over a minute old, or waits up to 30 seconds for another session that's already fetching.

In the pane, press **r** to refresh, click a PR's name or a failing check to open it on GitHub, click a comment's header to jump straight to that comment, and **Expand** to read it in full. Relative links inside GitHub comments are rewritten to full GitHub URLs so they open from the pane.

Your own comments never notify. Settings are shared by every session on your machine and kept between sessions.

## Upgrading from 1.x

1.x was an artifact page plus a local MCP server registered in the desktop app's config. 2.x doesn't use either. While the old `pr-radar` server is still configured, the mod's `prs` tool for Claude can't register (they share a name); everything else works. After updating the plugin, ask Claude to **"clean up PR Radar 1.x"** (or run `/pr-radar:migrate`). It removes the old server entry and `~/.pr-radar`, and offers to delete the old pinned PR Radar page. Then fully quit and reopen the desktop app.

```bash
claude plugin marketplace update pr-radar
```
```bash
claude plugin update pr-radar@pr-radar
```

## How it works

- `hooks/register.js` is the mod. It draws the line above the prompt (`AbovePrompt`) and the `/prs` pane (`Pane`), registers `/prs`, and runs a one-minute timer.
- On each tick a session uses the cache in the mod's shared store if it's younger than 5 minutes (1 minute when you open the pane). Otherwise it takes a short lease in the store, fetches with `gh api graphql`, works out what's new since the last fetch, notifies, and saves the result for every other session. A session runs one fetch at a time: a refresh asked for while one runs waits for it, and a forced one (Refresh, after a merge or Mark ready) fetches again once it ends. Between fetches, a session on one of your PRs' branches asks GitHub for that PR's `updated_at` and fetches at once when it's newer than the cache, so autofix starts within about a minute.
- After each fetch, the session reads the desktop app's session records (only those that changed) to work out sub-sessions, openers and parked PRs, and shares the result through the store. A session that finds one built with another ticket format, or by an older PR Radar in another session, reads the records itself.
- `hooks/github.js` holds the pure parts: the GraphQL query, turning a PR into what's drawn, merge eligibility, comment markdown cleanup, and change detection.
- Merging runs `gh pr merge <n> --repo <repo> --squash|--merge|--rebase --match-head-commit <sha>`, so a push after the pane loaded makes GitHub refuse the merge.
- Desktop notifications use `notify-send` (Linux), `osascript` (macOS) or a PowerShell toast (Windows). If none is available, the in-app toast still shows.

## Troubleshooting

**Nothing appears above the prompt and `/prs` isn't a command.** Check whether mods can load for you. Run this in your shell, from any folder that isn't a plugin:

```bash
claude plugin test
```

- `no hooks module to load`: mods can load. Run `/plugin` in a terminal session and check that `pr-radar` is installed and enabled.
- `hooks modules are turned off here`: a setting blocks mods, usually `disableAllHooks` in `~/.claude/settings.json` or your organization's policy.
- `hooks modules are turned off in this process`: the cached remote switch says off. If your terminal `claude` isn't signed in (`claude auth status`), run `claude`, sign in with `/login`, and try again. Otherwise mods are switched off for your account right now.
- `hooks modules are not turned on in this build yet (early access)`: this Claude Code predates 2.1.287. Update it (the desktop app: update the app).

The desktop app's Code tab runs its own Claude Code, not your terminal's. Type `/status` in a Code session to see its version.

**PR Radar shows no open PRs, but you have some.** PR Radar shows the GitHub account it first saw, and runs `gh` with that account's own token, even when you switch `gh` to another account (`gh auth switch`). If `gh` isn't signed in to that account any more, it falls back to the active one, which may not see those PRs. `/prs debug` shows `accountToken`: `found`, or why `gh` had none. Run `gh auth status` and sign in to the account shown in the pane's header (`@login`).

**`/prs` answers with text instead of opening a pane.** Your desktop app build can't draw mod panes. Update the app (see [Install](#install) for your OS) and open a new Code session. `/prs debug` shows what the app reported.

**The line above the prompt shows in one session but not another.** The desktop app currently draws a mod's band in one chat at a time ([anthropics/claude-code#99265](https://github.com/anthropics/claude-code/issues/99265)). Type `/prs` in the other session.

**The pane says `gh` wasn't found or a refresh failed.** Run `gh auth status`. If `gh` is installed somewhere unusual, make sure it's on the PATH Claude Code starts with.

**No desktop notifications.** On macOS, allow notifications for "Script Editor" in System Settings → Notifications. On Windows, allow them for Windows PowerShell. The in-app toast still appears either way.

## Development

```bash
claude plugin validate .
```
```bash
claude plugin test
```
```bash
node --test tests/*.node.test.mjs
```

`claude plugin validate` lists the events the mod hooks and every mods API call it makes. `claude plugin test` runs `tests/pr-radar.test.ts` with stubbed `gh` calls. The Node tests cover `hooks/github.js` without Claude Code. To work on the mod with hot reload, start Claude Code with `claude --plugin-dir .` from this directory.

Written against Claude Code 2.1.288.
