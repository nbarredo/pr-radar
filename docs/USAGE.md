# Using PR Radar

A tour of what PR Radar shows and what you can do with it. Not installed yet? See [Install](../README.md#install).

The screenshots use made-up demo PRs. PR Radar looks the same in the desktop app's Code tab and in the terminal, just drawn in each one's style; see [In the desktop app](#in-the-desktop-app) for the app's version.

- [In the desktop app](#in-the-desktop-app)
- [The line above the prompt](#the-line-above-the-prompt)
- [The pane](#the-pane)
- [Reading a PR card](#reading-a-pr-card)
- [Filtering and hiding PRs](#filtering-and-hiding-prs)
- [Sharing a PR in Teams](#sharing-a-pr-in-teams)
- [Fixing review comments in the session](#fixing-review-comments-in-the-session)
- [Comments](#comments)
- [Merging](#merging)
- [Notifications](#notifications)
- [Asking Claude](#asking-claude)
- [Settings](#settings)
- [Terminal tips](#terminal-tips)

## In the desktop app

In the Code tab, the line sits right above the message box and the pane opens on the right side of the window.

![The PR Radar line above the desktop app's message box](images/desktop-band.png)

<table>
<tr>
<td><img src="images/desktop-pane.png" alt="The PR Radar pane in the desktop app" width="400"></td>
<td><img src="images/desktop-actions.png" alt="An expanded comment and the merge confirmation in the desktop app" width="400"></td>
</tr>
<tr>
<td align="center">The pane</td>
<td align="center">A comment expanded, and a merge waiting for Confirm</td>
</tr>
</table>

Everything below works the same in both. The rest of the screenshots are from the terminal.

## The line above the prompt

Every Code session shows a line above the prompt with each open PR you authored, worst first:

![The PR Radar line above the prompt](images/band.png)

The dot shows what the PR needs:

| Dot | Meaning | Shown when |
|---|---|---|
| 🔴 | Needs you | checks failing, changes requested, or merge conflicts |
| 🟡 | Waiting on someone else | checks running, unresolved threads, draft, awaiting review, or blocked |
| 🟢 | Ready | approved, checks green, nothing blocking: ready to merge |

Click **Open**, or type `/prs`, to open the pane.

## The pane

![The PR Radar pane docked on the right](images/pane.png)

The top of the pane has your GitHub login, when it last refreshed, and how many PRs are open. Below that are the PRs' cards, grouped under a heading per status with its count: **Needs action**, then **Waiting**, then **Ready to merge**. A status with no PRs gets no heading.

- **Refresh:** press **r** in the pane (or click **Refresh**) to fetch now. Otherwise it refreshes every 5 minutes, and opening the pane fetches again when its data is more than a minute old, so a PR that changed elsewhere (out of draft, say) shows as it is now.
- **Close:** press **Esc** or click **✕**. The line above the prompt stays.
- **Open on GitHub:** click a PR's name, a failing check, or a comment's header.
- **Open or fold a card:** click the **▸** at its top right to see everything about the PR, and **▾** to fold it back to three lines. Cards that need action start open, and so does every card when the list has three PRs or fewer. After that a card stays as it is, or as you set it, until the session ends; a folded card opens by itself only when its PR comes to need action.

## Reading a PR card

A folded card shows the first three lines below, and its merge or **Mark ready for review** button when it has one. An open card has, from top to bottom:

1. **Status dot, repo and number, and the headline:** the single most important thing about the PR, colored like the dot.
2. **Title** in bold, without its leading ticket.
3. **Ticket, size, comments and last update:** the PR's tickets, lines added and removed, how many comments it has (`10+` from ten up), and when it last changed, as in `AB#1090 · +120 −8 · 💬 3 · updated 2h ago`. A folded card with a new comment shows **NEW** at the start of this line.
4. **Status chips:**

   | Chip | Meaning |
   |---|---|
   | `✓ 3 checks passed` / `◐ 1/2 checks running` / `✗ 1/3 checks failing` | CI on the latest commit |
   | `✓ approved by …` / `↻ changes requested by …` / `👀 waiting on …` | Reviews, and who was asked to review |
   | `⬆ mergeable` / `⛔ merge blocked` / `behind base branch` / `conflicts` | What GitHub says about merging |
   | `💬 2 unresolved` | Review threads nobody has resolved yet |

5. **Failing checks**, one per line, each linking to its run.
6. **Actions:** on the left, the merge button on PRs that are ready (see [Merging](#merging)), or **Mark ready for review** on a draft, which takes the PR out of draft on GitHub and refreshes. On the right, **Focus**, **Copy for Teams** and **Hide** (see [Sharing a PR in Teams](#sharing-a-pr-in-teams) and [Filtering and hiding PRs](#filtering-and-hiding-prs)). **Focus** switches the desktop app to the session that opened the PR. It shows only when the app recorded that session (or a session is named after the PR's ticket), that session isn't archived, it isn't the one you're in, and the pane is the desktop app's.
7. **Comments** (see [Comments](#comments)).

Under the pointer, a card's border and its arrow take the color of the PR's status.

## Filtering and hiding PRs

- **This session's PRs:** in a session that opened PRs, the pane and the line above the prompt show only those, plus the ones opened in sub-sessions started from it, and the pane says **N open in this session**. **Show all** beside it lists every PR, with the Tickets filter; **This session** goes back. A session that opened no open PR shows them all. Like sub-sessions, this comes from the Claude desktop app's session records; the choice lasts until the session ends, and the `prs` tool still reports every PR.
- **Tickets ▾**, beside the PR count at the top of the pane, lists the tickets of your PRs: each ticket in a PR's title, or in its branch name (`feature/AB#123-x`, `claude/ab123-x`) when the title has none. Tick one or more to show only their PRs. **No ticket** collects PRs that name none, and **Show all tickets** clears the ticks. Each card shows its tickets too.
- **Ticket format:** the first time PR Radar runs, it asks how your tickets look. Run `/prs tickets ado` for Azure DevOps (`AB#123`, also `ab123` in a branch), `/prs tickets jira` for Jira or Linear keys (`ABC-123`), `/prs tickets github` for issue numbers (`#123`), or `/prs tickets <regex>` for anything else, where the whole match is the ticket. Write the regex without slashes or flags; it's case-sensitive, as is the `jira` preset, so `shop-12` in a branch isn't `SHOP-12`. Until a format is set, no tickets are found. Changing it clears the ticks. Then run `/prs ticket-url <link>` once to make tickets links, with `{ticket}` or `{number}` in the link where the ticket goes: `https://acme.atlassian.net/browse/{ticket}`, or `https://dev.azure.com/<organization>/_workitems/edit/{number}` for Azure DevOps.
- **Sub-sessions:** a PR opened in a sub-session (one started from another session, such as a task's session started from its story's) is listed under the ticket of the session it was started from, indented. Tick that parent ticket to show the PRs of all its children at once. The parent's ticket is read from its session title (`AB#1080 …`; with the `ado` format also a bare number as in `Session 10010`). PR Radar works this out from the Claude desktop app's own session records on your machine, so it needs no Azure DevOps access; a PR that wasn't opened from a sub-session stays at the top level.
- **Hide** on a card takes that PR out of the pane and the line above the prompt, and stops its notifications. The pane ends with **▸ N hidden PRs**: click it to list them, each with an **Unhide** button.
- **Postponed and Old sessions:** a PR opened from a session you filed under the **Postponed** or **Old** group in the desktop app's sidebar (or from a sub-session of one) leaves the pane and the line above the prompt. The pane ends with **Show hidden PRs from Postponed and Old (N)**: click it to list them again, and **Hide PRs from Postponed and Old** to put them away. A sub-session you filed in another group keeps its own PRs in view. A PR with no recorded session is matched to a session named after its ticket. Moving a session takes effect within a few minutes, or at once with **Refresh**; the PRs' notifications still arrive.

The ticks and hidden PRs are saved like the `/prs` settings, so every session uses them.

## Sharing a PR in Teams

**Copy for Teams** puts a review request for the PR on your clipboard, ready to paste in a Teams chat or channel:

> Hey team, I have a PR up for review. Would appreciate your feedback 🙏
>
> PR: payments-api #88 https://github.com/acme/payments-api/pull/88
> Story: AB#1234 https://dev.azure.com/acme/_workitems/edit/1234

The Story line names the PR's ticket, with its link once `/prs ticket-url` is set; a PR with no ticket has none.

To copy a richer message, such as rich text whose links survive the paste, point PR Radar at your own script with `/prs teams-script <path>`. **Copy for Teams** then runs `bash <script> Org/Repo#7 --copy`, with the GitHub token of the account PR Radar shows in `GH_TOKEN`. If the script exits 0 and says `copied` on stderr (on a line without `not`), that's what you paste; otherwise a toast says what the script reported and PR Radar copies the plain-text message above.

## Fixing review comments in the session

When new review comments arrive on one of your PRs, PR Radar runs `/pr-radar:autofix <PR link>` in the Code session that has that PR's branch checked out: a clone of the repository the branch lives in (your fork's, for a PR from a fork), on that branch, worktrees included. It runs once the session is idle, and in one session per new batch of comments, even if several sessions sit on that branch. `/pr-radar:autofix` reads the PR's open review threads, review summaries and comments, and plans a fix or a reply for each. It settles some items without asking: a fix that's plain from the comment (the reviewer spelled it out, or there's one obvious way to do it, with no design choice), and a Copilot suggestion that's wrong or doesn't apply, with no other person in that thread, which it declines with a reply saying why. Those are applied, checked, committed, pushed and replied to straight away, as long as together they stay within 8 files and 200 lines, your checkout has no uncommitted work, the repository's checks pass, and they don't touch code that another item still needs your call on. Everything else waits for your approval in plan mode: a person's comment it would decline, a point that cites the repository's own review rules, a question, or a design choice. Once you approve, it makes the fixes, commits, pushes, replies to each comment and resolves the threads it fixed. When a batch has both kinds, it settles the first kind and then asks you only about the rest. If a check fails after it made the fixes, it undoes them and asks about the whole batch. After two rounds in a row settled without you, the next one waits for your approval, so a reviewer that comments on every push can't keep it going unattended. Earlier review bodies and comments that were already answered, or that ask for nothing, are skipped without a reply. Outside bypass mode, the commands it runs to check the fixes may still ask for permission. The rules are in [`skills/autofix/SKILL.md`](../skills/autofix/SKILL.md).

- **What starts it:** comments and reviews from people with access to the repository (owners, members, collaborators) and from Copilot. Your own comments, other bots (CI, Sonar…), approvals, resolved threads and hidden PRs don't.
- **When it checks:** a session on the PR's branch asks GitHub every minute whether the PR changed, and refreshes when it did, so new comments start it within about a minute. That's one small GitHub call a minute per such session. Other sessions see new comments at the 5-minute refresh.
- **Which comments count as new:** the first time a session on the branch sees the PR, the comments already there are recorded, not run. From then on PR Radar remembers the newest comment it handled for that PR, across sessions: comments that arrive while no session is on the branch run in the next session that checks it out.
- **No session on the branch:** nothing runs; the notification still shows.
- **If it can't run**, a toast says why. If the session isn't on the PR's branch in a clone of its repository, `/pr-radar:autofix` changes nothing and says so.
- **Your own command:** `/prs autofix-command <command>` runs another command or skill instead, with the PR's link as its argument; `/prs autofix-command default` goes back.
- Turn it off with `/prs autofix off`. Comments that arrive while it's off don't run when you turn it back on.

## Comments

The last two comments show at the bottom of each open card: issue comments, reviews with text, and review-thread comments (with the file name). The newest come first, as one-line previews.

- Click **Expand** to read a comment in full, formatted like on GitHub. **Collapse** folds it again.
- Click a comment's header (`priya requested changes · 1h ago`) to open that exact comment on GitHub.
- **Show all N comments** lists up to the 10 newest.

![An expanded review comment](images/expanded.png)

Comments from `github-actions` are hidden. Hide any other noisy account with `/prs hide <login>`.

## Merging

PRs that are ready get a merge button labeled with the merge method you normally use in that repo (**Squash and merge**, **Merge** or **Rebase and merge**).

![Confirm, merging, merged](images/merge.png)

1. Click the button. It asks **Squash and merge into main?** Nothing has happened yet.
2. Click **Confirm**, or **Cancel** to back out.
3. A spinner shows while `gh` merges, then **✓ Merged 🎉**.

The merge is pinned to the commit you were looking at. If someone pushed after the pane last refreshed, GitHub refuses the merge and the card shows why, so you never merge code you haven't seen.

## Notifications

When someone comments, requests changes or approves one of your PRs, PR Radar tells you in two ways:

- a toast in Claude Code, and
- a desktop notification, for when Claude isn't in front.

The comment also gets a blue **NEW** badge in the pane, which fades after a minute. While its card is folded, the badge shows on the card instead.

![A comment notification and the NEW badge](images/notify.png)

Your own comments never notify. Bot comments (CI, Sonar, Copilot) don't either, unless you turn them on with `/prs bots on`. With several sessions open, you're notified once, not once per session.

## Asking Claude

Claude can read the same report, so you can ask it in plain words in any session:

> how are my PRs doing?

> which of my PRs need me right now?

> summarize the review feedback on payments-api#88

## Settings

Type these in any Code session. They apply to every session on your machine and are remembered.

| Command | What it does |
|---|---|
| `/prs` | Opens the pane |
| `/prs refresh` | Fetches now |
| `/prs org <org>` / `org all` | Shows only your PRs in that GitHub organization (several allowed, e.g. `/prs org my-company other-org`); `all` shows every org again. `/prs org` alone shows the current setting. |
| `/prs band on` / `off` | Shows or hides the line above the prompt |
| `/prs notify on` / `off` | Turns notifications on or off |
| `/prs autofix on` / `off` | When new review comments (from people or Copilot) arrive on a PR whose branch a Code session has checked out, runs `/pr-radar:autofix <PR>` in that session: it plans a fix or a reply for each comment, applies clear fixes and declines wrong Copilot suggestions without asking, and asks you about the rest. On by default. |
| `/prs autofix-command <command>` / `autofix-command default` | Runs another command or skill instead of `/pr-radar:autofix`, with the PR's link, such as your own review-comment skill. `default` goes back to `/pr-radar:autofix`. |
| `/prs teams-script <path>` / `teams-script off` | Has **Copy for Teams** run your own script, as `bash <script> Org/Repo#7 --copy`, to copy a richer message (rich text, say). The path is absolute or starts with `~/`. The script gets the GitHub token of the account PR Radar shows in `GH_TOKEN`. It counts as copied when it exits 0 and says `copied` on stderr; otherwise PR Radar copies its plain-text message. |
| `/prs tickets <format>` / `tickets off` | How your tickets look, so PR Radar can group PRs by ticket: `ado` (Azure DevOps, `AB#123`), `jira` (Jira or Linear, `ABC-123`), `github` (`#123`), or a regex whose match is the ticket. PR Radar asks for it the first time it runs; until it's set, PRs aren't grouped by ticket. `/prs tickets` alone shows the current setting. |
| `/prs ticket-url <link>` / `ticket-url off` | Makes tickets links. The link is an `https` address with `{ticket}` (the ticket as written) or `{number}` (its digits) in it, such as `https://acme.atlassian.net/browse/{ticket}` or `https://dev.azure.com/<organization>/_workitems/edit/{number}`. Until it's set, tickets show as text. |
| `/prs bots on` / `off` | Also notifies on bot comments (off by default) |
| `/prs hide <login>` / `unhide <login>` | Hides an account's comments from the pane and notifications |
| `/prs debug` | Shows what the app reported, for troubleshooting |

## Terminal tips

- **Dock the pane on the right:** in the terminal, the pane opens on the right only in Claude Code's fullscreen layout. Run `/tui fullscreen` once; it's saved, and `/tui default` switches back. In the classic layout the pane opens above the prompt, and PR Radar suggests the switch the first time you open it in a session.
- **From the keyboard:** press **Ctrl+X** then **Tab** to focus the line above the prompt, then **Enter** on **Open**.
- **Mouse:** clicking buttons and links in the pane works in terminals with mouse support. Inside tmux, add `set -g mouse on` to `~/.tmux.conf`.
