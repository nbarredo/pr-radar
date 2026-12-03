// Unit tests for hooks/github.js that run with plain Node: `node --test tests/*.node.test.mjs`.
// (The mod's own tests, tests/pr-radar.test.ts, run with `claude plugin test`.)

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TEAMS_INTRO, canMerge, fixableAt, cleanMarkdown, diffEvents, normalizeLogin, summarize, teamsMessage, ticketFormat, ticketsOf as ticketsOfIn, ticketUrl, titleWithoutTicket as titleWithoutTicketIn } from '../hooks/github.js'

// Most tests read tickets as Azure DevOps writes them.
const ADO = ticketFormat('ado')
const ticketsOf = (p) => ticketsOfIn(p, ADO)
const titleWithoutTicket = (title) => titleWithoutTicketIn(title, ADO)
const ADO_LINK = 'https://dev.azure.com/Contoso/_workitems/edit/{number}'

const SHA = '0123456789abcdef0123456789abcdef01234567'

function node(over = {}) {
  return {
    number: 7, title: 'Add thing', url: 'https://github.com/Org/Repo/pull/7', isDraft: false,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-05T00:00:00Z',
    reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED',
    additions: 3, deletions: 1, changedFiles: 1, headRefName: 'feat', baseRefName: 'main', headRefOid: SHA,
    repository: { nameWithOwner: 'Org/Repo', viewerDefaultMergeMethod: 'SQUASH', squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false },
    reviewRequests: { nodes: [{ requestedReviewer: { login: 'carol' } }] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [
      { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://x/build' },
    ] } } } }] },
    comments: { totalCount: 2, nodes: [
      { id: 'c1', author: { login: 'github-actions', __typename: 'Bot' }, body: 'Terraform plan', createdAt: '2026-10-05T01:00:00Z', url: 'https://x/c1' },
      { id: 'c2', author: { login: 'bob', __typename: 'User' }, body: 'Looks good', createdAt: '2026-10-05T02:00:00Z', url: 'https://x/c2' },
    ] },
    reviews: { nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    ...over,
  }
}

test('summarize: hides configured authors and keeps the rest newest first', () => {
  const pr = summarize(node(), new Set(['github-actions']))
  assert.deepEqual(pr.activity.map((a) => a.author), ['bob'])
  assert.equal(pr.key, 'Org/Repo#7')
  assert.equal(pr.mergeMethod, 'SQUASH')
  assert.equal(pr.headline, 'awaiting review')
})

test('normalizeLogin ignores case and a [bot] suffix', () => {
  assert.equal(normalizeLogin('GitHub-Actions[bot]'), 'github-actions')
})

test('canMerge only for a clean, non-draft PR with a method and head commit', () => {
  assert.equal(canMerge(summarize(node({ mergeStateStatus: 'CLEAN' }))), true)
  assert.equal(canMerge(summarize(node({ mergeStateStatus: 'BLOCKED' }))), false)
  assert.equal(canMerge(summarize(node({ mergeStateStatus: 'CLEAN', isDraft: true }))), false)
  assert.equal(canMerge(summarize(node({ mergeStateStatus: 'CLEAN', headRefOid: 'main' }))), false)
  const noMethods = { nameWithOwner: 'Org/Repo', squashMergeAllowed: false, mergeCommitAllowed: false, rebaseMergeAllowed: false }
  assert.equal(canMerge(summarize(node({ mergeStateStatus: 'CLEAN', repository: noMethods }))), false)
})

test('merge method falls back to an allowed one when the default is not allowed', () => {
  const repo = { nameWithOwner: 'Org/Repo', viewerDefaultMergeMethod: 'REBASE', squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: false }
  assert.equal(summarize(node({ repository: repo })).mergeMethod, 'MERGE')
})

test('cleanMarkdown strips HTML comments, tags and images, keeps a summary as bold', () => {
  const body = '<!-- hidden -->\n## Review\n![badge](https://x/b.png) **ok**\n<details><summary>What changed</summary>\n\n- a\n</details>'
  assert.equal(cleanMarkdown(body), '## Review\n **ok**\n\n**What changed**\n\n- a')
})

test('cleanMarkdown caps long bodies by code point', () => {
  const out = cleanMarkdown('🔵'.repeat(50), 10)
  assert.equal([...out].length, 10)
  assert.ok(out.endsWith('…'))
})

test('diffEvents: first poll is silent, then new comments and approvals notify once', () => {
  const cfg = { includeBots: false }
  const p1 = summarize(node())
  let [events, seen] = diffEvents(null, 'me', [p1], cfg)
  assert.equal(events.length, 0)

  const withNew = node({
    reviewDecision: 'APPROVED',
    comments: { totalCount: 3, nodes: [
      ...node().comments.nodes,
      { id: 'c3', author: { login: 'me', __typename: 'User' }, body: 'mine', createdAt: '2026-10-05T03:00:00Z', url: 'https://x/c3' },
      { id: 'c4', author: { login: 'dan', __typename: 'User' }, body: '**Nit:** rename this', createdAt: '2026-10-05T04:00:00Z', url: 'https://x/c4' },
    ] },
    reviews: { nodes: [{ id: 'r1', author: { login: 'copilot-pull-request-reviewer', __typename: 'Bot' }, state: 'COMMENTED', body: 'bot review', submittedAt: '2026-10-05T05:00:00Z', url: 'https://x/r1' },
      { id: 'r2', author: { login: 'carol', __typename: 'User' }, state: 'APPROVED', body: '', submittedAt: '2026-10-05T06:00:00Z', url: 'https://x/r2' }] },
  })
  ;[events, seen] = diffEvents(seen, 'me', [summarize(withNew)], cfg)
  assert.deepEqual(events.map((e) => e.title), ['💬 dan commented on Repo#7', '✅ carol approved Repo#7'])
  assert.equal(events[0].body, 'Nit: rename this')

  ;[events] = diffEvents(seen, 'me', [summarize(withNew)], cfg)
  assert.equal(events.length, 0, 'nothing new on the next poll')
})

test('diffEvents: newly opened PRs and a changed login are recorded silently', () => {
  const cfg = { includeBots: false }
  const [, seen] = diffEvents(null, 'me', [summarize(node())], cfg)
  const other = summarize(node({ number: 8, url: 'https://github.com/Org/Repo/pull/8' }))
  assert.equal(diffEvents(seen, 'me', [other], cfg)[0].length, 0)
  assert.equal(diffEvents(seen, 'someone-else', [summarize(node())], cfg)[0].length, 0)
})

test('ticketsOf reads AB# from the title, else the branch, never the body', () => {
  assert.deepEqual(ticketsOf({ title: 'AB#10100 feat: rerun', head: 'claude/ab1-x' }), ['AB#10100'])
  assert.deepEqual(ticketsOf({ title: 'AB#1234 and ab#1234, AB#5678', head: '' }), ['AB#1234', 'AB#5678'])
  assert.deepEqual(ticketsOf({ title: 'feat: users', head: 'feature/AB#10090-user-capacity' }), ['AB#10090'])
  assert.deepEqual(ticketsOf({ title: 'feat: users', head: 'claude/ab10090-user-capacity-e8db36' }), ['AB#10090'])
  assert.deepEqual(ticketsOf({ title: 'fix', head: 'feature_AB#10090-x' }), ['AB#10090'])
  assert.deepEqual(ticketsOf({ title: 'Tab 1234 fix', head: 'personal/10100-rerun', body: 'AB#10010' }), [])
})

test('titleWithoutTicket drops the ticket prefix and its separator', () => {
  assert.equal(titleWithoutTicket('AB#10091: add rule trees'), 'add rule trees')
  assert.equal(titleWithoutTicket('AB#10030 - feat(carts): saved carts'), 'feat(carts): saved carts')
  assert.equal(titleWithoutTicket('AB#2345, AB#6789: two tickets'), 'two tickets')
  assert.equal(titleWithoutTicket('Fix the AB#123 export'), 'Fix the AB#123 export')
  assert.equal(titleWithoutTicket('AB#123'), 'AB#123')
})

test('teamsMessage leaves out the Story line when the PR has no ticket', () => {
  const pr = summarize(node())
  assert.equal(teamsMessage(pr, ADO, ADO_LINK), `${TEAMS_INTRO}\n\nPR: Repo #7 https://github.com/Org/Repo/pull/7`)
})

test('ticketUrl fills the link template only once one is set', () => {
  assert.equal(ticketUrl('AB#123', ADO_LINK), 'https://dev.azure.com/Contoso/_workitems/edit/123')
  assert.equal(ticketUrl('SHOP-12', 'https://example.atlassian.net/browse/{ticket}'), 'https://example.atlassian.net/browse/SHOP-12')
  assert.equal(ticketUrl('#45', 'https://github.com/Org/Repo/issues/{number}'), 'https://github.com/Org/Repo/issues/45')
  assert.equal(ticketUrl('AB#123', ''), null)
  assert.equal(ticketUrl('SHOP', 'https://x/edit/{number}'), null, 'no number for a template that wants one')
  assert.equal(ticketUrl('A(1)', 'https://x/{ticket}'), 'https://x/A%281%29')
  const pr = summarize(node({ title: 'AB#123 Add thing' }))
  assert.match(teamsMessage(pr, ADO, ''), /\nStory: AB#123$/)
  assert.match(teamsMessage(pr, ADO, ADO_LINK), /\nStory: AB#123 https:\/\/dev\.azure\.com\/Contoso\/_workitems\/edit\/123$/)
  assert.equal(teamsMessage(pr, null, ADO_LINK), `${TEAMS_INTRO}\n\nPR: Repo #7 https://github.com/Org/Repo/pull/7`)
})

test('ticketFormat: presets, a custom regex, and none for what it cannot use', () => {
  const jira = ticketFormat('jira')
  assert.deepEqual(ticketsOfIn({ title: 'SHOP-12 Add cart', head: '' }, jira), ['SHOP-12'])
  assert.deepEqual(ticketsOfIn({ title: 'Add cart', head: 'feature/SHOP-12-cart' }, jira), ['SHOP-12'])
  assert.equal(titleWithoutTicketIn('SHOP-12: Add cart', jira), 'Add cart')
  const github = ticketFormat('github')
  assert.deepEqual(ticketsOfIn({ title: 'Fix #45, not Repo#7', head: '' }, github), ['#45'])
  const custom = ticketFormat('TASK_\\d+')
  assert.deepEqual(ticketsOfIn({ title: 'TASK_9 tidy', head: '' }, custom), ['TASK_9'])
  assert.equal(titleWithoutTicketIn('TASK_9 tidy', custom), 'tidy')
  assert.deepEqual(ticketsOfIn({ title: 'AB#123 x', head: '' }, null), [])
  assert.equal(titleWithoutTicketIn('AB#123 x', null), 'AB#123 x')
  for (const bad of ['', '(', 'x*', null]) assert.equal(ticketFormat(bad), null)
  assert.deepEqual(ticketsOfIn({ title: 'word and 5', head: '' }, ticketFormat('\\b')), [], 'empty matches are no tickets')
})

test('fixableAt: the newest comment from a person or Copilot that asks for a fix', () => {
  const at = (id, login, typename, when, extra = {}) => ({ id, author: { login, __typename: typename }, authorAssociation: typename === 'Bot' ? 'NONE' : 'MEMBER', body: 'fix', createdAt: when, url: `https://x/${id}`, ...extra })
  const pr = (comments, reviews = [], threads = []) => summarize(node({
    comments: { totalCount: comments.length, nodes: comments },
    reviews: { nodes: reviews },
    reviewThreads: { totalCount: threads.length, nodes: threads },
  }))
  assert.equal(fixableAt(pr([at('c1', 'bob', 'User', '2026-10-05T01:00:00Z'), at('c2', 'dan', 'User', '2026-10-05T03:00:00Z')]), 'me'), '2026-10-05T03:00:00Z')
  assert.equal(fixableAt(pr([at('c1', 'me', 'User', '2026-10-05T01:00:00Z'), at('c2', 'sonarqubecloud', 'Bot', '2026-10-05T02:00:00Z')]), 'me'), '')
  assert.equal(fixableAt(pr([at('c1', 'copilot-pull-request-reviewer', 'Bot', '2026-10-05T02:00:00Z')]), 'me'), '2026-10-05T02:00:00Z')
  const approval = { id: 'r1', author: { login: 'carol', __typename: 'User' }, state: 'APPROVED', body: 'lgtm', submittedAt: '2026-10-05T04:00:00Z', url: 'https://x/r1' }
  const resolved = { isResolved: true, comments: { nodes: [{ ...at('t1', 'dan', 'User', '2026-10-05T05:00:00Z'), path: 'a.cs' }] } }
  assert.equal(fixableAt(pr([], [approval], [resolved]), 'me'), '')
  assert.equal(fixableAt(pr([at('c1', 'stranger', 'User', '2026-10-05T01:00:00Z', { authorAssociation: 'NONE' })]), 'me'), '', 'someone without access to the repo')
  const drafted = { isResolved: false, comments: { nodes: [{ ...at('t2', 'dan', 'User', '2026-10-05T01:00:00Z'), publishedAt: '2026-10-05T06:00:00Z', path: 'a.cs' }] } }
  assert.equal(fixableAt(pr([], [], [drafted]), 'me'), '2026-10-05T06:00:00Z', 'an inline comment counts from when its review was posted')
})
