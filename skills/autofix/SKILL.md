---
name: autofix
description: PR Radar runs this with a PR link when new review comments arrive on the session's own PR. It reads the PR's review feedback, applies clear fixes and declines Copilot's wrong suggestions without waiting for approval, puts only what needs judgement through a plan and the person's approval, then commits, pushes and replies to each item.
disable-model-invocation: true
allowed-tools: EnterPlanMode, Read, Grep, Glob, Edit, Write, Bash(git branch:*), Bash(git remote:*), Bash(git status:*), Bash(git diff:*), Bash(git log:*), Bash(git add:*), Bash(git commit:*), Bash(git push:*), Bash(git restore:*), Bash(gh pr view:*), Bash(gh repo view:*), Bash(gh pr comment:*), Bash(gh api:*)
---

# Fix new review comments, asking only when it matters

`$ARGUMENTS` is the PR's link, `https://github.com/<owner>/<repo>/pull/<number>`.

Every `gh` call below needs `<owner>`, `<repo>` and `<number>` written out. Never leave `{owner}` or `{repo}` for `gh` to fill in: it fills them from the current folder's remote, not from the link, and the replies would land on another PR.

## 1. Resolve the PR

Take `<owner>`, `<repo>` and `<number>` from `$ARGUMENTS`. If it isn't such a link, say so and stop. Then read the PR's head branch, the repository that branch lives in (a fork's, for a PR from a fork) and the PR's author:

```
gh pr view <number> --repo <owner>/<repo> --json headRefName,headRepository,headRepositoryOwner,author,state --jq '{branch: .headRefName, head: "\(.headRepositoryOwner.login)/\(.headRepository.name)", author: .author.login, state}'
```

Say which PR (`<owner>/<repo>#<number>`), head repository and branch this run is for. If the PR isn't open, say so and stop.

## 2. Read the feedback, all three kinds

| Kind | Where it lives | Can be resolved | Answered with |
|---|---|---|---|
| **Inline thread** | anchored to a file or line | yes | a reply in the thread |
| **Review body** | the summary of a submitted review | no | a top-level PR comment |
| **Top-level comment** | the PR conversation | no | a top-level PR comment |

```
gh api repos/<owner>/<repo>/issues/<number>/comments --paginate
gh pr view <number> --repo <owner>/<repo> --json reviews --jq '.reviews[] | select(.body != "") | {author: .author.login, state, body, submittedAt}'
```

Inline threads carry their resolved state only in GraphQL:

```
gh api graphql --paginate -f query='
  query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
    repository(owner:$owner, name:$repo) {
      pullRequest(number:$number) {
        reviewThreads(first:100, after:$endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id isResolved isOutdated
            comments(first:50) { nodes { author { login } body path line originalLine diffHunk createdAt } }
          }
        }
      }
    }
  }' -f owner=<owner> -f repo=<repo> -F number=<number>
```

- Keep both `$endCursor` and `pageInfo` in the query, or `--paginate` stops after the first page. If the last page still says `hasNextPage: true`, say the list is incomplete and stop: a thread that never arrived looks the same as a resolved one.
- A thread with exactly 50 comments may be cut short: fetch that thread's comments on their own before judging it.
- Where a comment points: `line` when it's set; for an outdated thread (`line` null), `originalLine` and `diffHunk`; for a file-level comment (no line at all), just `path`.

## 3. Leave out what needs no work

- Inline threads that are resolved or whose comments were deleted. An outdated thread is not resolved: the code moved under it, but the point may still stand, so read it.
- An unresolved inline thread whose newest comment is the PR author's: it was answered (a decline is left open for the reviewer to close) and waits on the reviewer. A reviewer's comment after that reply brings it back.
- Comments by the PR's author (the person's own).
- A review body or top-level comment the PR's author already answered after it was posted, with a reply that cites a commit for it or says it won't be done. Review bodies and top-level comments can't be resolved, so every run sees the earlier rounds again; this is how they drop out.
- An item that asks for nothing: a summary, praise, "LGTM", an approval with no request, or a bot's overview.

If you can't tell whether an item is handled, it isn't: it stays, and it needs approval.

If nothing is left, say the PR has no outstanding feedback and stop.

## 4. Classify each item

Split a review body with several points into one item per point. For each item decide:

- **Fix**: you agree; describe the specific change.
- **Decline**: you disagree or it doesn't apply; state why.

### Items you can settle without asking

An item can be settled without asking when it is one of these:

- **A clear fix.** You agree, and the change is plain from the comment: the reviewer spelled it out, or it is a bug, a missing check or test, a typo, a rename or similar with one obvious way to do it. It touches only the code the comment points at and its tests, asks nothing back, offers no options, needs no design choice, and changes no behaviour beyond what was asked.
- **A decline of Copilot's.** Every comment in the item is from Copilot (`copilot-pull-request-reviewer` or `copilot`) or the PR's author, with no other person in it, and Copilot's suggestion is wrong or doesn't apply here, for a reason you can state in one or two sentences from the code. Never a person's item: declining a person posts a disagreement on the person's behalf. Never an item that cites one of the repository's own review rules or conventions: those are fixed, or brought to the person.

Everything else needs approval: any other decline, a question back, a choice between options, a design decision, or a fix you aren't sure of. If you can't tell, it needs approval.

**Two unattended rounds at most.** Every commit you make without approval ends its message with the line `Applied by /pr-radar:autofix without approval.` If the two newest commits on the branch (`git log -2 --format=%B`) both end with it, everything needs approval this time, so a reviewer that comments on every push can't keep the loop going with nobody looking.

The items you settle without asking, taken together, must also pass these checks:

1. **The change is moderate.** At most 8 files and 200 changed lines in all, tests and new files included. `git diff --stat` leaves out new files, so count their lines too: `git status --porcelain` lists them as `??`.
2. **The working tree is clean before you start.** `git status --porcelain` prints nothing, so a commit can't sweep in the person's own work in progress.
3. **The repository's checks for what changed pass.** Run the tests, build or lint that cover the touched files. If they fail, or there is no way to run them, these items need approval too.
4. **They stand apart from the rest.** No item that needs approval touches the same code, so its answer can't undo or contradict these fixes.

Before touching any file, print one line per item (its kind, its classification and fix or reason, and whether it is settled without asking or needs approval) and one line with your verdict on checks 1, 2 and 4.

## 5. Check you are where the PR lives

Before touching a file, both of these must hold:

```
git remote -v              # a remote must point at the PR's head repository (github.com/<head owner>/<head repo>)
git branch --show-current  # must be the PR's head branch
```

If either fails, change nothing, commit nothing and reply to nothing. Present the plan and say what's needed: the PR's branch checked out, in a clone of its repository.

## 6. Settle, plan, or both

- **Every item can be settled without asking:** don't enter plan mode or wait for approval. Make the fixes, re-check check 1 (`git diff --stat`, plus the lines of new files), then check 3, then commit, push to the head repository's remote and reply (step 7).
- **Some can, some need approval:** settle the first ones now, exactly as above, replying only to them. Then say in one line which items still need approval and why, and `EnterPlanMode` for those alone: present their plan, mention the commit that settled the others, and wait for approval.
- **None can, or check 2 or 4 fails before any file is touched:** say in one line why, then `EnterPlanMode`, present the full plan (every item, its kind, its classification and the reason), and wait for approval.
- **Check 1 or 3 fails after the fixes are made:** commit and push nothing. Run `git restore` on the files you changed and delete the files you created, then check that `git status --porcelain` prints nothing. Say which check failed, then `EnterPlanMode` with the full plan for every item and wait for approval.

Change no code while waiting for approval. Once the person approves (they may change the plan), implement the approved fixes, run the repository's checks, then commit and push.

Commit messages follow the repository's own conventions: if its commits or branch name carry a ticket reference, or a commit hook requires one, include it.

## 7. Reply to every item you acted on

Write each reply body to a file **outside the checkout** first (in the system's temp folder, its full path written out in every command), so it can't be committed. Never put a multi-line body inline.

- **Fixed inline thread:** reply with the commit (`git log -1 --format=%H`) and one sentence on what changed, then resolve the thread:

  ```
  gh api graphql -f query='
    mutation($threadId:ID!, $body:String!) {
      addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) { comment { id } }
    }' -f threadId=<thread-id> -F body=@<reply-file>

  gh api graphql -f query='
    mutation($threadId:ID!) { resolveReviewThread(input:{threadId:$threadId}) { thread { isResolved } } }' -f threadId=<thread-id>
  ```

- **Declined inline thread:** reply with the reason and the fact that the change won't be made. Leave the thread unresolved, for the reviewer to close.
- **Review body or top-level comment:** answer with one top-level comment that names whom and which point it answers, cites the commit for a fix or says the change won't be made and why:

  ```
  gh pr comment <number> --repo <owner>/<repo> --body-file <reply-file>
  ```

`gh api` flags: `-f` for strings (`owner`, `repo`, `threadId`), `-F` only for `number` and for `body=@<reply-file>`. `-F` turns `true`, `null` and numbers into JSON values, reads a leading `@` as a file, and fills `{owner}` and `{repo}` from the current folder, which would rewrite a reply's text; a body read from a file is left as written.

End with a short report: what was fixed (with the commit), what was declined and why, and what still waits for approval.
