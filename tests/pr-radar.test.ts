// Mod tests: run with `claude plugin test` from the plugin directory.
// gh is never run: $.process.run is stubbed with GraphQL fixtures.

import { expect, mock, test } from 'claude-code/testing'

const SHA = '0123456789abcdef0123456789abcdef01234567'

function prNode(comments: Array<{ id: string; login: string; body: string; at: string }>) {
  return {
    number: 7, title: 'Add thing', url: 'https://github.com/Org/Repo/pull/7', state: 'OPEN', isDraft: false,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-05T00:00:00Z',
    reviewDecision: 'APPROVED', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    additions: 3, deletions: 1, changedFiles: 1, headRefName: 'feat', baseRefName: 'main', headRefOid: SHA,
    repository: { nameWithOwner: 'Org/Repo', viewerDefaultMergeMethod: 'SQUASH', squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false },
    reviewRequests: { nodes: [] },
    latestOpinionatedReviews: { nodes: [{ author: { login: 'carol' }, state: 'APPROVED' }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
    comments: {
      totalCount: comments.length,
      nodes: comments.map((c) => ({ id: c.id, author: { login: c.login, __typename: 'User' }, body: c.body, createdAt: c.at, url: `https://x/${c.id}` })),
    },
    reviews: { nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
  }
}


// A second PR, on its own ticket.
function ticketedNode(number: number, title: string, headRefName: string) {
  return { ...prNode([]), number, title, headRefName, url: `https://github.com/Org/Repo/pull/${number}` }
}

const ADO_LINK = 'https://dev.azure.com/Contoso/_workitems/edit/{number}'

// Stubs for everything the mod reaches: store, clock, session id, gh, toasts,
// and the clipboard.
// The desktop app's session records: file name -> what it holds.
const SESSIONS_DIR = '/home/me/.config/Claude/claude-code-sessions'
const SESSIONS_SUB = `${SESSIONS_DIR}/acct/org`
const APP_CONFIG = '/home/me/.config/Claude/claude_desktop_config.json'
const TEAMS_SCRIPT = '/home/me/bin/teams.sh' // `/prs teams-script ~/bin/teams.sh`, read from HOME
type SessionFile = { sessionId: string; cliSessionId?: string; isArchived?: boolean; title: string; prs?: Array<{ url: string; own?: boolean }>; spawnedFrom?: { sessionId: string } }

function harness(on: any, opts: { teamsScript?: 'rich' | 'no-clipboard' | 'fails' | 'throws'; placed?: boolean; surfaces?: string[]; readyFails?: boolean; noAccountToken?: boolean; branch?: string; remote?: string; otherSessionClaims?: boolean; sessions?: SessionFile[]; groups?: Record<string, string[]>; launchFails?: boolean } = {}) {
  const sessions = new Map<string, { json: SessionFile; m: number }>((opts.sessions || []).map((j) => [`${j.sessionId}.json`, { json: j, m: 1 }]))
  const reads: string[] = []
  const submits: string[] = []
  const scriptCalls: string[][] = []
  let branch = opts.branch ?? 'main'
  const store = new Map<string, unknown>([['config', { osNotifications: false, ticketFormat: 'ado' }]])
  const toasts: string[] = []
  const copies: string[] = []
  const launches: string[][] = [] // links handed to the OS to open
  const ghCalls: string[][] = []
  const envs = new Map<string, Record<string, string> | undefined>() // gh subcommand -> env it last ran with
  let accountTokenMissing = !!opts.noAccountToken
  let failKey: string | null = null // the next read of this store key fails
  let graphqlFails = false
  const gates = new Map<string, Promise<void>>() // gh calls, and reads of the lease, held until released
  const opens: unknown[] = []
  const redraws = { count: 0 }
  let restUpdatedAt: string | null = null // what the REST check answers, when it differs from the nodes
  let nodes: unknown[] = [prNode([{ id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' }])]
  const clock = mock.clock(on, { now: Date.parse('2026-10-05T12:00:00Z') })

  on('store.get', async ($: any, e: any) => {
    const value = store.get(e.key) // what the store held when asked, even if it answers late
    if (e.key === 'lease') await gates.get('lease')
    if (e.key === failKey) { failKey = null; throw new Error('store unavailable') }
    return { value }
  })
  on('store.set', ($: any, e: any) => {
    // with otherSessionClaims, another session writes its claim on a batch right after this one
    const claim = e.key === 'autofix:Org/Repo#7' && opts.otherSessionClaims
    store.set(e.key, claim ? { ...e.value, session: 'session-2' } : e.value)
    return { value: undefined }
  })
  on('store.delete', ($: any, e: any) => { store.delete(e.key); return { value: undefined } })
  on('session.id', () => ({ value: 'session-1' }))
  on('session.surfaces', () => ({ value: opts.surfaces ?? ['terminal'] }))
  on('tool.register', () => ({ value: undefined }))
  on('env.get', ($: any, e: any) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.exists', ($: any, e: any) => ({ value: (!!opts.teamsScript && e.path === TEAMS_SCRIPT) || (!!opts.sessions && e.path === SESSIONS_DIR) || (!!opts.groups && e.path === APP_CONFIG) }))
  on('fs.list', ($: any, e: any) => {
    const dir = (name: string) => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
    if (e.path === SESSIONS_DIR) return { value: [dir('acct')] }
    if (e.path === `${SESSIONS_DIR}/acct`) return { value: [dir('org')] }
    if (e.path === SESSIONS_SUB) return { value: [...sessions].map(([name, f]) => ({ name, kind: 'file', size: 100, mtimeMs: f.m, isLink: false })) }
    throw new Error('ENOENT')
  })
  on('fs.read', ($: any, e: any) => {
    if (opts.groups && e.path === APP_CONFIG) {
      // the sidebar groups, as the app saves them: group name -> its sessions
      const names = Object.keys(opts.groups)
      const groups = names.map((name, i) => ({ id: `cg-${i}`, name, mode: 'code' }))
      const assignments = Object.fromEntries(names.flatMap((name, i) => opts.groups![name].map((id) => [`code:${id}`, `cg-${i}`])))
      return { value: JSON.stringify({ preferences: { epitaxyPrefs: { 'dframe-group-scopes': { 'acct/org': { groups, assignments } } } } }) }
    }
    const f = sessions.get(e.path.slice(SESSIONS_SUB.length + 1))
    if (!f) throw new Error('ENOENT')
    reads.push(e.path)
    return { value: JSON.stringify(f.json) }
  })
  on('ui.copy', ($: any, e: any) => { copies.push(e.text); return { value: { isCopied: true } } })
  on('session.version', () => ({ value: { version: '2.1.284' } }))
  on('command.register', () => ({ value: undefined }))
  on('ui.toast', ($: any, e: any) => { toasts.push(e.text); return { value: undefined } })
  on('ui.invalidate', ($: any, e: any, next: any) => { redraws.count += 1; return next(e) })
  on('ui.open', ($: any, e: any) => { opens.push(e); return { value: opts.placed === false ? { isPlaced: false, reason: 'an older desktop places no panes' } : { isPlaced: true } } })
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['drawn by Claude Code'] }))
  on('session.start', () => ({ cwd: '/work' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.repo', () => ({ value: { root: '/work', remote: opts.remote ?? 'git@github.com:Org/Repo.git', internal: false, name: null } }))
  on('command.run', ($: any, e: any) => { submits.push(`/${e.command} ${e.args}`); return {} }) // commands other than /prs
  on('process.run', async ($: any, e: any) => {
    const argv: string[] = e.argv
    if (argv.includes('--version')) return { value: { exitCode: 0, stdout: 'gh version 2', stderr: '' } }
    if (argv[0] === 'git' && argv[1] === 'branch') return { value: { exitCode: 0, stdout: `${branch}\n`, stderr: '' } }
    if (argv[0] === 'xdg-open') {
      launches.push(argv)
      return { value: opts.launchFails ? { exitCode: 4, stdout: '', stderr: 'no handler for claude://' } : { exitCode: 0, stdout: '', stderr: '' } }
    }
    envs.set(argv[0] === 'bash' ? 'script' : argv[1] === 'pr' ? `pr ${argv[2]}` : argv.includes('graphql') ? 'graphql' : argv.slice(1, 3).join(' '), e.init?.env)
    if (argv[1] === 'auth' && argv[2] === 'token') {
      ghCalls.push(argv.slice(1))
      return accountTokenMissing || argv.at(-1) !== 'me'
        ? { value: { exitCode: 1, stdout: '', stderr: 'no oauth token found for github.com account' } }
        : { value: { exitCode: 0, stdout: 'tok-me\n', stderr: '' } }
    }
    if (argv[0] === 'bash' && argv[1] === TEAMS_SCRIPT) {
      scriptCalls.push(argv.slice(2))
      if (opts.teamsScript === 'throws') throw new Error('timed out')
      if (opts.teamsScript === 'fails') return { value: { exitCode: 1, stdout: '', stderr: 'gh: not found' } }
      const stderr = opts.teamsScript === 'rich' ? '(copied rich text to clipboard)\n' : '(no clipboard tool found)\n'
      return { value: { exitCode: 0, stdout: 'Hey team…', stderr } }
    }
    ghCalls.push(argv.slice(1))
    if (argv.includes('user')) return { value: { exitCode: 0, stdout: 'me\n', stderr: '' } }
    if (argv.includes('graphql')) {
      const answer = nodes // what GitHub said when asked, even if it answers late
      await gates.get('graphql')
      if (graphqlFails) return { value: { exitCode: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' } }
      return { value: { exitCode: 0, stdout: JSON.stringify({ data: { search: { nodes: answer } } }), stderr: '' } }
    }
    if (argv[1] === 'pr' && argv[2] === 'merge') return { value: { exitCode: 0, stdout: 'merged', stderr: '' } }
    if (argv[1] === 'pr' && argv[2] === 'ready') {
      await gates.get('ready')
      return opts.readyFails
        ? { value: { exitCode: 1, stdout: '', stderr: 'GraphQL: Resource not accessible by integration' } }
        : { value: { exitCode: 0, stdout: '', stderr: '' } }
    }
    // when GitHub last saw a PR change, as the per-minute check of the session's own PR asks
    const rest = argv[1] === 'api' && /^repos\/Org\/Repo\/pulls\/(\d+)$/.exec(argv[2] || '')
    if (rest) {
      const node: any = (nodes as any[]).find((n: any) => n.number === Number(rest[1]))
      if (node) return { value: { exitCode: 0, stdout: `${restUpdatedAt ?? node.updatedAt}\n`, stderr: '' } }
    }
    return { value: { exitCode: 1, stdout: '', stderr: 'unexpected gh call' } }
  })

  const hold = (kind: 'graphql' | 'ready' | 'lease') => {
    let release = () => {}
    gates.set(kind, new Promise<void>((r) => { release = () => { gates.delete(kind); r() } }))
    return () => release()
  }
  const setAccountToken = (has: boolean) => { accountTokenMissing = !has }
  const setSession = (j: SessionFile) => { const prev = sessions.get(`${j.sessionId}.json`); sessions.set(`${j.sessionId}.json`, { json: j, m: (prev?.m || 0) + 1 }) }
  return { store, toasts, copies, scriptCalls, launches, ghCalls, envs, setAccountToken, opens, redraws, clock, hold, submits, reads, setSession,
    failStoreRead: (key: string) => { failKey = key }, setGraphqlFails: (fails: boolean) => { graphqlFails = fails },
    setBranch: (b: string) => { branch = b }, setNodes: (n: unknown[]) => { nodes = n }, setRestUpdatedAt: (at: string) => { restUpdatedAt = at } }
}

const BAND = {
  plugin: 'pr-radar',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  viewport: { columns: 120, rows: 40 },
  props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 110, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

const PANE = {
  plugin: 'pr-radar',
  component: 'Pane',
  requestId: 'pr-radar',
  viewport: { columns: 120, rows: 40 },
  props: { title: 'PR Radar', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

async function start($: any, clock: any) {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.settle()
}

test('the band shows the PRs and an Open button in both apps', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'pr-radar-open' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Repo#7 ready to merge/ })).toBeDefined()
    await ui.unmount()
  }
})

test('merging asks first, then runs gh pinned to the head commit', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'merge-Org/Repo#7' })
  expect(h.ghCalls.some((c) => c[0] === 'pr')).toBe(false)
  expect((await ui.find({ key: 'confirm-Org/Repo#7' }))?.props?.variant).toBe('primary')
  await ui.press({ key: 'confirm-Org/Repo#7' })
  expect(h.ghCalls).toContainEqual(['pr', 'merge', '7', '--repo', 'Org/Repo', '--squash', '--match-head-commit', SHA])
  await ui.unmount()
})

test('a new comment from someone else notifies once', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  expect(h.toasts).toEqual([])

  h.setNodes([prNode([
    { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' },
    { id: 'c2', login: 'me', body: 'my own reply', at: '2026-10-05T02:00:00Z' },
    { id: 'c3', login: 'dan', body: 'please rename', at: '2026-10-05T03:00:00Z' },
  ])])
  await h.clock.advance(5 * 60_000)
  expect(h.toasts.length).toBe(1)
  expect(h.toasts[0]).toMatch(/dan commented on Repo#7/)

  await h.clock.advance(5 * 60_000)
  expect(h.toasts.length).toBe(1)
})

test('/prs hide removes an author from the pane', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const before = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await before.find({ type: 'Link', text: /bob commented/ })).toBeDefined()
  await before.unmount()
  const reply = await $.command.run({ command: 'prs', args: 'hide bob' } as any) // the kit fills origin and presentation
  expect(reply.text).toMatch(/bob/)
  await h.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Link', text: /bob/ })).toBeUndefined()
  await ui.unmount()
})

test('/prs answers in the transcript where the app draws no panes', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  const reply = await $.command.run({ command: 'prs', args: '' } as any) // the kit fills origin and presentation
  expect(reply.text).toMatch(/\[Repo#7\]\(https:\/\/github\.com\/Org\/Repo\/pull\/7\)/)
  expect(reply.text).toMatch(/ready to merge/)
  expect(reply.text).toMatch(/\[bob commented · /)
  expect(reply.text).toMatch(/an older desktop places no panes/)
})

test('/prs debug reports what the app answered to the pane request', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  await $.command.run({ command: 'prs', args: '' } as any)
  const reply = await $.command.run({ command: 'prs', args: 'debug' } as any)
  expect(reply.text).toMatch(/"isPlaced": false/)
  expect(reply.text).toMatch(/"surfaces"/)
})

test('/prs answers right away in a session with no drawing surface', async ($, on) => {
  const h = harness(on, { surfaces: [] })
  await start($, h.clock)
  const reply = await $.command.run({ command: 'prs', args: '' } as any) // the kit fills origin and presentation
  expect(h.opens.length).toBe(0)
  expect(reply.text).toMatch(/\[Repo#7\]/)
  expect(reply.text).toMatch(/no surface that draws mod panes/)
})

test('the prs tool gives Claude the same report', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const out = await $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)
  expect(out.result).toMatch(/\*\*PR Radar\*\* · @me/)
  expect(out.result).toMatch(/\[Repo#7\]/)
})

test('the redesigned pane draws in both apps: cards, chips, primary merge button', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /✓ approved by carol/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⬆ mergeable/ })).toBeDefined()
    const merge = await ui.find({ key: 'merge-Org/Repo#7' })
    expect(merge?.props?.plain).toBeUndefined()
    expect(merge?.props?.label).toBe('✓ Squash and merge')
    await ui.unmount()
  }
})

test('a comment shows a one-line preview until expanded, then full markdown with absolute links', async ($, on) => {
  const h = harness(on)
  h.setNodes([prNode([{ id: 'c9', login: 'copilot-pull-request-reviewer', body: '## Copilot review overview\n\nProduction activation needs confirmation.\n\n- [Duplicate leads](#discussion_r41)', at: '2026-10-05T01:00:00Z' }])])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'Production activation needs confirmation.' })).toBeDefined()
  expect(await ui.find({ key: 'md-c9' })).toBeUndefined()
  await ui.press({ key: 'more-c9' })
  const md = await ui.find({ key: 'md-c9' })
  expect(md?.props?.text).toMatch(/\(https:\/\/github\.com\/Org\/Repo\/pull\/7#discussion_r41\)/)
  await ui.unmount()
})

test('a comment that arrives between refreshes gets a NEW badge that fades', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  h.setNodes([prNode([
    { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' },
    { id: 'c3', login: 'dan', body: 'please rename', at: '2026-10-05T03:00:00Z' },
  ])])
  await h.clock.advance(5 * 60_000)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'NEW' })).toBeDefined()
  await ui.unmount()
  await h.clock.advance(61_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'NEW' })).toBeUndefined()
  await ui.unmount()
})

// The desktop app addresses a press to the drawing it was made on, and each
// redraw hands out new addresses: a pane redrawn every animation frame drops
// clicks. So the desktop gets no frame animation, only redraws that change something.
test('on the desktop, new comments do not start a redraw loop that drops clicks', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  h.setNodes([prNode([
    { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' },
    { id: 'c3', login: 'carol', body: 'approved, ship it', at: '2026-10-05T03:00:00Z' },
  ])])
  await h.clock.advance(5 * 60_000)
  expect(await ui.find({ type: 'Text', text: 'NEW' })).toBeDefined()
  h.redraws.count = 0
  await h.clock.advance(3_000)
  expect(h.redraws.count).toBe(0)

  await ui.press({ key: 'merge-Org/Repo#7' })
  await ui.press({ key: 'confirm-Org/Repo#7' })
  expect(h.ghCalls.some((c) => c[0] === 'pr' && c[1] === 'merge')).toBe(true)
  h.redraws.count = 0
  await h.clock.advance(2_000)
  expect(h.redraws.count).toBe(0)
  await ui.unmount()
})

test('in the terminal, new comments still pulse', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  h.setNodes([prNode([
    { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' },
    { id: 'c3', login: 'carol', body: 'approved, ship it', at: '2026-10-05T03:00:00Z' },
  ])])
  await h.clock.advance(5 * 60_000)
  h.redraws.count = 0
  await h.clock.advance(1_000)
  expect(h.redraws.count).toBeGreaterThan(4)
  await ui.unmount()
})

const searchQuery = (h: { ghCalls: string[][] }) =>
  h.ghCalls.filter((c) => c.includes('graphql')).map((c) => c.find((a) => a.startsWith('q=')) || '').pop() || ''

test('/prs org limits the search to an organization, and all lifts it', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  expect(searchQuery(h)).not.toMatch(/org:/)

  const reply = await $.command.run({ command: 'prs', args: 'org acme-corp' } as any)
  expect(reply.text).toMatch(/acme-corp/)
  await h.clock.settle()
  expect(searchQuery(h)).toMatch(/ org:acme-corp /)
  expect((h.store.get('config') as any).orgs).toEqual(['acme-corp'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /acme-corp ·/ })).toBeDefined()
  await ui.unmount()

  await $.command.run({ command: 'prs', args: 'org all' } as any)
  await h.clock.settle()
  expect(searchQuery(h)).not.toMatch(/org:/)
})

test('/prs org refuses a name GitHub would not allow', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const reply = await $.command.run({ command: 'prs', args: 'org bad/name' } as any)
  expect(reply.text).toMatch(/Usage/)
  expect((h.store.get('config') as any).orgs).toBeUndefined()
})

test('an org set in another session applies to this session\'s next refresh', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  h.store.set('config', { ...(h.store.get('config') as any), orgs: ['acme-corp'] })
  await h.clock.advance(5 * 60_000)
  expect(searchQuery(h)).toMatch(/ org:acme-corp /)
})

test('the PR name and comment headers are links to GitHub', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Link', text: 'Repo#7' }))?.props?.href).toBe('https://github.com/Org/Repo/pull/7')
  expect((await ui.find({ type: 'Link', text: /bob commented/ }))?.props?.href).toBe('https://x/c1')
  await ui.unmount()
})

test('opening the pane in the classic terminal layout suggests fullscreen once', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const run = (isFullscreen: boolean) =>
    $.command.run({ command: 'prs', args: '', presentation: { isFullscreen, columns: 160 } } as any)
  await run(true)
  expect(h.toasts.some((t) => t.includes('/tui fullscreen'))).toBe(false)
  await run(false)
  await run(false)
  expect(h.toasts.filter((t) => t.includes('/tui fullscreen')).length).toBe(1)
})

test('the desktop app never gets the fullscreen tip', async ($, on) => {
  const h = harness(on, { surfaces: ['desktop'] })
  await start($, h.clock)
  await $.command.run({ command: 'prs', args: '', presentation: { isFullscreen: false, columns: 160 } } as any)
  expect(h.toasts.some((t) => t.includes('/tui fullscreen'))).toBe(false)
})

const TWO_TICKETS = () => [
  ticketedNode(7, 'AB#100 Add thing', 'feat'),
  ticketedNode(8, 'Other change', 'claude/ab200-other'),
]

test('the Tickets dropdown shows only the PRs of the ticked tickets, in the pane and the band', async ($, on) => {
  const h = harness(on)
  h.setNodes(TWO_TICKETS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'ticket-AB#100' })).toBeUndefined()
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'ticket-AB#100' }))?.props?.label).toBe('☐ AB#100 · Add thing (1)')
  expect((await ui.find({ key: 'ticket-AB#200' }))?.props?.label).toBe('☐ AB#200 · Other change (1)')

  await ui.press({ key: 'ticket-AB#200' })
  expect((h.store.get('config') as any).tickets).toEqual(['AB#200'])
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeDefined()
  expect((await ui.find({ key: 'tickets' }))?.props?.label).toMatch(/^Tickets: AB#200/)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /Repo#7/ })).toBeUndefined()
  expect(await band.find({ type: 'Text', text: /Repo#8/ })).toBeDefined()
  await band.unmount()

  await ui.press({ key: 'ticket-all' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test('a PR without a ticket is under No ticket', async ($, on) => {
  const h = harness(on)
  h.setNodes([ticketedNode(7, 'AB#100 Add thing', 'feat'), ticketedNode(9, 'Chore', 'chore/deps')])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tickets' })
  await ui.press({ key: 'ticket-none' })
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  await ui.unmount()
})

test('Hide takes a PR out of the pane, the band and notifications, and Unhide brings it back', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'hide-Org/Repo#7' })
  expect((h.store.get('config') as any).hiddenPrs).toEqual(['Org/Repo#7'])
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No PRs match your filters.' })).toBeDefined()
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: 'no PRs match your filters' })).toBeDefined()
  await band.unmount()

  h.setNodes([prNode([
    { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' },
    { id: 'c3', login: 'dan', body: 'please rename', at: '2026-10-05T03:00:00Z' },
  ])])
  await h.clock.advance(5 * 60_000)
  expect(h.toasts).toEqual([])

  expect((await ui.find({ key: 'show-hidden' }))?.props?.label).toBe('▸ 1 hidden PR')
  await ui.press({ key: 'show-hidden' })
  await ui.press({ key: 'unhide-Org/Repo#7' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'show-hidden' })).toBeUndefined()
  await ui.unmount()
})

test('the prs tool leaves out filtered PRs and says so', async ($, on) => {
  const h = harness(on)
  h.setNodes(TWO_TICKETS())
  h.store.set('config', { ...(h.store.get('config') as any), hiddenPrs: ['Org/Repo#8'] })
  await start($, h.clock)
  const out = await $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)
  expect(out.result).toMatch(/\[Repo#7\]/)
  expect(out.result).not.toMatch(/\[Repo#8\]/)
  expect(out.result).toMatch(/1 more PR left out/)
})

test('the prs tool follows the ticket filter too', async ($, on) => {
  const h = harness(on)
  h.setNodes(TWO_TICKETS())
  h.store.set('config', { ...(h.store.get('config') as any), tickets: ['AB#200'] })
  await start($, h.clock)
  const out = await $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)
  expect(out.result).toMatch(/\[Repo#8\]/)
  expect(out.result).not.toMatch(/\[Repo#7\]/)
  expect(out.result).toContain(' AB#200 ')
  expect(out.result).not.toContain('dev.azure.com')
  await $.command.run({ command: 'prs', args: `ticket-url ${ADO_LINK}` } as any)
  expect((await $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)).result).toContain('[AB#200](https://dev.azure.com/Contoso/_workitems/edit/200)')
})

test('/prs ticket-url sets, shows and clears the link template, and refuses one it cannot use', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  expect((await $.command.run({ command: 'prs', args: 'ticket-url' } as any)).text).toMatch(/^Tickets show as text/)
  for (const bad of ['http://x/{ticket}', 'https://x/no-placeholder', 'https://{ticket}.example.com/']) {
    expect((await $.command.run({ command: 'prs', args: `ticket-url ${bad}` } as any)).text).toMatch(/^Usage: \/prs ticket-url/)
  }
  expect((h.store.get('config') as any).ticketUrl ?? '').toBe('')
  await $.command.run({ command: 'prs', args: `ticket-url ${ADO_LINK}` } as any)
  expect((h.store.get('config') as any).ticketUrl).toBe(ADO_LINK)
  expect((await $.command.run({ command: 'prs', args: 'ticket-url' } as any)).text).toContain(ADO_LINK)
  await $.command.run({ command: 'prs', args: 'ticket-url OFF' } as any)
  expect((h.store.get('config') as any).ticketUrl).toBe('')
})

test('/prs tickets sets a preset or a regex, clears the ticks, and refuses a regex it cannot use', async ($, on) => {
  const h = harness(on)
  h.store.set('config', { ...(h.store.get('config') as any), tickets: ['AB#100'], ticketUrl: 'https://example.atlassian.net/browse/{ticket}' })
  h.setNodes([ticketedNode(7, 'SHOP-12 Add thing', 'feat')])
  await start($, h.clock)
  expect((await $.command.run({ command: 'prs', args: 'tickets' } as any)).text).toContain('`ado`')
  expect((await $.command.run({ command: 'prs', args: 'tickets (' } as any)).text).toMatch(/isn't a format/)
  await $.command.run({ command: 'prs', args: 'tickets JIRA' } as any)
  expect((h.store.get('config') as any).ticketFormat).toBe('jira')
  expect((h.store.get('config') as any).tickets).toEqual([])
  await h.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Link', text: 'SHOP-12' }))?.props?.href).toBe('https://example.atlassian.net/browse/SHOP-12')
  expect(await ui.find({ type: 'Text', text: 'Add thing' })).toBeDefined()
  await ui.unmount()
  await $.command.run({ command: 'prs', args: 'tickets SHOP-\\d+ ?' } as any) // a regex may hold spaces
  expect((h.store.get('config') as any).ticketFormat).toBe('SHOP-\\d+ ?')
  await $.command.run({ command: 'prs', args: 'tickets off' } as any)
  expect((h.store.get('config') as any).ticketFormat).toBe('')
})

test('the first time PR Radar runs without a ticket format, it asks once for one', async ($, on) => {
  const h = harness(on)
  h.store.set('config', { osNotifications: false })
  await start($, h.clock)
  expect(h.toasts.filter((t) => t.includes('/prs tickets'))).toHaveLength(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Link', text: /^AB#/ })).toBeUndefined()
  await ui.unmount()
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await h.clock.settle()
  expect(h.toasts.filter((t) => t.includes('/prs tickets'))).toHaveLength(1)
})

test('a session nobody sees, such as claude -p, leaves the first-run question for a later one', async ($, on) => {
  const h = harness(on)
  h.store.set('config', { osNotifications: false })
  await $.session.start({ surface: 'terminal', isInteractive: false, cwd: '/work' })
  await h.clock.settle()
  expect(h.store.get('ticketsAsked')).toBeUndefined()
  expect(h.toasts.filter((t) => t.includes('/prs tickets'))).toHaveLength(0)
})

test('a ticket format set in another session reaches this one', async ($, on) => {
  const h = harness(on)
  h.setNodes([ticketedNode(7, 'SHOP-12 Add thing', 'feat')])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^SHOP-12 Add thing$/ })).toBeDefined() // no ticket found yet
  h.store.set('config', { ...(h.store.get('config') as any), ticketFormat: 'jira' })
  await h.clock.advance(60_000)
  expect(await ui.find({ type: 'Text', text: /^SHOP-12$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Add thing$/ })).toBeDefined()
  await ui.unmount()
})

test('a PR GitHub search still lists after it closed or merged is left out', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  h.setNodes([
    prNode([]),
    { ...ticketedNode(8, 'Closed one', 'closed'), state: 'CLOSED' },
    { ...ticketedNode(9, 'Merged one', 'merged'), state: 'MERGED' },
  ])
  await h.clock.advance(5 * 60_000)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Repo#7/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Repo#(8|9)/ })).toBeUndefined()
  await ui.unmount()
})

test('a ticked ticket whose PRs are all gone stops filtering, and stays in the list to untick', async ($, on) => {
  const h = harness(on)
  h.setNodes(TWO_TICKETS())
  h.store.set('config', { ...(h.store.get('config') as any), tickets: ['AB#999'] })
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeDefined()
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'ticket-AB#999' }))?.props?.label).toBe('☑ AB#999 (0)')
  await ui.press({ key: 'ticket-AB#999' })
  expect((h.store.get('config') as any).tickets).toEqual([])
  await ui.unmount()
})

{
  test('Copy for Teams copies a plain-text message', async ($, on) => {
    const h = harness(on)
    h.store.set('config', { ...(h.store.get('config') as any), ticketUrl: ADO_LINK })
    h.setNodes([ticketedNode(7, 'AB#100 Add thing', 'feat')])
    await start($, h.clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.press({ key: 'teams-Org/Repo#7' })
    expect(h.copies.at(-1)).toBe('Hey team, I have a PR up for review. Would appreciate your feedback 🙏\n\n' +
      'PR: Repo #7 https://github.com/Org/Repo/pull/7\nStory: AB#100 https://dev.azure.com/Contoso/_workitems/edit/100')
    expect(h.toasts).toContain('Teams message for Repo#7 copied. Paste it in Teams.')
    await ui.unmount()
  })
}

test('Copy for Teams runs the /prs teams-script script when it copies', async ($, on) => {
  const h = harness(on, { teamsScript: 'rich' })
  h.store.set('config', { ...(h.store.get('config') as any), teamsScript: '~/bin/teams.sh' })
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'teams-Org/Repo#7' })
  expect(h.scriptCalls).toEqual([['Org/Repo#7', '--copy']])
  expect(h.envs.get('script')?.GH_TOKEN).toBe('tok-me') // as the account PR Radar shows
  expect(h.copies).toEqual([])
  expect(h.toasts).toContain('Teams message for Repo#7 copied. Paste it in Teams.')
  await ui.unmount()
})

for (const [teamsScript, when, said] of [
  ['no-clipboard', "when the script doesn't copy", "The Teams script didn't copy ((no clipboard tool found)). Copying the plain-text message instead."],
  ['fails', 'when the script fails', "The Teams script didn't copy (gh: not found). Copying the plain-text message instead."],
  ['throws', "when the script can't run", "The Teams script didn't run ("],
] as const) {
  test(`Copy for Teams copies the plain-text message ${when}`, async ($, on) => {
    const h = harness(on, { teamsScript })
    h.store.set('config', { ...(h.store.get('config') as any), teamsScript: TEAMS_SCRIPT })
    await start($, h.clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.press({ key: 'teams-Org/Repo#7' })
    expect(h.scriptCalls.length).toBe(1)
    expect(h.toasts.some((t) => t.startsWith(said) && t.endsWith('Copying the plain-text message instead.'))).toBe(true)
    expect(h.copies.at(-1)).toMatch(/^Hey team, I have a PR up for review/)
    expect(h.toasts).toContain('Teams message for Repo#7 copied. Paste it in Teams.')
    await ui.unmount()
  })
}

test("Copy for Teams copies plain text, without a word, when the script's file is gone", async ($, on) => {
  const h = harness(on)
  h.store.set('config', { ...(h.store.get('config') as any), teamsScript: TEAMS_SCRIPT })
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'teams-Org/Repo#7' })
  expect(h.scriptCalls).toEqual([])
  expect(h.copies.at(-1)).toMatch(/^Hey team/)
  expect(h.toasts.some((t) => /Teams script/.test(t))).toBe(false)
  await ui.unmount()
})

test('/prs teams-script sets, shows and clears the script, and refuses a path it cannot use', async ($, on) => {
  const h = harness(on, { teamsScript: 'rich' })
  await start($, h.clock)
  const run = async (args: string) => (await $.command.run({ command: 'prs', args } as any)).text
  expect(await run('teams-script')).toMatch(/copies plain text/)
  expect(await run('teams-script bin/teams.sh')).toMatch(/^Usage/) // relative
  expect(await run('teams-script ~/bin/other.sh')).toBe("There's no file at /home/me/bin/other.sh.")
  expect(await run('teams-script /home/me/my scripts/t.sh')).toBe("There's no file at /home/me/my scripts/t.sh.") // spaces kept
  expect((h.store.get('config') as any).teamsScript).toBeUndefined()
  expect(await run('teams-script ~/bin/teams.sh')).toMatch(/now runs ~\/bin\/teams.sh/)
  expect((h.store.get('config') as any).teamsScript).toBe('~/bin/teams.sh')
  expect(await run('teams-script')).toMatch(/runs ~\/bin\/teams.sh/)
  expect(await run('teams-script off')).toMatch(/plain text again/)
  expect((h.store.get('config') as any).teamsScript).toBe('')
})

const draftNode = () => ({ ...prNode([]), isDraft: true, mergeStateStatus: 'DRAFT' })

test('a draft PR gets Mark ready for review, which runs gh pr ready and refreshes', async ($, on) => {
  const h = harness(on)
  h.setNodes([draftNode()])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'merge-Org/Repo#7' })).toBeUndefined()
  expect((await ui.find({ key: 'ready-Org/Repo#7' }))?.props?.label).toBe('Mark ready for review')

  h.setNodes([prNode([])]) // what GitHub answers once the PR is out of draft
  await ui.press({ key: 'ready-Org/Repo#7' })
  expect(h.ghCalls).toContainEqual(['pr', 'ready', '7', '--repo', 'Org/Repo'])
  expect(h.toasts).toContain('Repo#7 is ready for review')
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeUndefined()
  await h.clock.settle()
  expect(await ui.find({ key: 'merge-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test('a PR that is not a draft has no Mark ready button', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeUndefined()
  await ui.unmount()
})

test('when GitHub refuses Mark ready, a toast says why and the button stays', async ($, on) => {
  const h = harness(on, { readyFails: true })
  h.setNodes([draftNode()])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'ready-Org/Repo#7' })
  expect(h.toasts).toContain("Couldn't mark Repo#7 ready for review: GraphQL: Resource not accessible by integration")
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

const tick = () => new Promise((r) => setTimeout(r, 0))

test('Mark ready shows its progress instead of the button while GitHub answers', async ($, on) => {
  const h = harness(on)
  h.setNodes([draftNode()])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const release = h.hold('ready')
  const pressed = ui.press({ key: 'ready-Org/Repo#7' })
  await tick()
  expect(await ui.find({ type: 'Text', text: 'Marking ready for review…' })).toBeDefined()
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeUndefined()
  h.setNodes([prNode([])])
  release()
  await pressed
  await h.clock.settle()
  expect(h.ghCalls.filter((c) => c[1] === 'ready').length).toBe(1)
  expect(await ui.find({ key: 'merge-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test('Mark ready during a refresh that started before it still ends on the ready PR', async ($, on) => {
  const h = harness(on)
  h.setNodes([draftNode()])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const release = h.hold('graphql')
  const refreshing = ui.press({ key: 'refresh' }) // asks GitHub while the PR is still a draft
  await tick()
  h.setNodes([prNode([])]) // GitHub's answer from here on
  const readying = ui.press({ key: 'ready-Org/Repo#7' }) // its refresh waits for the running one
  await tick()
  release()
  await refreshing
  await readying
  await h.clock.settle()
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ key: 'merge-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test("gh runs as the account PR Radar shows, whichever account gh has active", async ($, on) => {
  const h = harness(on)
  h.setNodes([draftNode()])
  await start($, h.clock)
  expect(h.ghCalls).toContainEqual(['auth', 'token', '--hostname', 'github.com', '--user', 'me'])
  expect(h.envs.get('auth token')).toMatchObject({ GH_TOKEN: '', GITHUB_TOKEN: '' })
  expect(h.envs.get('graphql')?.GH_TOKEN).toBe('tok-me')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  h.setNodes([prNode([])]) // out of draft once marked ready, so it can be merged next
  await ui.press({ key: 'ready-Org/Repo#7' })
  expect(h.envs.get('pr ready')?.GH_TOKEN).toBe('tok-me')
  await h.clock.settle()
  await ui.press({ key: 'merge-Org/Repo#7' })
  await ui.press({ key: 'confirm-Org/Repo#7' })
  expect(h.envs.get('pr merge')?.GH_TOKEN).toBe('tok-me')
  await ui.unmount()
})

test("once gh has the account's token again, the next refresh uses it, and /prs debug says why it couldn't before", async ($, on) => {
  const h = harness(on, { noAccountToken: true })
  await start($, h.clock)
  expect(h.envs.get('graphql')?.GH_TOKEN).toBeUndefined()
  const debug = await $.command.run({ command: 'prs', args: 'debug' } as any)
  expect(debug.text).toMatch(/"accountToken": "no oauth token found for github.com account"/)
  h.setAccountToken(true)
  await $.command.run({ command: 'prs', args: 'refresh' } as any)
  await h.clock.settle()
  expect(h.envs.get('graphql')?.GH_TOKEN).toBe('tok-me')
  expect((await $.command.run({ command: 'prs', args: 'debug' } as any)).text).toMatch(/"accountToken": "found"/)
})

test("without a token for that account, gh keeps its active account", async ($, on) => {
  const h = harness(on, { noAccountToken: true })
  await start($, h.clock)
  expect(h.envs.get('graphql')?.GH_TOKEN).toBeUndefined()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test('a card shows its title without the ticket, the ticket in its caption, and its actions in one row', async ($, on) => {
  const h = harness(on)
  h.store.set('config', { ...(h.store.get('config') as any), ticketUrl: ADO_LINK })
  h.setNodes([ticketedNode(7, 'AB#100 Add thing', 'feat')])
  await start($, h.clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'Add thing' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'AB#100 Add thing' })).toBeUndefined()
    // ticket (linked to its work item), size, last update; the branch is left out
    expect((await ui.find({ type: 'Link', text: 'AB#100' }))?.props?.href).toBe('https://dev.azure.com/Contoso/_workitems/edit/100')
    expect((await ui.find({ type: 'Text', text: /^· \+3 −1 · updated 12h ago$/ }))?.props?.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: '+3' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '−1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /→/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'PR Radar' })).toBeDefined()
    const card: any = await ui.find({ key: 'card-Org/Repo#7' })
    const topRow = JSON.stringify(card.children[0])
    expect(topRow).toContain('Repo#7')
    expect(topRow).not.toMatch(/teams-|hide-|merge-/)
    const actions = JSON.stringify(await ui.find({ key: 'actions-Org/Repo#7' }))
    for (const key of ['merge-Org/Repo#7', 'teams-Org/Repo#7', 'hide-Org/Repo#7']) expect(actions).toContain(key)
    expect(await ui.find({ key: 'tickets' })).toBeDefined()
    expect(await ui.find({ key: 'refresh' })).toBeDefined()
    await ui.unmount()
  }
})

test('a PR without a ticket has a caption that starts at its size, and one with comments counts them', async ($, on) => {
  const h = harness(on)
  h.setNodes([ticketedNode(9, 'Chore', 'chore/deps')])
  await start($, h.clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /chore\/deps|AB#|💬/ })).toBeUndefined()
  expect(await ui.find({ type: 'Link', text: /^AB#/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^\+3 −1 · updated 12h ago$/ })).toBeDefined()
  await ui.unmount()

  h.setNodes([prNode([{ id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' }])])
  await h.clock.advance(5 * 60_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /💬 1 · updated/ })).toBeDefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- sections and folding

const BOB = { id: 'c1', login: 'bob', body: 'first', at: '2026-10-05T01:00:00Z' }
const conflicted = (n: number) => ({ ...ticketedNode(n, 'Conflicted', 'conflicted'), mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })
const awaiting = (n: number) => ({ ...ticketedNode(n, 'Awaiting', 'awaiting'), reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', latestOpinionatedReviews: { nodes: [] } })
const draft = (n: number) => ({ ...ticketedNode(n, 'Drafted', 'drafted'), isDraft: true, mergeStateStatus: 'DRAFT' })
// Five PRs, more than start open: #7 ready with a comment, #8 awaiting review, #9 a draft, #10 conflicted, #11 ready.
const LONG_LIST = (...comments: Array<typeof BOB>) => [prNode(comments.length ? comments : [BOB]), awaiting(8), draft(9), conflicted(10), ticketedNode(11, 'Ready', 'ready')]

test('the pane lists the PRs under a heading per status, worst first, each with its count', async ($, on) => {
  const h = harness(on)
  h.setNodes(LONG_LIST())
  await start($, h.clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const headings = await ui.findAll({ type: 'Text', text: /^(NEEDS ACTION|WAITING|READY TO MERGE)$/ })
    expect(headings.map((t) => t.text)).toEqual(['NEEDS ACTION', 'WAITING', 'READY TO MERGE'])
    const cards = (await ui.findAll({ type: 'Box' })).map((b) => b.key).filter((k) => k?.startsWith('card-'))
    expect(cards.map((k) => k!.slice('card-Org/Repo#'.length))).toEqual(['10', '8', '9', '7', '11'])
    expect(new Set(headings.map((t) => t.props.color)).size).toBe(3) // each in its status color
    expect((await ui.findAll({ type: 'Text', text: /^· \d+$/ })).map((t) => t.text)).toEqual(['· 1', '· 2', '· 2'])
    expect(await ui.find({ type: 'Text', text: '5 open' })).toBeDefined()
    await ui.unmount()
  }
})

test('a status with no PRs gets no heading', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'READY TO MERGE' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'NEEDS ACTION' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'WAITING' })).toBeUndefined()
  await ui.unmount()
})

test('in a longer list only the cards that need action start open, and the arrow opens and folds one', async ($, on) => {
  const h = harness(on)
  h.setNodes(LONG_LIST())
  await start($, h.clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // the conflicted PR is open: chips and the quiet actions
    expect((await ui.find({ key: 'fold-Org/Repo#10' }))?.props?.label).toBe('▾')
    expect(await ui.find({ key: 'hide-Org/Repo#10' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '⚠ conflicts' })).toBeDefined()
    // the rest are folded: name, headline, title and caption only
    expect((await ui.find({ key: 'fold-Org/Repo#7' }))?.props?.label).toBe('▸')
    const folded: any = await ui.find({ key: 'card-Org/Repo#7' })
    expect(folded.children.length).toBe(4) // three lines and the merge button
    expect(JSON.stringify(folded)).toContain('ready to merge')
    expect(JSON.stringify(folded)).toContain('Add thing')
    for (const key of ['hide-Org/Repo#7', 'teams-Org/Repo#7', 'actions-Org/Repo#7', 'more-c1']) expect(await ui.find({ key })).toBeUndefined()
    expect(JSON.stringify(folded)).not.toContain('approved by carol')
    expect(await ui.find({ type: 'Link', text: /bob commented/ })).toBeUndefined()
    expect(((await ui.find({ key: 'card-Org/Repo#8' })) as any).children.length).toBe(3)

    await ui.press({ key: 'fold-Org/Repo#7' })
    expect((await ui.find({ key: 'fold-Org/Repo#7' }))?.props?.label).toBe('▾')
    expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeDefined()
    expect(await ui.find({ type: 'Link', text: /bob commented/ })).toBeDefined()
    expect(await ui.find({ key: 'hide-Org/Repo#8' })).toBeUndefined()

    // a card that needs action folds too, and stays folded
    await ui.press({ key: 'fold-Org/Repo#10' })
    expect(await ui.find({ key: 'hide-Org/Repo#10' })).toBeUndefined()
    await ui.press({ key: 'fold-Org/Repo#7' })
    expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeUndefined()
    await ui.press({ key: 'fold-Org/Repo#10' }) // back as it started, for the next app
    await ui.unmount()
  }
})

test('a list of up to three PRs starts with every card open', async ($, on) => {
  const h = harness(on)
  h.setNodes([prNode([BOB]), awaiting(8), draft(9)])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (const n of [7, 8, 9]) expect(await ui.find({ key: `hide-Org/Repo#${n}` })).toBeDefined()
  await ui.press({ key: 'fold-Org/Repo#8' })
  expect(await ui.find({ key: 'hide-Org/Repo#8' })).toBeUndefined()
  expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeDefined()
  await ui.unmount()
})

test('a card keeps its fold when the list grows, and opens by itself when its PR comes to need action', async ($, on) => {
  const h = harness(on)
  h.setNodes([prNode([BOB]), awaiting(8), draft(9)])
  await start($, h.clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'fold-Org/Repo#8' })
  await ui.unmount()

  // a fourth and a fifth PR arrive: the ones already listed stay as they were
  h.setNodes([prNode([BOB]), awaiting(8), draft(9), ticketedNode(11, 'Ready', 'ready'), ticketedNode(12, 'Also ready', 'also')])
  await h.clock.advance(5 * 60_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'hide-Org/Repo#9' })).toBeDefined()
  expect(await ui.find({ key: 'hide-Org/Repo#8' })).toBeUndefined()
  expect(await ui.find({ key: 'hide-Org/Repo#11' })).toBeUndefined()
  await ui.unmount()

  // the folded #8 and #11 get merge conflicts: both open
  h.setNodes([prNode([BOB]), conflicted(8), draft(9), conflicted(11), ticketedNode(12, 'Also ready', 'also')])
  await h.clock.advance(5 * 60_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'hide-Org/Repo#8' })).toBeDefined()
  expect(await ui.find({ key: 'hide-Org/Repo#11' })).toBeDefined()
  expect(await ui.find({ key: 'hide-Org/Repo#12' })).toBeUndefined()
  // folded again by hand, it stays folded while it still needs action
  await ui.press({ key: 'fold-Org/Repo#8' })
  await h.clock.advance(5 * 60_000)
  expect(await ui.find({ key: 'hide-Org/Repo#8' })).toBeUndefined()
  await ui.unmount()
})

test('a folded card keeps its main button: merging and Mark ready work without opening it', async ($, on) => {
  const h = harness(on)
  h.setNodes(LONG_LIST())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ key: 'merge-Org/Repo#8' })).toBeUndefined()
  expect((await ui.find({ key: 'ready-Org/Repo#9' }))?.props?.label).toBe('Mark ready for review')
  await ui.press({ key: 'merge-Org/Repo#7' })
  expect(await ui.find({ key: 'hide-Org/Repo#7' })).toBeUndefined() // still folded while it asks
  await ui.press({ key: 'confirm-Org/Repo#7' })
  expect(h.ghCalls).toContainEqual(['pr', 'merge', '7', '--repo', 'Org/Repo', '--squash', '--match-head-commit', SHA])
  await ui.press({ key: 'ready-Org/Repo#9' })
  expect(h.ghCalls).toContainEqual(['pr', 'ready', '9', '--repo', 'Org/Repo'])
  await ui.unmount()
})

test('a folded card flags a new comment with NEW beside its caption, until it fades', async ($, on) => {
  const h = harness(on)
  h.setNodes(LONG_LIST())
  await start($, h.clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'NEW' })).toBeUndefined()
  await ui.unmount()

  h.setNodes(LONG_LIST(BOB, { id: 'c3', login: 'dan', body: 'please rename', at: '2026-10-05T03:00:00Z' }))
  await h.clock.advance(5 * 60_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'more-c3' })).toBeUndefined() // folded: the comment itself isn't drawn
  expect(JSON.stringify(await ui.find({ key: 'card-Org/Repo#7' }))).toContain('"NEW"')
  expect(JSON.stringify(await ui.find({ key: 'card-Org/Repo#8' }))).not.toContain('"NEW"')
  // opened, the badge is on the comment alone
  await ui.press({ key: 'fold-Org/Repo#7' })
  expect(await ui.findAll({ type: 'Text', text: 'NEW' })).toHaveLength(1)
  await ui.press({ key: 'fold-Org/Repo#7' })
  await ui.unmount()

  await h.clock.advance(61_000)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'NEW' })).toBeUndefined()
  await ui.unmount()
})

// A PR whose comments come from these authors, `bot` marking a bot account.
const withComments = (...cs: Array<{ id: string; login: string; bot?: boolean; at: string; assoc?: string }>) => ({
  ...prNode([]),
  comments: { totalCount: cs.length, nodes: cs.map((c) => ({
    id: c.id, author: { login: c.login, __typename: c.bot ? 'Bot' : 'User' }, authorAssociation: c.assoc ?? (c.bot ? 'NONE' : 'MEMBER'),
    body: 'please fix', createdAt: c.at, url: `https://x/${c.id}`,
  })) },
})
const DAN = { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' }
const FIRST = { id: 'c1', login: 'bob', at: '2026-10-05T01:00:00Z' }
const REVIEW_COMMAND = '/pr-radar:autofix https://github.com/Org/Repo/pull/7'
// The next refresh, then past the moment a claim on new comments is left to settle.
async function refresh(h: { clock: any }) {
  await h.clock.advance(5 * 60_000)
  await h.clock.settle()
  await h.clock.advance(2_000)
  await h.clock.settle()
}

test('a new review comment on the PR this session has checked out runs autofix here, once', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  expect(h.submits).toEqual([]) // the comments already there are not new

  h.setNodes([withComments(FIRST, { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
  expect(h.toasts.some((t) => /running \/pr-radar:autofix in this session/.test(t))).toBe(true)

  await refresh(h)
  expect(h.submits.length).toBe(1)
})

test('Copilot starts it; my own comments and other bots do not', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST,
    { id: 'c2', login: 'me', at: '2026-10-05T03:00:00Z' },
    { id: 'c3', login: 'github-actions', bot: true, at: '2026-10-05T04:00:00Z' },
    { id: 'c4', login: 'sonarqubecloud', bot: true, at: '2026-10-05T05:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([])

  h.setNodes([withComments(FIRST, { id: 'c5', login: 'copilot-pull-request-reviewer', bot: true, at: '2026-10-05T06:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

test('a session on another branch leaves the PR alone', async ($, on) => {
  const h = harness(on, { branch: 'other' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test('a session in another clone of a different repository leaves the PR alone', async ($, on) => {
  const h = harness(on, { branch: 'feat', remote: 'https://github.com/Org/Other.git' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test('/prs autofix-command runs another command with the PR link, and default goes back', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const run = async (args: string) => (await $.command.run({ command: 'prs', args } as any)).text
  expect(await run('autofix-command')).toMatch(/runs \/pr-radar:autofix/)
  expect(await run('autofix-command bad!name')).toMatch(/^Usage/)
  expect(await run('autofix-command my-skill extra')).toMatch(/^Usage/)
  expect(await run('autofix-command /my-tools:fix-comments')).toBe("Autofix now runs /my-tools:fix-comments with the PR's link.")
  expect((h.store.get('config') as any).autofixCommand).toBe('my-tools:fix-comments')

  h.setNodes([withComments(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual(['/my-tools:fix-comments https://github.com/Org/Repo/pull/7'])
  expect(h.toasts.some((t) => /running \/my-tools:fix-comments in this session/.test(t))).toBe(true)

  expect(await run('autofix-command default')).toBe("Autofix now runs /pr-radar:autofix with the PR's link.")
  expect((h.store.get('config') as any).autofixCommand).toBe('')
  await run('autofix off')
  expect(await run('autofix-command my-skill')).toBe("Autofix now runs /my-skill with the PR's link. It's off: `/prs autofix on` turns it on.")
})

test('/prs autofix off stops it', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const reply = await $.command.run({ command: 'prs', args: 'autofix off' } as any)
  expect(reply.text).toMatch(/no longer/)
  h.setNodes([withComments(FIRST, { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' })])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test('another session that already claimed the batch runs it instead of this one', async ($, on) => {
  const h = harness(on, { branch: 'feat', otherSessionClaims: true })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, { id: 'c2', login: 'dan', at: '2026-10-05T03:00:00Z' })])
  await refresh(h)
  expect((h.store.get('autofix:Org/Repo#7') as any).at).toBe('2026-10-05T03:00:00Z') // claimed, by the other session
  expect(h.submits).toEqual([])
})

test('the first comment on a PR that had none starts it', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments()])
  await start($, h.clock)
  h.setNodes([withComments(DAN)])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

test('a session that only reads the shared cache starts it too', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const cache: any = h.store.get('cache')
  const pr = cache.prs[0]
  const comment = { ...pr.activity[0], id: 'c9', author: 'dan', at: '2026-10-05T09:00:00Z' }
  h.store.set('cache', { ...cache, fetchedAtMs: cache.fetchedAtMs + 1, prs: [{ ...pr, activity: [comment, ...pr.activity] }] })
  h.store.set('lease', { session: 'session-2', until: Number.MAX_SAFE_INTEGER }) // another session fetches
  const fetches = h.ghCalls.filter((c) => c.includes('graphql')).length
  await h.clock.advance(60_000)
  await h.clock.settle()
  await h.clock.advance(2_000)
  await h.clock.settle()
  expect(h.ghCalls.filter((c) => c.includes('graphql')).length).toBe(fetches)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

test("another PR's record is left as it was", async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.store.set('autofix:Org/Repo#8', { at: '2026-10-05T02:00:00Z', session: 'session-2' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
  expect(h.store.get('autofix:Org/Repo#8')).toEqual({ at: '2026-10-05T02:00:00Z', session: 'session-2' })
})

test('a remote with an SSH host alias and other casing matches', async ($, on) => {
  const h = harness(on, { branch: 'feat', remote: 'git@github.com-work:org/repo.git' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

const fromFork = (...cs: any[]) => ({ ...withComments(...cs), headRepository: { nameWithOwner: 'me/Repo' } })

test("a PR from a fork isn't matched by a clone of the repo it targets", async ($, on) => {
  const h = harness(on, { branch: 'feat', remote: 'https://github.com/Org/Repo.git' })
  h.setNodes([fromFork(FIRST)])
  await start($, h.clock)
  h.setNodes([fromFork(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test('a PR from a fork is matched by a clone of the fork', async ($, on) => {
  const h = harness(on, { branch: 'feat', remote: 'https://github.com/me/Repo/' })
  h.setNodes([fromFork(FIRST)])
  await start($, h.clock)
  h.setNodes([fromFork(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

test("a comment from someone without access to the repo doesn't start it", async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, { ...DAN, assoc: 'NONE' })])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test("a hidden PR doesn't start it", async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.store.set('config', { ...(h.store.get('config') as any), hiddenPrs: ['Org/Repo#7'] })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([withComments(FIRST, DAN)])
  await refresh(h)
  expect(h.submits).toEqual([])
})

test("comments that arrived while autofix was off don't run when it's turned back on", async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  await $.command.run({ command: 'prs', args: 'autofix off' } as any)
  h.setNodes([withComments(FIRST, DAN)])
  await refresh(h)
  await $.command.run({ command: 'prs', args: 'autofix on' } as any)
  await refresh(h)
  expect(h.submits).toEqual([])
})

// The per-minute check of the session's own PR, between the 5-minute refreshes.
const restChecks = (h: { ghCalls: string[][] }) => h.ghCalls.filter((c) => c[0] === 'api' && c[1] === 'repos/Org/Repo/pulls/7').length
const fetches = (h: { ghCalls: string[][] }) => h.ghCalls.filter((c) => c.includes('graphql')).length
async function minutes(h: { clock: any }, n: number) {
  for (let i = 0; i < n; i++) {
    await h.clock.advance(60_000)
    await h.clock.settle()
  }
  await h.clock.advance(2_000) // past the claim's settling
  await h.clock.settle()
}

test('a new comment on the PR this session has checked out starts autofix within a minute', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  h.setNodes([{ ...withComments(FIRST, DAN), updatedAt: '2026-10-05T03:00:00Z' }])
  await minutes(h, 1)
  expect(h.submits).toEqual([REVIEW_COMMAND])
})

test('the minute check refreshes nothing while the PR is unchanged', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const before = fetches(h)
  await minutes(h, 3)
  expect(restChecks(h)).toBe(3)
  expect(fetches(h)).toBe(before)
})

test('a change the refresh does not show yet refreshes once, not every minute', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const before = fetches(h)
  h.setRestUpdatedAt('2026-10-05T03:00:00Z')
  await minutes(h, 3)
  expect(fetches(h)).toBe(before + 1)
})

test('an answer no newer than the cache refreshes nothing', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const before = fetches(h)
  h.setRestUpdatedAt('2026-10-04T23:00:00Z')
  await minutes(h, 2)
  expect(fetches(h)).toBe(before)
})

test('while another session holds the lease, the minute check leaves the fetch to it', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  const before = fetches(h)
  h.store.set('lease', { session: 'session-2', until: Number.MAX_SAFE_INTEGER })
  h.setRestUpdatedAt('2026-10-05T03:00:00Z')
  await minutes(h, 2)
  expect(fetches(h)).toBe(before)
})

test("a hidden PR isn't checked each minute", async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.store.set('config', { ...(h.store.get('config') as any), hiddenPrs: ['Org/Repo#7'] })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  await minutes(h, 2)
  expect(restChecks(h)).toBe(0)
})

test('a session on another branch does not check the PR each minute', async ($, on) => {
  const other = harness(on, { branch: 'other' })
  other.setNodes([withComments(FIRST)])
  await start($, other.clock)
  await minutes(other, 2)
  expect(restChecks(other)).toBe(0)
})

test('/prs autofix off stops the minute check', async ($, on) => {
  const h = harness(on, { branch: 'feat' })
  h.setNodes([withComments(FIRST)])
  await start($, h.clock)
  await $.command.run({ command: 'prs', args: 'autofix off' } as any)
  const before = restChecks(h)
  await minutes(h, 2)
  expect(restChecks(h)).toBe(before)
})

// ---------------------------------------------------------------- sub-sessions

const url = (n: number) => `https://github.com/Org/Repo/pull/${n}`
const PARENT: SessionFile = { sessionId: 'local_parent', title: '🔵 AB#10080 Checkout: cart rules', prs: [] }
const FAMILY = () => [
  PARENT,
  { sessionId: 'local_t2', title: '🔴 AB#10091 T2: rule trees', spawnedFrom: { sessionId: 'local_parent' }, prs: [{ url: url(7) }] },
  { sessionId: 'local_t7', title: 'AB#10093 T7: settings tab', spawnedFrom: { sessionId: 'local_parent' }, prs: [{ url: url(8) }] },
  { sessionId: 'local_alone', title: 'AB#200 other', prs: [{ url: url(9) }] },
] as SessionFile[]
const FAMILY_PRS = () => [
  ticketedNode(7, 'AB#10091 add rule trees', 'feat'),
  ticketedNode(8, 'AB#10093 settings tab', 'feat-2'),
  ticketedNode(9, 'AB#200 Other change', 'other'),
]

test("PRs from sub-sessions sit under the parent session's ticket, and ticking it shows all of them", async ($, on) => {
  const h = harness(on, { sessions: FAMILY() })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tickets' })
  const menu = JSON.stringify(await ui.find({ key: 'ticket-menu' }))
  expect((await ui.find({ key: 'ticket-AB#10080' }))?.props?.label).toBe('☐ AB#10080 · Checkout: cart rules (2)')
  expect((await ui.find({ key: 'indent-AB#10091' }))?.props?.paddingLeft).toBe(2)
  expect((await ui.find({ key: 'indent-AB#10093' }))?.props?.paddingLeft).toBe(2)
  expect(await ui.find({ key: 'indent-AB#200' })).toBeUndefined()
  // the parent comes right before its children
  expect(menu.indexOf('ticket-AB#10080')).toBeLessThan(menu.indexOf('ticket-AB#10091'))
  expect(menu.indexOf('ticket-AB#200')).toBeLessThan(menu.indexOf('ticket-AB#10080'))

  await ui.press({ key: 'ticket-AB#10080' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeUndefined()
  await ui.unmount()
})

test('a session record is read again only once it changes, and a new sub-session joins its parent', async ($, on) => {
  const h = harness(on, { sessions: FAMILY().slice(0, 2) })
  h.setNodes(FAMILY_PRS().slice(0, 2))
  await start($, h.clock)
  expect(h.reads.length).toBe(2)
  await refresh(h)
  expect(h.reads.length).toBe(2)

  h.setSession(FAMILY()[2])
  await refresh(h)
  expect(h.reads.length).toBe(3)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'ticket-AB#10080' }))?.props?.label).toMatch(/\(2\)$/)
  await ui.unmount()
})

test('a sub-session tree another version stored is rebuilt here, so Focus keeps up', async ($, on) => {
  const h = harness(on, { sessions: FAMILY().slice(0, 2) })
  h.setNodes(FAMILY_PRS().slice(0, 2))
  await start($, h.clock)
  // an older PR Radar in another session stores its tree, without a format, and
  // holds the fetch: this session has no fetch of its own to rebuild after
  h.store.set('lease', { session: 'session-2', until: Date.parse('2026-10-06T00:00:00Z') })
  h.store.set('lineage.v4', { ancestors: {}, titles: {}, sessions: {}, parked: [], openers: {} })
  h.setSession(FAMILY()[2]) // the session that opened #8 shows up
  await h.clock.advance(60_000)
  await h.clock.settle()
  expect((h.store.get('lineage.v4') as any).format).toBe('ado')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'focus-Org/Repo#8' })).toBeDefined()
  await ui.unmount()
  // its own tree, once stored, isn't rebuilt again
  const reads = h.reads.length
  await h.clock.advance(120_000)
  await h.clock.settle()
  expect(h.reads.length).toBe(reads)
})

for (const [when, setup] of [
  ['data is under a minute old', async (h: any) => { await h.clock.advance(30_000) }],
  ['another session just fetched', async (h: any) => { await h.clock.advance(90_000); h.store.set('cache', { ...(h.store.get('cache') as any), fetchedAtMs: Date.parse('2026-10-05T12:01:30Z') }) }],
  ['another session is fetching', async (h: any) => { await h.clock.advance(90_000); h.store.set('lease', { session: 'session-2', until: Date.parse('2026-10-06T00:00:00Z') }) }],
] as const) {
  test(`opening the pane doesn't fetch when ${when}`, async ($, on) => {
    const h = harness(on)
    await start($, h.clock)
    await setup(h)
    await h.clock.settle()
    const before = h.ghCalls.filter((c) => c.includes('graphql')).length
    await $.command.run({ command: 'prs', args: '' } as any)
    await h.clock.settle()
    expect(h.ghCalls.filter((c) => c.includes('graphql')).length).toBe(before)
  })
}

test('opening the pane refreshes data older than a minute', async ($, on) => {
  const h = harness(on)
  h.setNodes([{ ...prNode([]), isDraft: true, mergeStateStatus: 'DRAFT' }])
  await start($, h.clock)
  h.setNodes([prNode([])]) // marked ready for review elsewhere
  await h.clock.advance(90_000)
  await h.clock.settle()
  await $.command.run({ command: 'prs', args: '' } as any)
  await h.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'ready-Org/Repo#7' })).toBeUndefined()
  await ui.unmount()
})

const graphqlCount = (h: { ghCalls: string[][] }) => h.ghCalls.filter((c) => c.includes('graphql')).length

test('/prs as text fetches first when its data is over a minute old', async ($, on) => {
  const h = harness(on, { placed: false })
  h.setNodes([{ ...prNode([]), isDraft: true, mergeStateStatus: 'DRAFT' }])
  await start($, h.clock)
  h.setNodes([prNode([])]) // marked ready for review elsewhere
  await h.clock.advance(90_000)
  await h.clock.settle()
  const reply = await $.command.run({ command: 'prs', args: '' } as any)
  expect(reply.text).toMatch(/ready to merge/)
  expect(reply.text).not.toMatch(/draft/)
})

test('/prs as text waits for the session that is fetching and shows what it found', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  await h.clock.advance(90_000)
  await h.clock.settle()
  h.store.set('lease', { session: 'session-2', until: Date.parse('2026-10-06T00:00:00Z') })
  const before = graphqlCount(h)
  const replying = $.command.run({ command: 'prs', args: '' } as any)
  await h.clock.settle()
  // the other session stores what it found and hands the lease back
  const cache = h.store.get('cache') as any
  h.store.set('cache', { ...cache, fetchedAtMs: Date.parse('2026-10-05T12:01:31Z'), prs: cache.prs.map((p: any) => ({ ...p, title: 'Renamed elsewhere' })) })
  h.store.delete('lease')
  await h.clock.advance(1000)
  const reply = await replying
  expect(reply.text).toMatch(/Renamed elsewhere/)
  expect(graphqlCount(h)).toBe(before)
})

test('/prs as text stops waiting for another session after 30 seconds', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  await h.clock.advance(90_000)
  await h.clock.settle()
  h.store.set('lease', { session: 'session-2', until: Date.parse('2026-10-06T00:00:00Z') })
  const before = graphqlCount(h)
  let settled = false
  const replying = $.command.run({ command: 'prs', args: '' } as any).then((r: any) => { settled = true; return r })
  for (let i = 0; i < 29; i++) await h.clock.advance(1000)
  expect(settled).toBe(false)
  for (let i = 0; i < 2; i++) await h.clock.advance(1000)
  const reply = await replying
  expect(settled).toBe(true)
  expect(reply.text).toMatch(/\[Repo#7\]/)
  expect(graphqlCount(h)).toBe(before)
})

test('/prs as text takes what another session stored, even when it hands the lease back mid-check', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  await h.clock.advance(90_000)
  await h.clock.settle()
  h.store.set('lease', { session: 'session-2', until: Date.parse('2026-10-06T00:00:00Z') })
  const before = graphqlCount(h)
  const releaseLease = h.hold('lease')
  const replying = $.command.run({ command: 'prs', args: '' } as any)
  for (let i = 0; i < 5; i++) await tick() // this session read the lease: session-2's
  const cache = h.store.get('cache') as any
  h.store.set('cache', { ...cache, fetchedAtMs: Date.parse('2026-10-05T12:01:30Z'), prs: cache.prs.map((p: any) => ({ ...p, title: 'Renamed elsewhere' })) })
  h.store.delete('lease')
  releaseLease()
  const reply = await replying
  expect(reply.text).toMatch(/Renamed elsewhere/)
  expect(graphqlCount(h)).toBe(before)
})

test('/prs as text answers at once with the error when its own fetch fails', async ($, on) => {
  const h = harness(on, { placed: false })
  await start($, h.clock)
  await h.clock.advance(90_000)
  await h.clock.settle()
  h.setGraphqlFails(true)
  const before = graphqlCount(h)
  const reply = await $.command.run({ command: 'prs', args: '' } as any)
  expect(reply.text).toMatch(/\[Repo#7\]/)
  expect(graphqlCount(h)).toBe(before + 1)
})

test('the prs tool asked during the first fetch waits for it and fetches no more', async ($, on) => {
  const h = harness(on)
  const release = h.hold('graphql')
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const settling = h.clock.settle() // the first fetch starts, and waits on GitHub
  for (let i = 0; i < 10; i++) await tick()
  expect(graphqlCount(h)).toBe(1)
  const out = $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)
  for (let i = 0; i < 5; i++) await tick()
  release()
  expect((await out).result).toMatch(/\[Repo#7\]/)
  await settling
  await h.clock.settle()
  expect(graphqlCount(h)).toBe(1)
})

test('a refresh queued behind a poll that fails before fetching still runs', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const before = graphqlCount(h)
  const releaseLease = h.hold('lease')
  h.failStoreRead('lease')
  const both = Promise.all([ui.press({ key: 'refresh' }), ui.press({ key: 'refresh' })])
  for (let i = 0; i < 5; i++) await tick()
  releaseLease()
  await both
  await h.clock.settle()
  expect(graphqlCount(h)).toBe(before + 1)
  await ui.unmount()
})

test('a refresh asked for while another is starting waits for it instead of fetching alongside', async ($, on) => {
  const h = harness(on)
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const before = graphqlCount(h)
  const release = h.hold('graphql')
  const releaseLease = h.hold('lease') // both presses land while the first is still reading the lease
  const both = Promise.all([ui.press({ key: 'refresh' }), ui.press({ key: 'refresh' })])
  for (let i = 0; i < 5; i++) await tick()
  releaseLease()
  for (let i = 0; i < 5; i++) await tick()
  expect(graphqlCount(h)).toBe(before + 1)
  release()
  await both
  await h.clock.settle()
  expect(graphqlCount(h)).toBe(before + 2) // the second still runs, after the first
  await ui.unmount()
})

test('setting the ticket format rebuilds the sub-session tree', async ($, on) => {
  const h = harness(on, { sessions: FAMILY() })
  h.store.set('config', { osNotifications: false })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  await $.command.run({ command: 'prs', args: 'tickets ado' } as any)
  await h.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'ticket-AB#10080' }))?.props?.label).toBe('☐ AB#10080 · Checkout: cart rules (2)')
  expect((await ui.find({ key: 'indent-AB#10091' }))?.props?.paddingLeft).toBe(2)
  await ui.unmount()
})

test("without the app's session records the filter lists tickets flat, as before", async ($, on) => {
  const h = harness(on)
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'scope' })).toBeUndefined()
  await ui.press({ key: 'tickets' })
  expect(await ui.find({ key: 'ticket-AB#10080' })).toBeUndefined()
  expect(await ui.find({ key: 'indent-AB#10091' })).toBeUndefined()
  await ui.unmount()
})

test('a ticket nested under a parent counts all its PRs there, even one opened at the top level', async ($, on) => {
  const h = harness(on, { sessions: [...FAMILY(), { sessionId: 'local_top', title: 'AB#10091 more', prs: [{ url: url(10), own: true }] }] })
  h.setNodes([...FAMILY_PRS(), ticketedNode(10, 'AB#10091 more rule trees', 'feat-3')])
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'ticket-AB#10080' }))?.props?.label).toMatch(/\(3\)$/)
  await ui.press({ key: 'ticket-AB#10080' })
  expect(await ui.find({ key: 'card-Org/Repo#10' })).toBeDefined()
  await ui.unmount()
})

test('Focus on a card opens the session that opened the PR in the desktop app', async ($, on) => {
  const h = harness(on, { sessions: [...FAMILY(), { sessionId: 'local_old', title: 'AB#200 older try', isArchived: true, prs: [{ url: url(9), own: true }] }] })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'focus-Org/Repo#7' })
  expect(h.launches).toEqual([['xdg-open', 'claude://code/continue?session=local_t2']])
  // the session that opened #9 is archived: the app can't show it
  expect(await ui.find({ key: 'actions-Org/Repo#9' })).toBeDefined()
  expect(await ui.find({ key: 'focus-Org/Repo#9' })).toBeUndefined()
  expect(h.toasts.join('\n')).not.toMatch(/Couldn't open/)
  await ui.unmount()
  // a terminal's pane has none: xdg-open may wait there on the app it starts
  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await term.find({ key: 'actions-Org/Repo#7' })).toBeDefined()
  expect(await term.find({ key: 'focus-Org/Repo#7' })).toBeUndefined()
  await term.unmount()
})

test("a PR's card has no Focus in the session that opened it", async ($, on) => {
  const h = harness(on, { sessions: FAMILY().map((f) => (f.sessionId === 'local_t2' ? { ...f, cliSessionId: 'session-1' } : f)) })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'actions-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'focus-Org/Repo#7' })).toBeUndefined()
  await ui.unmount()
})

test('without the app\'s session records no card has Focus', async ($, on) => {
  const h = harness(on)
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'actions-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'focus-Org/Repo#7' })).toBeUndefined()
  await ui.unmount()
})

test("Focus says so when the OS can't open the app's link", async ($, on) => {
  const h = harness(on, { sessions: FAMILY(), launchFails: true })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'focus-Org/Repo#7' })
  expect(h.toasts.at(-1)).toBe("Couldn't open the session that opened this PR: no handler for claude://")
  await ui.unmount()
})

// ---------------------------------------------------------------- this session's PRs

// FAMILY, with this session (the harness's `session-1`) as `id` in it.
const asThisSession = (id: string) => FAMILY().map((f) => (f.sessionId === id ? { ...f, cliSessionId: 'session-1' } : f))

test("a session's pane and band show only the PRs opened in it and its sub-sessions, until Show all", async ($, on) => {
  const h = harness(on, { sessions: asThisSession('local_parent') })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '2 open in this session' })).toBeDefined()
  expect(await ui.find({ key: 'tickets' })).toBeUndefined()
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /Repo#9/ })).toBeUndefined()
  expect(await band.find({ type: 'Text', text: /Repo#7/ })).toBeDefined()

  await ui.press({ key: 'scope' })
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeDefined()
  expect(await ui.find({ key: 'tickets' })).toBeDefined()
  expect((await ui.find({ key: 'scope' }))?.props?.label).toBe('This session')
  expect(await band.find({ type: 'Text', text: /Repo#9/ })).toBeDefined()

  await ui.press({ key: 'scope' })
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeUndefined()
  await band.unmount()
  await ui.unmount()
})

test("a sub-session's pane shows only its own PR", async ($, on) => {
  const h = harness(on, { sessions: asThisSession('local_t2') })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeUndefined()
  await ui.unmount()
})

test('a session that opened no open PR shows them all, with no Show all button', async ($, on) => {
  const h = harness(on, { sessions: [...FAMILY(), { sessionId: 'local_me', cliSessionId: 'session-1', title: 'PR Radar code updates', prs: [] }] })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (const n of [7, 8, 9]) expect(await ui.find({ key: `card-Org/Repo#${n}` })).toBeDefined()
  expect(await ui.find({ key: 'scope' })).toBeUndefined()
  expect(await ui.find({ key: 'tickets' })).toBeDefined()
  await ui.unmount()
})

test("hiding this session's last PR shows them all again", async ($, on) => {
  const h = harness(on, { sessions: asThisSession('local_alone') })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  await ui.press({ key: 'hide-Org/Repo#9' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeUndefined()
  await ui.unmount()
})

test('while scoped, the ticket ticks wait for Show all, and the hidden list has only this session\'s PRs', async ($, on) => {
  const h = harness(on, { sessions: asThisSession('local_parent') })
  h.store.set('config', { osNotifications: false, ticketFormat: 'ado', tickets: ['AB#200'], hiddenPrs: ['Org/Repo#8'] })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeDefined()
  expect((await ui.find({ key: 'show-hidden' }))?.props?.label).toBe('▸ 1 hidden PR')
  await ui.press({ key: 'show-hidden' })
  await ui.press({ key: 'unhide-Org/Repo#8' })
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeDefined()
  await ui.press({ key: 'scope' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeDefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- Postponed and Old sessions

test('PRs from sessions in Postponed or Old leave the list until Show hidden PRs', async ($, on) => {
  const h = harness(on, { sessions: FAMILY(), groups: { postponed: ['local_parent'], Old: ['local_gone'], WIP: ['local_alone'] } })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  // #7 and #8 were opened in sub-sessions of the postponed session
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  expect(await ui.find({ key: 'card-Org/Repo#8' })).toBeUndefined()
  expect(await ui.find({ key: 'card-Org/Repo#9' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '1 open' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: /Repo#7/ })).toBeUndefined()
  await ui.press({ key: 'tickets' })
  expect(await ui.find({ key: 'ticket-AB#10080' })).toBeUndefined()
  await ui.press({ key: 'tickets' })
  expect((await ui.find({ key: 'show-parked' }))?.props?.label).toBe('Show hidden PRs from Postponed and Old (2)')

  await ui.press({ key: 'show-parked' })
  for (const n of [7, 8, 9]) expect(await ui.find({ key: `card-Org/Repo#${n}` })).toBeDefined()
  expect(await band.find({ type: 'Text', text: /Repo#7/ })).toBeDefined()
  expect((await ui.find({ key: 'show-parked' }))?.props?.label).toBe('Hide PRs from Postponed and Old (2)')

  await ui.press({ key: 'show-parked' })
  expect(await ui.find({ key: 'card-Org/Repo#7' })).toBeUndefined()
  await band.unmount()
  await ui.unmount()
})

test('with every PR parked the pane says so, and the count follows the ticket filter', async ($, on) => {
  const h = harness(on, { sessions: FAMILY(), groups: { Old: ['local_parent', 'local_alone'] } })
  h.store.set('config', { osNotifications: false, ticketFormat: 'ado', tickets: ['AB#10091'] })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'Your PRs here are all from Postponed or Old sessions.' })).toBeDefined()
  expect((await ui.find({ key: 'show-parked' }))?.props?.label).toBe('Show hidden PRs from Postponed and Old (1)')
  await ui.unmount()
})

test('without parked sessions there is no Show hidden PRs', async ($, on) => {
  const h = harness(on, { sessions: FAMILY(), groups: { WIP: ['local_parent'] } })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'show-parked' })).toBeUndefined()
  await ui.unmount()
})

test('the prs tool leaves out PRs from Postponed and Old sessions, and says so', async ($, on) => {
  const h = harness(on, { sessions: FAMILY(), groups: { Old: ['local_alone'] } })
  h.setNodes(FAMILY_PRS())
  await start($, h.clock)
  const out = await $.tool.call({ tool: 'mcp__pr-radar__prs' } as any)
  expect(out.result).not.toMatch(/\[Repo#9\]/)
  expect(out.result).toMatch(/\[Repo#7\]/)
  expect(out.result).toContain('1 more PR left out by the ticket filter, Hide in the /prs pane, or a session in Postponed or Old.')
})
