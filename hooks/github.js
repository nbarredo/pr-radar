// Pure GitHub data helpers for the pr-radar mod: the GraphQL query, turning a
// pull request node into what the band and pane draw, deciding what changed
// between two polls, and preparing comment markdown. No mods API calls here;
// register.js does all I/O.

export const QUERY = `
query($q: String!) {
  search(query: $q, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        number title url state isDraft createdAt updatedAt reviewDecision mergeable mergeStateStatus
        headRepository { nameWithOwner }
        additions deletions changedFiles headRefName baseRefName headRefOid
        repository { nameWithOwner viewerDefaultMergeMethod squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
        reviewRequests(first: 10) {
          nodes { requestedReviewer { ... on User { login } ... on Team { name } } }
        }
        latestOpinionatedReviews(first: 10) { nodes { author { login } state } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state
          contexts(first: 100) { nodes { __typename
            ... on CheckRun { name status conclusion detailsUrl }
            ... on StatusContext { context state targetUrl } } } } } } }
        comments(last: 10) { totalCount nodes { id author { login __typename } authorAssociation body createdAt publishedAt url } }
        reviews(last: 20) { nodes { id author { login __typename } authorAssociation state body submittedAt url } }
        reviewThreads(last: 50) { totalCount nodes { isResolved
          comments(last: 1) { nodes { id author { login __typename } authorAssociation body createdAt publishedAt url path } } } }
      }
    }
  }
}`

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
export const MAX_ACTIVITY = 10 // comments kept per PR, newest first
const MAX_BODY = 4000
const MAX_SEEN_PER_PR = 200
// Who may ask for fixes on the user's PRs: people with access to the repo.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

export const OK = 0
export const WAITING = 1
export const BAD = 2

export const normalizeLogin = (login) => String(login || '').toLowerCase().replace(/\[bot\]$/, '')

const DISPLAY_NAMES = { 'copilot-pull-request-reviewer': 'Copilot' }
export const displayName = (login) => DISPLAY_NAMES[login] || String(login).replace(/\[bot\]$/, '')

// GitHub comment markdown, made safe and tidy for the Markdown element: HTML
// comments and tags go (a <summary> becomes a bold line), images are dropped
// because nothing can load them, relative links (`#discussion_r1`, `/org/repo`)
// become absolute so they open outside github.com, and the text is capped.
export function cleanMarkdown(body, limit = MAX_BODY, baseUrl = '') {
  let text = String(body || '')
  text = absolutizeLinks(text, baseUrl)
  text = text.replace(/<!--[\s\S]*?-->/g, '')
  text = text.replace(/<summary>([\s\S]*?)<\/summary>/gi, (_, s) => `\n**${s.trim()}**\n`)
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<\/?[a-z][^>]*>/gi, '')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/[^\S\n]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  // The Markdown element allows tab and newline as its only control characters.
  text = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  return [...text].length <= limit ? text : [...text].slice(0, limit - 1).join('') + '…'
}

// Relative markdown links only work on github.com; point them at it.
export function absolutizeLinks(markdown, baseUrl = '') {
  return String(markdown || '')
    .replace(/\]\((#[^)\s]*)\)/g, (m, anchor) => (baseUrl ? `](${baseUrl.split('#')[0]}${anchor})` : m))
    .replace(/\]\((\/[^)\s]*)\)/g, (_, path) => `](https://github.com${path})`)
}

// The first sentence-like line of a comment, for a one-line preview: headings,
// rules and tables are skipped, markdown markers dropped.
export function previewOf(markdown, limit = 160) {
  const lines = String(markdown || '').split('\n').map((l) => l.trim())
  const prose = lines.find((l) => l && !/^(#{1,6}\s|[-*_]{3,}$|\||```)/.test(l))
  const pick = prose ?? lines.find(Boolean) ?? ''
  return oneLine(pick.replace(/^[-*+]\s+|^\d+\.\s+/, ''), limit)
}

// One line of plain text, for toasts and notifications.
export function oneLine(markdown, limit) {
  const text = cleanMarkdown(markdown, 100000).replace(/[#>*`_|]+/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  const flat = text.split(/\s+/).filter(Boolean).join(' ')
  return [...flat].length <= limit ? flat : [...flat].slice(0, limit - 1).join('') + '…'
}

// The repo's allowed method the user last used on GitHub, else the first allowed one.
function mergeMethodOf(repo) {
  const allowed = [
    repo.squashMergeAllowed && 'SQUASH',
    repo.mergeCommitAllowed && 'MERGE',
    repo.rebaseMergeAllowed && 'REBASE',
  ].filter(Boolean)
  return allowed.includes(repo.viewerDefaultMergeMethod) ? repo.viewerDefaultMergeMethod : allowed[0] || null
}

export function summarize(n, hidden = new Set()) {
  const rollup = n.commits.nodes[0]?.commit.statusCheckRollup || {}
  const checks = (rollup.contexts?.nodes || []).map((c) => {
    if (c.__typename === 'CheckRun') {
      const state = c.status !== 'COMPLETED' ? 'pending' : FAILED.has(c.conclusion) ? 'failed' : 'passed'
      return { name: c.name, state, url: c.detailsUrl || null }
    }
    const state = { SUCCESS: 'passed', PENDING: 'pending', EXPECTED: 'pending' }[c.state] || 'failed'
    return { name: c.context, state, url: c.targetUrl || null }
  })

  const opinions = n.latestOpinionatedReviews.nodes
  const threads = n.reviewThreads.nodes
  const activity = []
  const add = (kind, node, body, at, extra = {}) => {
    const login = node.author?.login || 'ghost'
    if (hidden.has(normalizeLogin(login))) return
    const bot = node.author?.__typename === 'Bot' || login.endsWith('[bot]')
    activity.push({
      id: node.id, kind, author: login, bot, trusted: TRUSTED.has(node.authorAssociation), state: null, path: null, resolved: null,
      body: cleanMarkdown(body, MAX_BODY, n.url), at: at || '', url: node.url, ...extra,
    })
  }
  // publishedAt: when it was posted; a review's inline comments are drafted earlier
  for (const c of n.comments.nodes) add('comment', c, c.body, c.publishedAt || c.createdAt)
  for (const r of n.reviews.nodes) {
    if (r.state === 'COMMENTED' && !r.body.trim()) continue // empty wrapper around inline comments
    add('review', r, r.body, r.submittedAt, { state: r.state })
  }
  for (const t of threads) {
    for (const c of t.comments.nodes) add('thread', c, c.body, c.publishedAt || c.createdAt, { path: c.path || null, resolved: t.isResolved })
  }
  activity.sort((a, b) => b.at.localeCompare(a.at))

  const pr = {
    key: `${n.repository.nameWithOwner}#${n.number}`,
    repo: n.repository.nameWithOwner,
    headRepo: n.headRepository?.nameWithOwner || n.repository.nameWithOwner, // a fork's, for a PR from one
    number: n.number,
    title: n.title,
    url: n.url,
    draft: n.isDraft,
    updatedAt: n.updatedAt,
    head: n.headRefName,
    base: n.baseRefName,
    headSha: n.headRefOid,
    mergeMethod: mergeMethodOf(n.repository),
    additions: n.additions,
    deletions: n.deletions,
    ci: rollup.state || null,
    checks,
    reviewDecision: n.reviewDecision,
    approvedBy: opinions.filter((r) => r.state === 'APPROVED' && r.author).map((r) => r.author.login),
    changesRequestedBy: opinions.filter((r) => r.state === 'CHANGES_REQUESTED' && r.author).map((r) => r.author.login),
    reviewRequested: n.reviewRequests.nodes
      .filter((rr) => rr.requestedReviewer)
      .map((rr) => rr.requestedReviewer.login || rr.requestedReviewer.name),
    mergeable: n.mergeable,
    mergeState: n.mergeStateStatus,
    threadsTotal: n.reviewThreads.totalCount,
    threadsUnresolved: threads.filter((t) => !t.isResolved).length,
    activity: activity.slice(0, MAX_ACTIVITY),
  }
  ;[pr.severity, pr.headline] = classify(pr)
  return pr
}

export function classify(p) {
  if (p.ci === 'FAILURE' || p.ci === 'ERROR') return [BAD, 'checks failing']
  if (p.reviewDecision === 'CHANGES_REQUESTED') return [BAD, 'changes requested']
  if (p.mergeable === 'CONFLICTING') return [BAD, 'merge conflicts']
  if (p.ci === 'PENDING' || p.ci === 'EXPECTED') return [WAITING, 'checks running']
  if (p.threadsUnresolved) return [WAITING, `${p.threadsUnresolved} unresolved`]
  if (p.draft) return [WAITING, 'draft']
  if (p.reviewDecision === 'REVIEW_REQUIRED') return [WAITING, 'awaiting review']
  if (p.mergeState === 'BLOCKED') return [WAITING, 'blocked']
  return [OK, 'ready to merge']
}

// How tickets are written, set with `/prs tickets`: a preset or the person's
// own regex. A format finds tickets in a PR's title (else its branch) and in a
// session's title, and names each the same way, so PRs and sessions match.
const ADO = '(?<![A-Za-z0-9])AB#?(\\d{3,})'
export const TICKET_PRESETS = {
  // `AB#123`, also `ab123` in a branch; in a session's title also a bare
  // five- or six-digit number as in `Session 10010`, but not `#4834`,
  // `Repo#7`, `0.1.84` or a year
  ado: { example: 'AB#123', source: ADO, flags: 'i', session: `${ADO}|(?<![\\w#./-])(\\d{5,6})(?![\\w./-])`, name: (m) => `AB#${m[1] || m[2]}` },
  jira: { example: 'ABC-123', source: '(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-\\d+(?![A-Za-z0-9])', flags: '' },
  github: { example: '#123', source: '(?<![\\w/#])#\\d+(?!\\w)', flags: '' },
}

// The format for a `/prs tickets` setting, or null for none or a regex that
// doesn't compile or matches an empty string. A custom regex's whole match is
// the ticket.
export function ticketFormat(setting) {
  if (typeof setting !== 'string' || !setting) return null
  const def = Object.hasOwn(TICKET_PRESETS, setting) ? TICKET_PRESETS[setting] : { source: setting, flags: '' }
  try {
    if (new RegExp(def.source, def.flags).test('')) return null
    const session = def.session || def.source
    return {
      all: new RegExp(def.source, def.flags + 'g'),
      session: new RegExp(session, def.flags),
      lead: new RegExp(`^(?:\\s*(?:${def.source})[\\s:,–—-]*)+`, def.flags),
      sessionLead: new RegExp(`^(?:${session})[\\s:,·–—-]*`, def.flags),
      name: def.name || ((m) => m[0]),
    }
  } catch {
    return null
  }
}

// The tickets a PR is for, in format `fmt`: each one in its title, else in
// its branch (`feature/AB#123-x`, `claude/ab123-x`). The body is left out: it
// also links parent items, which would put one PR under every epic above it.
export function ticketsOf(p, fmt) {
  if (!fmt) return []
  const found = (s) => [...String(s || '').matchAll(fmt.all)].map(fmt.name).filter(Boolean) // a regex may match empty text
  const fromTitle = found(p.title)
  return [...new Set(fromTitle.length ? fromTitle : found(p.head))]
}

// A PR title without its leading ticket(s) (`AB#123 feat: x` → `feat: x`); a
// ticket further in stays, and a title that is only a ticket is kept whole.
export function titleWithoutTicket(title, fmt) {
  const full = String(title || '').trim()
  return (fmt ? full.replace(fmt.lead, '').trim() : '') || full
}

// A ticket's link from the `/prs ticket-url` template, or null while none is
// set: `{ticket}` is the ticket as written, `{number}` its last run of digits
// (`AB#123` → 123, for Azure DevOps and GitHub issue links). Null too when the
// template wants a number the ticket hasn't got. Parentheses are escaped, so
// the link holds up inside a Markdown `[ticket](link)`.
export function ticketUrl(ticket, template) {
  if (!template) return null
  const number = /\d+(?!.*\d)/.exec(String(ticket))?.[0] || ''
  if (!number && template.includes('{number}')) return null
  return template.replaceAll('{ticket}', encodeURIComponent(ticket)).replaceAll('{number}', number)
    .replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))
}

// A Teams review request for a PR in plain text.
export const TEAMS_INTRO = 'Hey team, I have a PR up for review. Would appreciate your feedback 🙏'
export function teamsMessage(p, fmt, template) {
  const lines = [TEAMS_INTRO, '', `PR: ${p.repo.split('/').pop()} #${p.number} ${p.url}`]
  const [story] = ticketsOf(p, fmt)
  const url = story && ticketUrl(story, template)
  if (story) lines.push(url ? `Story: ${story} ${url}` : `Story: ${story}`)
  return lines.join('\n')
}

// Copilot's review bot: its comments are worth fixing like a person's.
const COPILOT = new Set(['copilot-pull-request-reviewer', 'copilot'])

// When the newest comment that asks for a fix arrived ('' for none): from
// someone with access to the repo or Copilot, not the PR's author, not an
// approval, not on a resolved thread.
export function fixableAt(p, login) {
  let newest = ''
  for (const a of p.activity) {
    if (a.author === login || !(COPILOT.has(normalizeLogin(a.author)) || (a.trusted && !a.bot))) continue
    if ((a.kind === 'review' && a.state === 'APPROVED') || (a.kind === 'thread' && a.resolved)) continue
    if (a.at > newest) newest = a.at
  }
  return newest
}

export const canMerge = (p) =>
  !p.draft && ['CLEAN', 'HAS_HOOKS'].includes(p.mergeState) && !!p.mergeMethod && /^[0-9a-f]{40}$/i.test(p.headSha || '')

export function checksText(p) {
  const total = p.checks.length
  const failed = p.checks.filter((c) => c.state === 'failed').length
  const pending = p.checks.filter((c) => c.state === 'pending').length
  if (!total) return 'no checks'
  if (failed) return `${failed}/${total} checks failing`
  if (pending) return `${pending}/${total} checks running`
  return total === 1 ? '1 check passed' : `all ${total} checks passed`
}

export function reviewText(p) {
  if (p.changesRequestedBy.length) return `changes requested by ${p.changesRequestedBy.join(', ')}`
  if (p.reviewDecision === 'APPROVED') return `approved by ${p.approvedBy.join(', ') || 'reviewers'}`
  if (p.reviewRequested.length) return `waiting on ${p.reviewRequested.join(', ')}`
  if (p.approvedBy.length) return `approved by ${p.approvedBy.join(', ')}`
  if (p.reviewDecision === 'REVIEW_REQUIRED') return 'review required'
  return 'no review required'
}

export function mergeText(p) {
  return ({
    CLEAN: 'mergeable', HAS_HOOKS: 'mergeable', UNSTABLE: 'mergeable, optional checks failing',
    BLOCKED: 'merge blocked', BEHIND: 'behind base branch', DIRTY: 'conflicts', DRAFT: 'draft', UNKNOWN: 'merge state pending',
  })[p.mergeState] || String(p.mergeState || '').toLowerCase()
}

export function verb(a) {
  if (a.kind === 'review') return ({ APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', DISMISSED: 'review dismissed' })[a.state] || 'reviewed'
  if (a.kind === 'thread') return 'commented on'
  return 'commented'
}

export function ago(iso, nowMs) {
  if (!iso) return ''
  const s = Math.max(0, (nowMs - Date.parse(iso)) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

// What changed since the last poll: new comments/reviews by others, and
// approvals. Returns [events, nextSeenState]. The first poll, a changed gh
// login, and newly opened PRs are recorded silently.
export function diffEvents(seenState, login, prs, cfg) {
  const next = { login, prs: {} }
  const events = []
  const known = seenState && seenState.login === login ? seenState.prs || {} : null

  for (const p of prs) {
    const name = `${p.repo.split('/').pop()}#${p.number}`
    const prev = known?.[p.key]
    const seen = new Set(prev?.seen || [])
    const emit = (ev) => events.push({ ...ev, key: p.key })
    let approvalSent = false

    if (prev) {
      for (const a of [...p.activity].reverse()) {
        if (seen.has(a.id) || a.author === login || (a.bot && !cfg.includeBots)) continue
        const who = displayName(a.author)
        if (a.kind === 'review' && a.state === 'APPROVED') {
          emit({ title: `✅ ${who} approved ${name}`, body: p.title, url: a.url || p.url })
          approvalSent = true
        } else if (a.kind === 'review' && a.state === 'CHANGES_REQUESTED') {
          emit({ title: `🔁 ${who} requested changes on ${name}`, body: oneLine(a.body, 160) || p.title, url: a.url || p.url })
        } else {
          const where = a.path ? `${a.path.split('/').pop()}: ` : ''
          emit({ title: `💬 ${who} commented on ${name}`, body: where + (oneLine(a.body, 160) || '(no text)'), url: a.url || p.url })
        }
      }
      if (p.reviewDecision === 'APPROVED' && prev.review !== 'APPROVED' && !approvalSent) {
        emit({ title: `✅ ${name} is approved`, body: p.title, url: p.url })
      }
    }

    for (const a of p.activity) seen.add(a.id)
    next.prs[p.key] = { seen: [...seen].slice(-MAX_SEEN_PER_PR), review: p.reviewDecision }
  }
  return [events, next]
}
