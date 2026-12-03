// Unit tests for hooks/sessions.js: `node --test tests/sessions.node.test.mjs`.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ticketFormat } from '../hooks/github.js'
import { aboutOf as aboutOfIn, lineage as lineageIn, sessionGroups, sessionRecord, sessionTicket as sessionTicketIn } from '../hooks/sessions.js'

// Most tests read tickets as Azure DevOps writes them.
const ADO = ticketFormat('ado')
const sessionTicket = (title) => sessionTicketIn(title, ADO)
const aboutOf = (title) => aboutOfIn(title, ADO)
const lineage = (records, prs, groups = {}) => lineageIn(records, prs, groups, ADO)

test('sessionTicket reads AB# or a bare work item number from a title', () => {
  assert.equal(sessionTicket('🟡 AB#10092 T6: cart rules storage + API'), 'AB#10092')
  assert.equal(sessionTicket('🔵 Session 10010'), 'AB#10010')
  assert.equal(sessionTicket('10050'), 'AB#10050')
  assert.equal(sessionTicket('review: AB#10060'), 'AB#10060')
  assert.equal(sessionTicket('api-gateway: bump client SDK to 0.1.84'), null)
  assert.equal(sessionTicket('Fix PR #4834 on Repo#7'), null)
  assert.equal(sessionTicket('Q4 2026 planning'), null)
})

test('aboutOf keeps what the session is about', () => {
  assert.equal(aboutOf('🔵 AB#10080 Checkout: cart rules'), 'Checkout: cart rules')
  assert.equal(aboutOf('🔵 Session 10010'), '')
  assert.equal(aboutOf('AB#10052: API client bump'), 'API client bump')
  assert.equal(aboutOf('Venture 10020 review'), 'Venture 10020 review')
  assert.equal(aboutOf('Test AB#10040–10042 outcome unlocks'), 'Test AB#10040–10042 outcome unlocks')
})

test('without a ticket format, sessions have no ticket and keep their whole title', () => {
  assert.equal(sessionTicketIn('AB#1234 rules', null), null)
  assert.equal(aboutOfIn('🔵 AB#1234 rules', null), 'AB#1234 rules')
  assert.equal(sessionTicketIn('a title', ticketFormat('\\b')), null, 'an empty match is no ticket')
})

test('sessionTicket and aboutOf follow the format: Jira keys, no bare numbers', () => {
  const jira = ticketFormat('jira')
  assert.equal(sessionTicketIn('🟡 SHOP-12 T2: cart rules', jira), 'SHOP-12')
  assert.equal(sessionTicketIn('Session 10001', jira), null)
  assert.equal(aboutOfIn('🟡 SHOP-12 T2: cart rules', jira), 'T2: cart rules')
})

test('sessionRecord keeps the id, parent, title and PR links', () => {
  assert.deepEqual(sessionRecord({ sessionId: 'local_a', title: 'T', spawnedFrom: { sessionId: 'local_p' }, prs: [{ url: 'https://github.com/Org/Repo/pull/7' }, {}] }),
    { id: 'local_a', parent: 'local_p', title: 'T', cli: [], repo: '', prs: ['https://github.com/org/repo/pull/7'], own: [], archived: false })
  assert.equal(sessionRecord({ sessionId: 'local_a', isArchived: true }).archived, true)
  assert.equal(sessionRecord({ sessionId: 'local_a', originCwd: '/home/me/src/Shop-API', cwd: '/home/me/src/Shop-API/.claude/worktrees/x' }).repo, 'shop-api')
  assert.equal(sessionRecord({ sessionId: 'local_a', cwd: 'C:\\src\\Shop-API\\' }).repo, 'shop-api')
  assert.equal(sessionRecord({ sessionId: 'local_a', cwd: '/home/me/src/Shop-API/.claude/worktrees/x' }).repo, 'shop-api')
  assert.deepEqual(sessionRecord({ sessionId: 'local_a', cliSessionId: 'c2', lastAssistantCliSessionId: 'c1' }).cli, ['c2', 'c1'])
  assert.deepEqual(sessionRecord({ sessionId: 'local_a', cliSessionId: 'c1', lastAssistantCliSessionId: 'c1' }).cli, ['c1'])
  assert.equal(sessionRecord({ title: 'no id' }), null)
})

const pr = (n, title) => ({ key: `Org/Repo#${n}`, url: `https://github.com/Org/Repo/pull/${n}`, title, head: 'b' })

test('lineage: the parent tickets above the session that opened each PR, nearest first', () => {
  const records = [
    { id: 'top', parent: null, title: 'Session 10010', prs: [] },
    { id: 'mid', parent: 'top', title: 'AB#10080 rules', prs: [] },
    { id: 'leaf', parent: 'mid', title: 'AB#10091 T2', prs: ['https://github.com/org/repo/pull/7'] },
    { id: 'fork', parent: 'leaf', title: 'btw: AB#10091 again', prs: ['https://github.com/org/repo/pull/8'] },
    { id: 'alone', parent: null, title: 'AB#200', prs: ['https://github.com/org/repo/pull/9'] },
    { id: 'loop-a', parent: 'loop-b', title: 'AB#1111', prs: ['https://github.com/org/repo/pull/10'] },
    { id: 'loop-b', parent: 'loop-a', title: 'AB#2222', prs: [] },
  ]
  const { ancestors, titles } = lineage(records, [pr(7, 'AB#10091 x'), pr(8, 'AB#10091 y'), pr(9, 'AB#200 z'), pr(10, 'AB#1111 w')])
  assert.deepEqual(ancestors['Org/Repo#7'], ['AB#10080', 'AB#10010'])
  assert.deepEqual(ancestors['Org/Repo#8'], ['AB#10080', 'AB#10010'], 'a fork on the same ticket adds nothing')
  assert.equal(ancestors['Org/Repo#9'], undefined)
  assert.deepEqual(ancestors['Org/Repo#10'], ['AB#2222'], 'a loop ends')
  assert.equal(titles['AB#10080'], 'rules')
})

test("lineage: a sub-session that doesn't list its PR is found by the PR's ticket", () => {
  const records = [
    { id: 'venture', parent: null, title: 'Venture 10020 review', prs: [] },
    { id: 'story', parent: 'venture', title: 'AB#10070 Default-theme gaps', prs: [] },
    { id: 'top-level', parent: null, title: 'AB#10071 not a sub-session', prs: [] },
  ]
  const { ancestors } = lineage(records, [pr(1, 'AB#10070 feat: gaps'), pr(2, 'AB#10071 feat: dialog')])
  assert.deepEqual(ancestors['Org/Repo#1'], ['AB#10020'])
  assert.equal(ancestors['Org/Repo#2'], undefined)
})

test('lineage: the session the app records as opening a PR decides, not one that only looked at it', () => {
  const u = 'https://github.com/org/repo/pull/1'
  const records = [
    { id: 'creator', parent: null, title: 'AB#10100 rerun', prs: [u], own: [u] },
    { id: 'other-parent', parent: null, title: 'AB#10200 something else', prs: [], own: [] },
    { id: 'looker', parent: 'other-parent', title: 'AB#10100 review it', prs: [u], own: [] },
  ]
  assert.equal(lineage(records, [pr(1, 'AB#10100 feat: rerun')]).ancestors['Org/Repo#1'], undefined)
})

test("lineage: a PR without a ticket goes under its sub-session's ticket, then the parent's", () => {
  const u = 'https://github.com/org/repo/pull/3'
  const records = [
    { id: 'p', parent: null, title: 'AB#10080 rules', prs: [], own: [] },
    { id: 'c', parent: 'p', title: 'AB#10091 T2', prs: [u], own: [u] },
  ]
  assert.deepEqual(lineage(records, [pr(3, 'chore: bump')]).ancestors['Org/Repo#3'], ['AB#10091', 'AB#10080'])
})

test("lineage: each PR's sessions are the one that opened it and every one above it, by session id", () => {
  const u = (n) => `https://github.com/org/repo/pull/${n}`
  const records = [
    { id: 'p', parent: null, title: 'AB#10080 rules', cli: ['cli-p'], prs: [], own: [] },
    { id: 'c', parent: 'p', title: 'AB#10091 T2', cli: ['cli-c', 'cli-c2'], prs: [u(1)], own: [u(1)] },
    { id: 'looker', parent: null, title: 'review', cli: ['cli-l'], prs: [u(1)], own: [] },
    { id: 'named', parent: null, title: 'AB#10100 rerun', cli: ['cli-n'], prs: [], own: [] },
  ]
  const { sessions } = lineage(records, [pr(1, 'AB#10091 x'), pr(2, 'AB#10100 feat: rerun'), pr(3, 'chore')])
  assert.deepEqual(sessions['Org/Repo#1'], ['cli-c', 'cli-c2', 'cli-p'], 'not the session that only looked at it')
  assert.deepEqual(sessions['Org/Repo#2'], ['cli-n'], "a session named after the PR's ticket, when none lists it")
  assert.equal(sessions['Org/Repo#3'], undefined)
})

test('lineage: of several sub-sessions named after a ticket, a PR belongs to the one in its repository', () => {
  const records = [
    { id: 'story', parent: null, title: '10110', cli: ['cli-story'], repo: 'web-app', prs: [], own: [] },
    { id: 'orders', parent: 'story', title: 'AB#10110 Orders: purpose', cli: ['cli-orders'], repo: 'orders-api', prs: [], own: [] },
    { id: 'gateway', parent: 'story', title: 'AB#10110 Gateway: passthrough', cli: ['cli-gateway'], repo: 'gateway', prs: [], own: [] },
  ]
  const at = (repo, n) => ({ ...pr(n, 'AB#10110 feat: saved carts'), key: `Org/${repo}#${n}`, repo: `Org/${repo}` })
  const { sessions } = lineage(records, [at('Orders-API', 1), at('Gateway', 2), at('Other-Repo', 3)])
  assert.deepEqual(sessions['Org/Orders-API#1'], ['cli-orders', 'cli-story'])
  assert.deepEqual(sessions['Org/Gateway#2'], ['cli-gateway', 'cli-story'])
  assert.deepEqual(sessions['Org/Other-Repo#3'], ['cli-story', 'cli-orders', 'cli-gateway'], 'no session in its repository: every one named after the ticket')
})

test("lineage: a sub-session in the PR's repository without a parent ticket doesn't drop the one that has it", () => {
  const records = [
    { id: 'story', parent: null, title: 'AB#100 story', cli: ['cli-story'], repo: 'hub', prs: [], own: [] },
    { id: 'task', parent: 'story', title: 'AB#200 task', cli: ['cli-task'], repo: 'other', prs: [], own: [] },
    { id: 'rerun', parent: null, title: 'AB#200 rerun', cli: ['cli-rerun'], repo: 'repo', prs: [], own: [] },
  ]
  const { ancestors, sessions } = lineage(records, [{ ...pr(1, 'AB#200 feat'), repo: 'Org/Repo' }])
  assert.deepEqual(ancestors['Org/Repo#1'], ['AB#100'])
  assert.deepEqual(sessions['Org/Repo#1'], ['cli-rerun'], 'the session in its repository')
})

test('lineage: a session that only lists a PR claims it only when no session is named after its ticket', () => {
  const u = 'https://github.com/org/repo/pull/1'
  const records = [
    { id: 'looker', parent: null, title: 'check my PRs', cli: ['cli-l'], repo: 'app', prs: [u], own: [] },
    { id: 'maker', parent: null, title: 'AB#10100 rerun', cli: ['cli-m'], repo: 'app', prs: [], own: [] },
  ]
  assert.deepEqual(lineage(records, [pr(1, 'AB#10100 feat')]).sessions['Org/Repo#1'], ['cli-m'])
  assert.deepEqual(lineage(records, [pr(1, 'chore')]).sessions['Org/Repo#1'], ['cli-l'])
})

test('lineage: openers names the session that opened each PR, skipping archived ones', () => {
  const u = (n) => `https://github.com/org/repo/pull/${n}`
  const records = [
    { id: 'local_open', parent: null, title: 'chore', cli: ['cli-o'], repo: 'repo', prs: [u(1)], own: [u(1)] },
    { id: 'local_named', parent: null, title: 'AB#300 work', cli: ['cli-n'], repo: 'repo', prs: [], own: [] },
    { id: 'local_gone', parent: null, title: 'old', cli: ['cli-g'], repo: 'repo', prs: [u(3)], own: [u(3)], archived: true },
    { id: 'local_look', parent: null, title: 'look', cli: ['cli-l'], repo: 'repo', prs: [u(4)], own: [] },
    { id: 'local_plan', parent: null, title: 'AB#500 plan', cli: ['cli-p'], repo: 'repo', prs: [], own: [] },
    { id: 'local_made', parent: null, title: 'AB#500 build', cli: ['cli-m'], repo: 'repo', prs: [u(5)], own: [] },
  ]
  const { openers } = lineage(records, [pr(1, 'AB#300 a'), pr(2, 'AB#300 b'), pr(3, 'c'), pr(4, 'd'), pr(5, 'AB#500 e')])
  assert.deepEqual(openers['Org/Repo#1'], { id: 'local_open', cli: ['cli-o'] }, 'the session the app records as opening it')
  assert.deepEqual(openers['Org/Repo#2'], { id: 'local_named', cli: ['cli-n'] }, 'else the one named after its ticket')
  assert.equal(openers['Org/Repo#3'], undefined, 'an archived opener')
  assert.equal(openers['Org/Repo#4'], undefined, 'a session that only listed it')
  assert.equal(openers['Org/Repo#5'].id, 'local_made', 'of the ones named after its ticket, one that lists it')
})

test('sessionGroups files each grouped session, parked when its group is Postponed or Old, in every account', () => {
  const scope = (groups, assignments) => ({ groups, assignments })
  const config = { preferences: { epitaxyPrefs: { 'dframe-group-scopes': {
    'acct/org': scope(
      [{ id: 'g-old', name: 'Old' }, { id: 'g-post', name: ' postponed ' }, { id: 'g-wip', name: 'WIP' }],
      { 'code:local_a': 'g-old', 'code:local_b': 'g-post', 'code:local_c': 'g-wip', 'code:local_d': 'g-gone' },
    ),
    'acct/other': scope([{ id: 'g2', name: 'OLD' }], { 'code:local_e': 'g2' }),
  } } } }
  assert.deepEqual(sessionGroups(config), { local_a: true, local_b: true, local_c: false, local_e: true })
  assert.deepEqual(sessionGroups({}), {})
  assert.deepEqual(sessionGroups(null), {})
})

test('lineage: a PR is parked when the nearest grouped session at or above the one that opened it is parked', () => {
  const u = (n) => `https://github.com/org/repo/pull/${n}`
  const records = [
    { id: 'old-parent', parent: null, title: 'AB#100 story', prs: [], own: [] },
    { id: 'child', parent: 'old-parent', title: 'AB#101 task', prs: [u(1)], own: [u(1)] },
    { id: 'wip-child', parent: 'old-parent', title: 'AB#102 task', prs: [u(6)], own: [u(6)] },
    { id: 'active', parent: null, title: 'AB#200 other', prs: [u(2)], own: [u(2)] },
    { id: 'old-looker', parent: null, title: 'check PRs', prs: [u(3)], own: [] },
    { id: 'named-old', parent: null, title: 'AB#300 x', prs: [], own: [] },
    { id: 'named-active', parent: null, title: 'AB#400 y', prs: [], own: [] },
    { id: 'named-old-2', parent: null, title: 'AB#400 rerun', prs: [], own: [] },
  ]
  const groups = { 'old-parent': true, 'wip-child': false, 'old-looker': true, 'named-old': true, 'named-old-2': true }
  const prs = [pr(1, 'AB#101 a'), pr(2, 'AB#200 b'), pr(3, 'chore'), pr(4, 'AB#300 c'), pr(5, 'AB#400 d'), pr(6, 'AB#102 e')]
  assert.deepEqual(lineage(records, prs, groups).parked, ['Org/Repo#1', 'Org/Repo#4'],
    'not one only listed by a parked session, one whose ticket also names an active session, or one from a sub-session filed elsewhere')
  assert.deepEqual(lineage(records, prs).parked, [])
})
