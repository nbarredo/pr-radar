// pr-radar: your open GitHub pull requests inside Claude Code.
//
// Draws a one-line summary in the band above the prompt of every session and a
// /prs pane with each PR's checks, review state, merge button and latest
// comments. Refreshes every 5 minutes through the gh CLI. Sessions share one
// cache in $.store and take a short lease before fetching, so only one session
// calls GitHub per interval and each new comment or approval notifies once.

import {
  BAD, MAX_ACTIVITY, OK, QUERY, WAITING, ago, canMerge, checksText, classify, diffEvents, displayName, fixableAt,
  mergeText, normalizeLogin, previewOf, reviewText, summarize, teamsMessage, TICKET_PRESETS, ticketFormat, ticketsOf, ticketUrl, titleWithoutTicket, verb,
} from './github.js'
import { lineage, sessionGroups, sessionRecord } from './sessions.js'

const PANE = 'pr-radar'
const TICK_MS = 60_000
const LEASE_MS = 90_000
const MAX_TOASTS = 5
const COMMENTS_SHOWN = 2
const OPEN_ALL_UP_TO = 3 // a list this short starts with every card open
const COMMENT_FULL = 3000
const DEFAULTS = {
  band: true,
  notifications: true,
  osNotifications: true,
  includeBots: false,
  intervalMinutes: 5,
  hiddenAuthors: ['github-actions'],
  orgs: [], // GitHub organizations to limit the search to; empty means every org
  tickets: [], // tickets ticked in the pane's filter (NO_TICKET for PRs with none); empty shows every PR
  hiddenPrs: [], // keys (`Org/Repo#7`) of PRs hidden from the pane, the band and notifications
  autofix: true, // new review comments on a session's own PR run /AUTOFIX_COMMAND there
  ticketFormat: '', // how tickets are written: a TICKET_PRESETS name or a regex; empty finds none
  ticketUrl: '', // a ticket's link, with {ticket} or {number} in it; empty draws tickets as text
  autofixCommand: '', // the command autofix runs with the PR's link; empty runs AUTOFIX_COMMAND
  teamsScript: '', // a script (absolute or ~/) that copies a richer Teams message; empty copies plain text
}
const NO_TICKET = 'none'
// A GitHub organization login: letters, digits and single hyphens, up to 39.
const ORG_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
const GH_CANDIDATES = ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', 'C:\\Program Files\\GitHub CLI\\gh.exe']
const AUTOFIX_COMMAND = 'pr-radar:autofix' // this plugin's skill, run with the PR's URL
// A slash command's name as `/prs autofix-command` takes it: a skill or a plugin's `plugin:skill`.
// What a Teams script says on stderr once it copied: "copied" on a line without "not", "nothing" or "n't".
const SCRIPT_COPIED = /^(?!.*(?:\bnot\b|\bnothing\b|n't)).*\bcopied\b/im
const COMMAND_NAME = /^[A-Za-z0-9][\w.-]*(?::[A-Za-z0-9][\w.-]*)?$/
const CLAIM_SETTLE_MS = 1500 // how long a claim on a batch of comments is left to settle
const MERGE_FLAGS = { SQUASH: '--squash', MERGE: '--merge', REBASE: '--rebase' }
const MERGE_LABEL = { SQUASH: 'Squash and merge', MERGE: 'Merge', REBASE: 'Rebase and merge' }
const DOT_COLOR = { [OK]: '#3fb950', [WAITING]: '#d29922', [BAD]: '#f85149' }
const RANK = { [BAD]: 0, [WAITING]: 1, [OK]: 2 }

let cfg = { ...DEFAULTS }
let fmt = null // cfg.ticketFormat compiled, see ticketFormat()
let fmtFor = null // the setting fmt was compiled from
let data = null // { login, fetchedAt, fetchedAtMs, prs }
let error = null
let fetching = false
let polling = null // the running poll, so a second one waits for it instead of fetching too
let again = null // { force, maxAgeMs }: a poll asked for while one ran; runs once it ends
let ghPath = null
let accountToken = null // for /prs debug: 'found', or why gh had no token for the shown account
let platform = null
const expandedPrs = new Set()
const expandedComments = new Set()
const cardOpen = new Map() // PR key -> { open, severity }: its fold, and its status when last drawn
let ticketMenuOpen = false
let showHidden = false
let showParked = false // Show hidden PRs pressed: PRs from Postponed or Old sessions are listed too
let allSessions = false // Show all pressed: this session's pane and band show every PR
const copyingTeams = new Set() // PR keys whose Teams message is being made
const readying = new Set() // PR keys being marked ready for review
let autofixing = false
let family = null // { ancestors: { prKey: [parent ticket, …] }, titles: { ticket: session title }, sessions: { prKey: [session id, …] }, parked: [prKey, …], openers: { prKey: { id, cli } } }
let familyNote = null // for /prs debug: what reading the session records came to
let readingSessions = false
let lineageTried = false // this session has read the session records at least once
let lineageSeen = null // the stored sub-session tree as this session last saw it, as JSON
const STALE_ON_OPEN_MS = 60_000 // opening the pane refreshes data older than this
const TEXT_WAIT_MS = 30_000 // how long /prs as text waits for another session's fetch
let lineagePending = null // PRs a read asked for while one was running
const SESSION_INDEX = 'sessionIndex.v4' // bump when sessionRecord's shape changes
const LINEAGE = 'lineage.v4' // bump when lineage()'s shape changes
const MAX_READ = 4 * 1024 * 1024 // what $.fs.read takes
const mergeUi = new Map() // PR key -> { stage: 'confirm' | 'merging' | 'done' | 'error', msg }

// Animation: one timer that runs only while something moves (a fetch, a merge,
// a fresh comment's NEW badge), advancing `frame` and redrawing.
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const FRAME_MS = 120
const FRESH_MS = 60_000
let frame = 0
let animTimer = null
let animNow = 0
const freshUntil = new Map() // activity id -> ms the NEW badge shows until
// The desktop app sends a press for the drawing it was made on, and every redraw
// hands out new addresses, so a pane redrawn each frame drops clicks. Once this
// session draws on the desktop, nothing animates: it redraws only on a change.
let drawsOnDesktop = false

// The terminal docks a pane on the right only in the fullscreen layout; on the
// classic main screen it opens above the prompt. Suggest the switch once per session.
const FULLSCREEN_TIP = 'Tip: run /tui fullscreen to dock PR Radar on the right (/tui default switches back)'
let fullscreenTipShown = false
let bandFullscreen = null // what the last AbovePrompt drawing reported

// ---------------------------------------------------------------- gh

async function findGh($) {
  if (ghPath) return ghPath
  for (const candidate of GH_CANDIDATES) {
    try {
      const r = await $.process.run([candidate, '--version'], { timeoutMs: 10_000 })
      if (r.exitCode === 0) return (ghPath = candidate)
    } catch {
      // not installed at this path; try the next
    }
  }
  throw new Error('GitHub CLI (gh) not found. Install it from https://cli.github.com and run `gh auth login`.')
}

// PR Radar shows the account it first saw (the stored login). With several
// accounts in gh, the active one can change under it, and searching as another
// account finds none of these PRs; so gh runs with that account's own token.
// Looked up on every call, not kept: a re-login, logout or unlocked keyring
// applies at once. Without one, gh keeps its active account.
async function accountEnv($) {
  const login = await $.store.get('login')
  if (typeof login !== 'string' || !login) return {}
  try {
    const bin = await findGh($)
    const r = await $.process.run([bin, 'auth', 'token', '--hostname', 'github.com', '--user', login], {
      timeoutMs: 10_000, env: { GH_TOKEN: '', GITHUB_TOKEN: '', GH_PROMPT_DISABLED: '1' },
    })
    const token = r.exitCode === 0 ? r.stdout.trim() : ''
    accountToken = token ? 'found' : (r.stderr || '').trim().split('\n')[0] || `gh auth token exited ${r.exitCode}`
    return token ? { GH_TOKEN: token } : {}
  } catch (e) {
    accountToken = e?.message || String(e)
    return {}
  }
}

async function gh($, args, timeoutMs = 60_000) {
  const bin = await findGh($)
  const r = await $.process.run([bin, ...args], { timeoutMs, env: { GH_PROMPT_DISABLED: '1', NO_COLOR: '1', ...(await accountEnv($)) } })
  if (r.exitCode !== 0) throw new Error((r.stderr || '').trim().split('\n')[0] || `gh exited ${r.exitCode}`)
  return r.stdout
}

async function fetchPrs($) {
  let login = await $.store.get('login')
  if (typeof login !== 'string' || !login) {
    login = (await gh($, ['api', 'user', '--jq', '.login'])).trim()
    await $.store.set('login', login)
  }
  const orgs = scopeOf(cfg).map((o) => ` org:${o}`).join('')
  const raw = await gh($, ['api', 'graphql', '-F', `q=is:pr is:open author:${login} archived:false${orgs} sort:updated-desc`, '-f', `query=${QUERY}`])
  const json = JSON.parse(raw)
  if (json.errors?.length) throw new Error(json.errors.map((x) => x.message || '?').join('; '))
  const hidden = new Set((cfg.hiddenAuthors || []).map(normalizeLogin))
  // GitHub's search can list a PR as open for a while after it closed or merged
  const prs = json.data.search.nodes.filter((n) => n?.state === 'OPEN').map((n) => summarize(n, hidden))
  return { login, prs }
}

// ---------------------------------------------------------------- refresh

function redraw($) {
  $.ui.invalidate('ui.render')
}

// The orgs the search is limited to, valid names only.
function scopeOf(c) {
  return (Array.isArray(c.orgs) ? c.orgs : []).filter((o) => typeof o === 'string' && ORG_NAME.test(o))
}
const scopeKey = (c) => scopeOf(c).map((o) => o.toLowerCase()).sort().join(',')

const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
// The tickets of the sessions above the one that opened the PR, nearest first.
const ancestorsOf = (p) => listOf(family?.ancestors?.[p.key])

// Each ticket's parent ticket, from the sessions the PRs were opened in. The
// first PR to place a ticket wins, and a link that would make a loop is left out.
function ticketParents(prs) {
  const parents = new Map()
  const climbs = (from, to) => {
    for (let t = from, i = 0; t && i < 50; t = parents.get(t), i++) if (t === to) return true
    return false
  }
  const attach = (child, parent) => {
    if (child && parent && child !== parent && !parents.has(child) && !climbs(parent, child)) parents.set(child, parent)
  }
  for (const p of prs) {
    const chain = ancestorsOf(p)
    for (const t of ticketsOf(p, fmt)) attach(t, chain[0])
    chain.forEach((t, i) => attach(t, chain[i + 1]))
  }
  return parents
}

// What the ticket filter files a PR under: its own tickets (or No ticket), and
// every ticket above them, so ticking a parent shows all of its children's PRs.
function ticketKeys(p, parents) {
  const tickets = ticketsOf(p, fmt)
  const keys = new Set([...(tickets.length ? tickets : [NO_TICKET]), ...ancestorsOf(p)])
  for (const start of tickets.length ? tickets : ancestorsOf(p).slice(0, 1)) {
    for (let t = parents.get(start); t && !keys.has(t); t = parents.get(t)) keys.add(t)
  }
  return [...keys]
}
const isHidden = (p) => listOf(cfg.hiddenPrs).includes(p.key)
// Opened from a session filed under Postponed or Old in the app's sidebar.
const isParked = (p) => listOf(family?.parked).includes(p.key)
// Out of the full list: hidden, or parked until Show hidden PRs is pressed.
const offList = (p, withParked = showParked) => isHidden(p) || (!withParked && isParked(p))
// Opened in this session (`me`, its `$.session.id()`) or a session started from it.
const fromHere = (p, me) => listOf(family?.sessions?.[p.key]).includes(me)

// The PRs the pane, band and report show: not hidden or parked, and on a
// ticked ticket when any are ticked. A ticked ticket no open PR has any more
// (its PRs merged) is left out, so it can't filter everything away.
function visible(prs, withParked = showParked) {
  const shown = prs.filter((p) => !offList(p, withParked))
  const parents = ticketParents(shown)
  const keys = new Map(shown.map((p) => [p.key, ticketKeys(p, parents)]))
  const present = new Set([...keys.values()].flat())
  const ticked = new Set(listOf(cfg.tickets).filter((t) => present.has(t)))
  return shown.filter((p) => !ticked.size || keys.get(p.key).some((t) => ticked.has(t)))
}

// What this session's pane and band show: the PRs opened in it or in a session
// started from it, not hidden. With none, or once Show all is pressed, every
// PR the ticket filter lets through.
function inView(prs, me) {
  const ours = prs.filter((p) => !isHidden(p) && fromHere(p, me))
  const scoped = !allSessions && ours.length > 0
  return { scoped, ours: ours.length, prs: scoped ? ours : visible(prs) }
}

function toggleScope($) {
  allSessions = !allSessions
  ticketMenuOpen = false
  redraw($)
}

// Ticks and hides patch what's stored now, not this session's copy, so a change
// made in another session since isn't written back over.
async function toggleTicket($, ticket) {
  await loadConfig($)
  const ticked = new Set(listOf(cfg.tickets))
  ticked.has(ticket) ? ticked.delete(ticket) : ticked.add(ticket)
  await saveConfig($, { tickets: [...ticked] })
}

async function setHidden($, key, hide) {
  await loadConfig($)
  const hidden = new Set(listOf(cfg.hiddenPrs))
  hide ? hidden.add(key) : hidden.delete(key)
  await saveConfig($, { hiddenPrs: [...hidden] })
}

// Recompiles the ticket format once it changed, here or in another session.
// Tickets found with the old one mean nothing now: redraw, and rebuild the
// sub-session tree, which is stored with the format it was built with.
function syncFormat($) {
  if (cfg.ticketFormat === fmtFor) return
  const first = fmtFor === null
  fmtFor = cfg.ticketFormat
  fmt = ticketFormat(fmtFor)
  if (first) return
  redraw($)
  if (data) $.clock.after(0, () => loadLineage($, data.prs))
}

async function loadConfig($) {
  const saved = await $.store.get('config')
  const link = cfg.ticketUrl
  cfg = { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) }
  syncFormat($)
  if (cfg.ticketUrl !== link) redraw($)
}

async function saveConfig($, patch) {
  cfg = { ...cfg, ...patch }
  syncFormat($)
  await $.store.set('config', cfg)
  redraw($)
}

// Use another session's fresh cache when there is one; otherwise take the
// lease, fetch, work out what changed, notify, and share the result.
// maxAgeMs: how old the shared cache may be before this poll fetches; the
// refresh interval when not given.
// One poll at a time per session: one asked for while another runs waits for it,
// then runs after it when it asked for more (forced, or newer data), since the
// running one may have read GitHub before the change being refreshed for.
function poll($, force, maxAgeMs) {
  if (polling) {
    if (force) again = { force: true }
    else if (maxAgeMs != null && !again?.force) again = { force: false, maxAgeMs: Math.min(again?.maxAgeMs ?? Infinity, maxAgeMs) }
    return polling
  }
  polling = (async () => {
    try {
      let ask = { force, maxAgeMs }
      while (ask) {
        again = null
        try {
          await pollOnce($, ask.force, ask.maxAgeMs)
        } catch (e) {
          // the store or session failed before the fetch: say so, and still run what's queued
          error = e?.message || String(e)
          redraw($)
        }
        ask = again
      }
    } finally {
      polling = null
      again = null
    }
  })()
  return polling
}

async function pollOnce($, force, maxAgeMs) {
  const now = await $.clock.now()
  await loadConfig($) // settings changed in another session apply here too
  // the tree before the cache: a session stores its cache first, so a tree read
  // here comes with a cache at least as new
  const fam = await $.store.get(LINEAGE)
  const stored = await $.store.get('cache')
  const cache = stored && (stored.scope || '') === scopeKey(cfg) ? stored : null
  const fresh = cache && now - cache.fetchedAtMs < (maxAgeMs ?? cfg.intervalMinutes * 60_000)
  // the lineage first, so parked PRs don't show for a drawing before it
  const famJson = JSON.stringify(fam ?? null)
  const famIsNew = famJson !== lineageSeen
  lineageSeen = famJson
  if (fam && typeof fam === 'object' && fam.format === (fmtFor || '')) {
    if (famJson !== JSON.stringify(family)) {
      family = fam
      redraw($)
    }
  } else if (fam && famIsNew && data && lineageTried) {
    // built with another ticket format, or by an older PR Radar in another
    // session: read the session records here rather than keep a stale tree
    $.clock.after(0, () => loadLineage($, data.prs))
  }
  if (cache && (!data || cache.fetchedAtMs > data.fetchedAtMs)) {
    data = cache
    redraw($)
  }
  // once per session whatever is stored: a resume or /clear may have changed its id
  if (data && !lineageTried) $.clock.after(0, () => loadLineage($, data.prs))
  $.clock.after(0, () => autofix($))
  if (fresh && !force) {
    $.clock.after(0, () => checkOwnPr($))
    return
  }

  const me = await $.session.id()
  const lease = await $.store.get('lease')
  if (!force && lease && lease.until > now && lease.session !== me) return
  await $.store.set('lease', { session: me, until: now + LEASE_MS })

  fetching = true
  animNow = now
  animate($)
  redraw($)
  try {
    const { login, prs } = await fetchPrs($)
    const at = await $.clock.now()
    markFresh(data, prs, login, at)
    const result = { login, prs, scope: scopeKey(cfg), fetchedAtMs: at, fetchedAt: new Date(at).toISOString() }
    const [events, seen] = diffEvents(await $.store.get('seen'), login, prs, cfg)
    await $.store.set('seen', seen)
    await $.store.set('cache', result)
    data = result
    error = null
    if (freshUntil.size) drawsOnDesktop ? $.clock.after(FRESH_MS, () => redraw($)) : animate($)
    await announce($, events.filter((ev) => !listOf(cfg.hiddenPrs).includes(ev.key)))
    $.clock.after(0, () => autofix($))
    $.clock.after(0, () => loadLineage($, prs))
  } catch (e) {
    error = e?.message || String(e)
  } finally {
    fetching = false
    await releaseLease($)
    redraw($)
  }
}

// Where this session can draw and what the app answered, for /prs debug.
async function recordDiag($, key, extra) {
  try {
    const at = new Date(await $.clock.now()).toISOString()
    const surfaces = await $.session.surfaces()
    const version = await $.session.version()
    await $.store.set(key, { at, surfaces, version, ...extra })
  } catch {
    // diagnostics must never break the mod
  }
}

async function releaseLease($) {
  const lease = await $.store.get('lease')
  if (lease && lease.session === (await $.session.id())) await $.store.delete('lease')
}

function animating() {
  if (fetching) return true
  for (const ui of mergeUi.values()) if (ui.stage === 'merging' || ui.stage === 'done') return true
  for (const until of freshUntil.values()) if (until > animNow) return true
  return false
}

function animate($) {
  if (animTimer || drawsOnDesktop) return
  animTimer = $.clock.every(FRAME_MS, () => tickAnimation($))
}

async function tickAnimation($) {
  animNow = await $.clock.now()
  frame += 1
  for (const [id, until] of freshUntil) if (until <= animNow) freshUntil.delete(id)
  if ((drawsOnDesktop || !animating()) && animTimer) {
    animTimer.cancel()
    animTimer = null
  }
  redraw($)
}

// Comments from others that weren't in the previous fetch get a NEW badge.
function markFresh(prev, next, login, now) {
  if (!prev) return
  const before = new Set(prev.prs.flatMap((p) => p.activity.map((a) => a.id)))
  const knownPrs = new Set(prev.prs.map((p) => p.key))
  for (const p of next) {
    if (!knownPrs.has(p.key)) continue
    for (const a of p.activity) if (!before.has(a.id) && a.author !== login) freshUntil.set(a.id, now + FRESH_MS)
  }
}

// ---------------------------------------------------------------- sub-sessions

// A PR opened in a sub-session belongs under the ticket of the session it was
// started from. The desktop app records, per session, the PRs it opened and the
// session that spawned it; each file is read again only once it changes, and
// what was read is shared through the store with every session.
async function loadLineage($, prs) {
  if (readingSessions) {
    lineagePending = prs // read again for these once this read ends
    return
  }
  readingSessions = true
  lineageTried = true
  try {
    const stored = await $.store.get(SESSION_INDEX)
    const old = stored && typeof stored === 'object' ? stored : {}
    const index = {}
    const dirs = await sessionDirs($)
    for (const dir of dirs) {
      for (const f of await sessionFiles($, dir)) {
        const prev = old[f.path]
        if (prev && prev.m === f.m) {
          index[f.path] = prev
          continue
        }
        if (f.size > MAX_READ) {
          index[f.path] = { m: f.m, r: null }
          continue
        }
        try {
          index[f.path] = { m: f.m, r: sessionRecord(JSON.parse(await $.fs.read(f.path))) }
        } catch {
          index[f.path] = { m: 0, r: null } // being written: read again next time
        }
      }
    }
    const records = Object.values(index).map((x) => x.r).filter(Boolean)
    family = { ...lineage(records, prs, await groupsIn($, dirs), fmt), format: fmtFor || '' }
    await $.store.set(SESSION_INDEX, index)
    await $.store.set(LINEAGE, family)
    const me = await $.session.id()
    const here = Object.values(family.sessions).filter((ids) => ids.includes(me)).length
    familyNote = `${records.length} sessions read, ${Object.keys(family.ancestors).length} PRs under a parent session, ${Object.keys(family.sessions).length} matched to a session, ${here} to this one (${me}), ${family.parked.length} parked`
    redraw($)
  } catch (e) {
    familyNote = e?.message || String(e)
    lineageSeen = null // a tree another session stored is rebuilt again at the next poll
  } finally {
    readingSessions = false
    if (lineagePending) {
      const next = lineagePending
      lineagePending = null
      $.clock.after(0, () => loadLineage($, next))
    }
  }
}

// Where the Claude desktop app keeps its session records: Linux, macOS, Windows.
async function sessionDirs($) {
  const [xdg, home, appData] = [await $.env.get('XDG_CONFIG_HOME'), await $.env.get('HOME'), await $.env.get('APPDATA')]
  const under = (base, sub) => (base ? `${base.replace(/[\\/]+$/, '')}/${sub}` : null)
  const dirs = []
  for (const dir of [
    under(xdg, 'Claude/claude-code-sessions'),
    under(home, '.config/Claude/claude-code-sessions'),
    under(home, 'Library/Application Support/Claude/claude-code-sessions'),
    under(appData, 'Claude/claude-code-sessions'),
  ]) {
    if (dir && !dirs.includes(dir) && (await $.fs.exists(dir))) dirs.push(dir)
  }
  return dirs
}

// The sessions filed in the app's sidebar groups (true for Postponed or Old),
// read from the app's settings beside each session folder. Unreadable settings
// file none.
async function groupsIn($, dirs) {
  const filed = {}
  for (const dir of dirs) {
    const path = dir.replace(/claude-code-sessions$/, 'claude_desktop_config.json')
    try {
      if (await $.fs.exists(path)) Object.assign(filed, sessionGroups(JSON.parse(await $.fs.read(path))))
    } catch {
      // being written or not JSON: read again on the next refresh
    }
  }
  return filed
}

// The session records under the app's folder: <dir>/<account>/<org>/local_<id>.json
async function sessionFiles($, dir, depth = 0) {
  const files = []
  let entries = []
  try {
    entries = await $.fs.list(dir)
  } catch {
    return files // unreadable folder: skip it, keep the rest
  }
  for (const e of entries) {
    const path = `${dir}/${e.name}`
    if (e.kind === 'dir' && depth < 2) files.push(...(await sessionFiles($, path, depth + 1)))
    else if (e.kind === 'file' && /^local_[\w-]+\.json$/.test(e.name)) files.push({ path, m: e.mtimeMs, size: e.size })
  }
  return files
}

// ---------------------------------------------------------------- autofix

// The PR this session works on: its branch checked out here, in a clone of
// the repository the branch lives in (a fork's, for a PR from one). Read on
// each check: the session may switch branches. Any host matches the remote
// (`git@github.com-work:Org/Repo.git`); only the user's own PRs are compared.
async function ownPr($, prs) {
  const remote = (await $.session.repo())?.remote || ''
  const m = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote)
  if (!m) return null
  const r = await $.process.run(['git', 'branch', '--show-current'], { cwd: await $.session.cwd(), timeoutMs: 5000 })
  const branch = r.exitCode === 0 ? r.stdout.trim() : ''
  const here = m[1].toLowerCase()
  return (branch && prs.find((p) => (p.headRepo || p.repo).toLowerCase() === here && p.head === branch)) || null
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/

// Between the 5-minute refreshes, a session on its own PR's branch asks GitHub
// each minute when that PR last changed: one small call. A change newer than
// the shared cache refreshes now, so new review comments start autofix within
// about a minute. Each change refreshes once, even if the cache still lags it.
let checkedChange = null // `<PR key> <updated_at>` that last forced a refresh
let checkingOwnPr = false
async function checkOwnPr($) {
  if (checkingOwnPr || !cfg.autofix || !data || fetching) return
  checkingOwnPr = true
  try {
    const p = await ownPr($, data.prs.filter((x) => !isHidden(x)))
    const m = p && PR_URL.exec(p.url)
    if (!m) return
    const at = (await gh($, ['api', `repos/${m[1]}/pulls/${m[2]}`, '--jq', '.updated_at'], 20_000)).trim()
    // a fetch may have started or ended while GitHub answered: leave it to that one,
    // and compare with the newest cache; the next minute checks again
    if (fetching) return
    const now = await $.clock.now()
    const lease = await $.store.get('lease')
    if (lease && lease.until > now && lease.session !== (await $.session.id())) return
    const cache = await $.store.get('cache')
    const latest = (cache && cache.fetchedAtMs > data.fetchedAtMs ? cache : data).prs?.find((x) => x.key === p.key) || p
    const change = `${p.key} ${at}`
    if (!(Date.parse(at) > Date.parse(latest.updatedAt)) || change === checkedChange) return
    checkedChange = change
    $.clock.after(0, () => poll($, true))
  } catch {
    // no git, gh or network: the 5-minute refresh still finds the comments
  } finally {
    checkingOwnPr = false
  }
}

// New review comments on this session's own PR run /AUTOFIX_COMMAND here, which
// applies simple fixes and asks the person's approval for the rest. When the newest comment
// handled arrived is kept per PR in the store (`autofix:<key>`), shared by every
// session: a batch runs once, in one session. Each session on the branch writes
// its claim, lets it settle, and only the one whose claim stands runs it.
// A PR seen for the first time is recorded without running: its comments were
// there before. With autofix off the record still moves on, so turning it back
// on doesn't run what arrived meanwhile.
async function autofix($) {
  if (autofixing || !data) return
  autofixing = true
  try {
    const p = await ownPr($, data.prs.filter((x) => !isHidden(x)))
    if (!p) return
    const at = fixableAt(p, data.login)
    const key = `autofix:${p.key}`
    const prev = await $.store.get(key)
    if (prev && typeof prev === 'object' && prev.at >= at) return
    const me = await $.session.id()
    await $.store.set(key, { at, session: me })
    if (!prev || !cfg.autofix || !PR_URL.test(p.url)) return
    await $.clock.sleep(CLAIM_SETTLE_MS)
    const claim = await $.store.get(key)
    if (claim?.session !== me || claim.at !== at) return
    const short = `${p.repo.split('/').pop()}#${p.number}`
    const command = autofixCommand()
    $.ui.toast(`New review comments on ${short}: running /${command} in this session`)
    // queued until the session is idle; a plugin can't send a slash command as a prompt
    $.command.run({ command, args: p.url })
      .catch((e) => $.ui.toast(`Couldn't run /${command} for ${short}: ${e?.message || e}`))
  } catch {
    // no git, no repo, or the store is busy: the next check tries again
  } finally {
    autofixing = false
  }
}

// ---------------------------------------------------------------- notifications

async function announce($, events) {
  if (!cfg.notifications || !events.length) return
  const shown = events.slice(0, MAX_TOASTS)
  if (events.length > MAX_TOASTS) {
    shown.push({ title: `${events.length - MAX_TOASTS} more updates on your PRs`, body: 'Run /prs to see them', url: 'https://github.com/pulls' })
  }
  for (const ev of shown) {
    $.ui.toast(`${ev.title} — ${ev.body}`, { timeoutMs: 8000 })
    if (cfg.osNotifications) await osNotify($, ev.title, ev.body)
  }
}

// ---------------------------------------------------------------- focus

// The session that opened the PR, unless it is this one: the card's Focus
// button opens it in the desktop app. Only in the app's own pane (`me` set),
// which hands the link to the running app at once; from a terminal, xdg-open
// may wait on the app it starts.
function openerOf(p, me) {
  const s = me ? family?.openers?.[p.key] : null
  return s && /^local_[A-Za-z0-9-]{1,64}$/.test(s.id) && !listOf(s.cli).includes(me) ? s : null
}

// Opens a session in the desktop app through its claude:// link, which the
// app answers by showing that session. The link goes through the OS, as a mod
// can only link to https pages.
async function focusSession($, id) {
  const url = `claude://code/continue?session=${id}`
  const os = await detectPlatform($)
  const argv = os === 'mac' ? ['open', url] : os === 'windows' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url]
  try {
    const r = await $.process.run(argv, { timeoutMs: 10_000 })
    if (r.exitCode !== 0) throw new Error(r.stderr?.trim() || `${argv[0]} exited with ${r.exitCode}`)
  } catch (e) {
    $.ui.toast(`Couldn't open the session that opened this PR: ${e?.message || e}`)
  }
}

async function detectPlatform($) {
  if (platform) return platform
  if ((await $.env.get('OS')) === 'Windows_NT') return (platform = 'windows')
  if (await $.fs.exists('/System/Library/CoreServices')) return (platform = 'mac')
  return (platform = 'linux')
}

function utf16Base64(text) {
  const bytes = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    bytes[i * 2] = code & 0xff
    bytes[i * 2 + 1] = code >> 8
  }
  return bytes.toBase64()
}

// A desktop notification through the OS's own tool. Failures are ignored: the
// in-app toast has already shown the update.
async function osNotify($, title, body) {
  const os = await detectPlatform($)
  try {
    if (os === 'linux') {
      await $.process.run(['notify-send', '-a', 'PR Radar', '-i', 'github', title, body], { timeoutMs: 5000 })
    } else if (os === 'mac') {
      const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv) subtitle "PR Radar"', 'end run']
      await $.process.run(['osascript', ...script.flatMap((l) => ['-e', l]), title, body], { timeoutMs: 5000 })
    } else {
      const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      const xml = `<toast><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text><text placement="attribution">PR Radar</text></binding></visual></toast>`
      const ps = [
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
        `$x.LoadXml('${xml.replace(/'/g, "''")}')`,
        "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
        '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
      ].join('\n')
      await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', utf16Base64(ps)], { timeoutMs: 10_000 })
    }
  } catch {
    // no notifier on this machine
  }
}

// ---------------------------------------------------------------- merge

async function runMerge($, key) {
  const p = data?.prs.find((x) => x.key === key)
  if (!p || !canMerge(p) || !/^[\w.-]+\/[\w.-]+$/.test(p.repo) || !MERGE_FLAGS[p.mergeMethod]) {
    mergeUi.set(key, { stage: 'error', msg: 'This PR is no longer mergeable from here. Refresh and check it on GitHub.' })
    redraw($)
    return
  }
  mergeUi.set(key, { stage: 'merging' })
  animate($)
  redraw($)
  try {
    await gh($, ['pr', 'merge', String(p.number), '--repo', p.repo, MERGE_FLAGS[p.mergeMethod], '--match-head-commit', p.headSha], 120_000)
    mergeUi.set(key, { stage: 'done' })
    $.ui.toast(`Merged ${p.repo.split('/').pop()}#${p.number}`)
    $.clock.after(3000, () => refreshAfterMerge($, key))
  } catch (e) {
    const msg = /head branch was modified|match-head-commit|head commit/i.test(e.message || '')
      ? 'New commits were pushed since this loaded. Refresh and review before merging.'
      : `GitHub refused the merge: ${e.message}`
    mergeUi.set(key, { stage: 'error', msg })
  }
  redraw($)
}

async function refreshAfterMerge($, key) {
  mergeUi.delete(key)
  await poll($, true)
}

// Takes a draft PR out of draft, then refreshes. The card drops its draft
// state at once (merge state unknown until GitHub answers), and shows the
// button's progress text until the refresh is done.
function outOfDraft(p) {
  const next = { ...p, draft: false, mergeState: 'UNKNOWN' }
  ;[next.severity, next.headline] = classify(next)
  return next
}

async function markReady($, key) {
  const p = data?.prs.find((x) => x.key === key)
  if (!p || !p.draft || readying.has(key) || !/^[\w.-]+\/[\w.-]+$/.test(p.repo)) return
  const short = `${p.repo.split('/').pop()}#${p.number}`
  readying.add(key)
  redraw($)
  try {
    await gh($, ['pr', 'ready', String(p.number), '--repo', p.repo])
    data = { ...data, prs: data.prs.map((x) => (x.key === key ? outOfDraft(x) : x)) }
    $.ui.toast(`${short} is ready for review`)
    await poll($, true)
  } catch (e) {
    $.ui.toast(`Couldn't mark ${short} ready for review: ${e.message}`)
  } finally {
    readying.delete(key)
    redraw($)
  }
}

// ---------------------------------------------------------------- teams message

// Copies the PR's Teams review request. A script set with `/prs teams-script`
// runs first, as `bash <script> Org/Repo#7 --copy`; it counts as copied when it
// exits 0 and says "copied" on stderr. Otherwise, or without one, the
// plain-text message, the URLs spelled out, goes through the app.
async function copyTeamsMessage($, p, surface) {
  if (copyingTeams.has(p.key)) return // a second press while the first still runs
  copyingTeams.add(p.key)
  try {
    await copyTeamsMessageOnce($, p, surface)
  } finally {
    copyingTeams.delete(p.key)
  }
}

async function copyTeamsMessageOnce($, p, surface) {
  const short = `${p.repo.split('/').pop()}#${p.number}`
  const script = await scriptPath($, cfg.teamsScript)
  if (script && (await $.fs.exists(script))) {
    $.ui.toast(`Preparing the Teams message for ${short}…`)
    try {
      const r = await $.process.run(['bash', script, p.key, '--copy'], { timeoutMs: 60_000, env: { GH_PROMPT_DISABLED: '1', ...(await accountEnv($)) } })
      if (r.exitCode === 0 && SCRIPT_COPIED.test(r.stderr || '')) {
        $.ui.toast(`Teams message for ${short} copied. Paste it in Teams.`)
        return
      }
      const said = String(r.stderr || '').trim().split('\n')[0]
      $.ui.toast(`The Teams script didn't copy (${said || `exit ${r.exitCode}`}). Copying the plain-text message instead.`)
    } catch (err) {
      $.ui.toast(`The Teams script didn't run (${err?.message || err}). Copying the plain-text message instead.`)
    }
  }
  const copied = await $.ui.copy({ text: teamsMessage(p, fmt, cfg.ticketUrl), surface })
  $.ui.toast(copied.isCopied
    ? `Teams message for ${short} copied. Paste it in Teams.`
    : `Couldn't copy the Teams message (${copied.reason}).`)
}

function autofixCommand() {
  return cfg.autofixCommand || AUTOFIX_COMMAND
}

// ---------------------------------------------------------------- command

async function runCommand($, args, presentation) {
  const [word = '', value = ''] = args.trim().split(/\s+/)
  const on = value === 'on'
  switch (word) {
    case '': {
      // A session with no drawing surface (the Linux desktop app today) never
      // answers a pane request, so check first and answer in the transcript.
      const surfaces = await $.session.surfaces()
      const placed = surfaces.length
        ? await Promise.race([
          $.ui.open({ id: PANE, title: 'PR Radar', focus: true, closeOnEscape: true }),
          $.clock.sleep(3000).then(() => ({ isPlaced: false, reason: 'the app did not answer the pane request' })),
        ])
        : { isPlaced: false, reason: 'this app has no surface that draws mod panes' }
      await recordDiag($, 'diag.open', { placed })
      if (placed?.isPlaced !== false) {
        await refreshOnOpen($)
        await suggestFullscreen($, presentation?.isFullscreen)
        return {}
      }
      await refreshForText($)
      return { text: (await prsReport($)) + `\n\n_The PR Radar pane isn't available here (${placed.reason || 'this app does not draw mod panes yet'}), so here it is as text._` }
    }
    case 'debug': {
      const [start, open] = [await $.store.get('diag.start'), await $.store.get('diag.open')]
      return { text: 'PR Radar diagnostics:\n```json\n' + JSON.stringify({ config: cfg, lastSessionStart: start, lastPaneOpen: open, error, accountToken, sessions: familyNote, fetchedAt: data?.fetchedAt || null }, null, 2) + '\n```' }
    }
    case 'refresh':
      $.clock.after(0, () => poll($, true))
      return { text: 'Refreshing your PRs…' }
    case 'band':
      if (value !== 'on' && value !== 'off') return { text: 'Usage: /prs band on|off' }
      await saveConfig($, { band: on })
      return { text: `PR summary above the prompt is ${value}.` }
    case 'notify':
      if (value !== 'on' && value !== 'off') return { text: 'Usage: /prs notify on|off' }
      await saveConfig($, { notifications: on })
      return { text: `PR notifications are ${value}.` }
    case 'autofix':
      if (value !== 'on' && value !== 'off') return { text: 'Usage: /prs autofix on|off' }
      await saveConfig($, { autofix: on })
      return { text: on
        ? `New review comments on a session's own PR now run /${autofixCommand()} in that session.`
        : `New review comments no longer start /${autofixCommand()}.` }
    case 'autofix-command': {
      const name = args.trim().slice(word.length).trim().replace(/^\//, '')
      if (!name) return { text: `Autofix runs /${autofixCommand()}. \`/prs autofix-command <command>\` changes it; \`/prs autofix-command default\` goes back to /${AUTOFIX_COMMAND}.` }
      const reset = name.toLowerCase() === 'default'
      if (!reset && !COMMAND_NAME.test(name)) return { text: 'Usage: /prs autofix-command <command>|default, a skill or command name such as `my-autofix` or `my-plugin:fix-comments`. It runs with the PR\'s link.' }
      await saveConfig($, { autofixCommand: reset ? '' : name })
      return { text: `Autofix now runs /${autofixCommand()} with the PR's link.${cfg.autofix ? '' : ' It\'s off: `/prs autofix on` turns it on.'}` }
    }
    case 'bots':
      if (value !== 'on' && value !== 'off') return { text: 'Usage: /prs bots on|off' }
      await saveConfig($, { includeBots: on })
      return { text: `Notifications for bot comments are ${value}.` }
    case 'hide':
    case 'unhide': {
      const login = normalizeLogin(value)
      if (!login) return { text: `Usage: /prs ${word} <github-login>` }
      const hidden = new Set((cfg.hiddenAuthors || []).map(normalizeLogin))
      word === 'hide' ? hidden.add(login) : hidden.delete(login)
      await saveConfig($, { hiddenAuthors: [...hidden] })
      $.clock.after(0, () => poll($, true))
      return { text: `Hidden comment authors: ${[...hidden].join(', ') || 'none'}.` }
    }
    case 'org':
    case 'orgs': {
      const names = args.trim().split(/[\s,]+/).slice(1).filter(Boolean)
      if (!names.length) {
        const now = scopeOf(cfg)
        return { text: now.length ? `PR Radar shows your PRs in ${now.join(', ')}. \`/prs org all\` shows every org.` : 'PR Radar shows your PRs in every org. `/prs org <org>` limits it to one.' }
      }
      const all = names.length === 1 && names[0].toLowerCase() === 'all'
      if (!all && !names.every((n) => ORG_NAME.test(n))) return { text: 'Usage: /prs org <org> [<org>…] | all' }
      await saveConfig($, { orgs: all ? [] : [...new Set(names)] })
      $.clock.after(0, () => poll($, true))
      return { text: all ? 'PR Radar now shows your PRs in every org. Refreshing…' : `PR Radar now shows only your PRs in ${names.join(', ')}. Refreshing…` }
    }
    case 'tickets': {
      const setting = args.trim().slice(word.length).trim() // a regex may hold spaces
      const names = Object.entries(TICKET_PRESETS).map(([k, v]) => `\`${k}\` (${v.example})`).join(', ')
      if (!setting) {
        return { text: cfg.ticketFormat
          ? `Tickets are found with \`${cfg.ticketFormat}\`. \`/prs tickets off\` stops that.`
          : `No ticket format is set, so PRs aren't grouped by ticket. Set one with \`/prs tickets <format>\`: ${names}, or a regex whose match is the ticket.` }
      }
      const off = setting.toLowerCase() === 'off'
      const chosen = off ? '' : Object.hasOwn(TICKET_PRESETS, setting.toLowerCase()) ? setting.toLowerCase() : setting
      if (chosen && !ticketFormat(chosen)) return { text: `\`${setting}\` isn't a format PR Radar can use: give ${names}, or a regex that compiles and can't match an empty string.` }
      await saveConfig($, { ticketFormat: chosen, tickets: [] }) // ticks from the old format would match nothing
      return { text: off ? 'PR Radar no longer looks for tickets.' : `PR Radar now finds tickets with \`${chosen}\`.${cfg.ticketUrl ? '' : ' `/prs ticket-url <link>` makes them links.'}` }
    }
    case 'ticket-url': {
      const usage = 'Usage: /prs ticket-url <link>|off, an https link with {ticket} (the ticket as written) or {number} (its digits) in it, such as https://example.atlassian.net/browse/{ticket} or https://dev.azure.com/<organization>/_workitems/edit/{number}'
      if (!value) return { text: cfg.ticketUrl ? `Tickets link to ${cfg.ticketUrl}. \`/prs ticket-url off\` stops that.` : `Tickets show as text. ${usage}` }
      if (value.toLowerCase() === 'off') {
        await saveConfig($, { ticketUrl: '' })
        return { text: 'Tickets show as text, without links.' }
      }
      if (!isTicketLink(value)) return { text: usage }
      await saveConfig($, { ticketUrl: value })
      return { text: `Tickets now link to ${value}.` }
    }
    case 'teams-script': {
      const setting = args.trim().slice(word.length).trim() // a path may hold spaces
      const usage = 'Usage: /prs teams-script <path>|off, an absolute or `~/` path to a script PR Radar runs as `bash <script> Org/Repo#7 --copy` for Copy for Teams, with the GitHub token of the account PR Radar shows in GH_TOKEN. It counts as copied when it exits 0 and says "copied" on stderr; otherwise PR Radar copies its plain-text message.'
      if (!setting) return { text: cfg.teamsScript ? `Copy for Teams runs ${cfg.teamsScript}. \`/prs teams-script off\` goes back to plain text.` : `Copy for Teams copies plain text. ${usage}` }
      if (setting.toLowerCase() === 'off') {
        await saveConfig($, { teamsScript: '' })
        return { text: 'Copy for Teams copies plain text again.' }
      }
      if (setting.startsWith('~/') && !(await $.env.get('HOME'))) return { text: "HOME isn't set here, so `~/` can't be read. Give the script's absolute path." }
      const path = await scriptPath($, setting)
      if (!path) return { text: usage }
      if (!(await $.fs.exists(path))) return { text: `There's no file at ${path}.` }
      await saveConfig($, { teamsScript: setting })
      return { text: `Copy for Teams now runs ${setting}, and copies plain text if it doesn't copy.` }
    }
    default:
      return { text: 'Usage: /prs [refresh | org <org>|all | tickets <format>|off | ticket-url <link>|off | band on|off | notify on|off | autofix on|off | autofix-command <command>|default | teams-script <path>|off | bots on|off | hide <login> | unhide <login> | debug]' }
  }
}

async function openPane($) {
  await $.ui.open({ id: PANE, title: 'PR Radar', focus: true, closeOnEscape: true })
  await refreshOnOpen($)
  await suggestFullscreen($, bandFullscreen)
}

// Opening the pane fetches when the shared data is older than a minute and no
// other session is fetching: a PR may have changed elsewhere since (out of
// draft, say), so the pane shows it as it is now.
async function refreshOnOpen($) {
  $.clock.after(0, () => poll($, false, STALE_ON_OPEN_MS))
}

// /prs as text can't update later as the pane does, so it waits for fresh data
// first, TEXT_WAIT_MS at most: it fetches when the data is over a minute old, or
// waits for the session that's fetching and shows what that one finds.
async function refreshForText($) {
  const until = (await $.clock.now()) + TEXT_WAIT_MS
  await Promise.race([waitForFresh($, until), $.clock.sleep(TEXT_WAIT_MS)])
}

async function waitForFresh($, until) {
  await poll($, false, STALE_ON_OPEN_MS)
  let waited = false
  for (;;) {
    const now = await $.clock.now()
    if (data && now - data.fetchedAtMs < STALE_ON_OPEN_MS) return
    if (polling) {
      await polling // a fetch of this session's started meanwhile
      continue
    }
    const lease = await $.store.get('lease')
    if (!lease || lease.until <= now || lease.session === (await $.session.id())) {
      // nobody else is fetching: take what another session stored, or fetch here
      // when that one's fetch failed; after a fetch of our own, show what it found
      const stored = await $.store.get('cache')
      if (waited || (stored && stored.fetchedAtMs > (data?.fetchedAtMs ?? 0))) await poll($, false, STALE_ON_OPEN_MS)
      return
    }
    if (now >= until) return
    waited = true
    await $.clock.sleep(1000)
  }
}

async function suggestFullscreen($, isFullscreen) {
  if (fullscreenTipShown || isFullscreen !== false) return
  const surfaces = await $.session.surfaces()
  if (!surfaces.includes('terminal') || surfaces.includes('desktop')) return
  fullscreenTipShown = true
  $.ui.toast(FULLSCREEN_TIP, { timeoutMs: 10_000 })
}

// A `/prs teams-script` path, `~/` read from HOME; null when it can't be resolved.
async function scriptPath($, setting) {
  if (!setting) return null
  if (!setting.startsWith('~/')) return isAbsolute(setting) ? setting : null
  const home = await $.env.get('HOME')
  return home ? `${home}${setting.slice(1)}` : null
}

function isAbsolute(path) {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

// A `/prs ticket-url` template: an https address with a host of its own and
// {ticket} or {number} after it, so a ticket can only fill in the path or query.
function isTicketLink(value) {
  try {
    const url = new URL(value) // a placeholder in the host doesn't parse
    return url.protocol === 'https:' && !!url.hostname && !/[{}]/.test(url.hostname) && !/\s/.test(value) && /\{(ticket|number)\}/.test(value)
  } catch {
    return false
  }
}

// The first time PR Radar runs anywhere, ask how the person's tickets look:
// until a format is set, PRs aren't grouped or linked by ticket.
async function askTicketFormat($) {
  if (cfg.ticketFormat || (await $.store.get('ticketsAsked'))) return
  await $.store.set('ticketsAsked', true)
  const names = Object.entries(TICKET_PRESETS).map(([k, v]) => `${k} (${v.example})`).join(', ')
  $.ui.toast(`PR Radar can group your PRs by ticket. Tell it how yours look with /prs tickets <format>: ${names}, or a regex. Then /prs ticket-url <link> makes them links.`, { timeoutMs: 20_000 })
}

// ---------------------------------------------------------------- hooks

/** @param {import('claude-code').On} on */
export function register(on) {
  on('session.start', async ($, e, next) => {
    await loadConfig($)
    if (e.isInteractive !== false) $.clock.after(0, () => askTicketFormat($)) // not spent where nobody sees it
    $.clock.after(0, () => recordDiag($, 'diag.start', {}))
    const cache = await $.store.get('cache')
    if (cache) data = cache
    $.clock.every(TICK_MS, () => poll($, false))
    $.clock.after(0, () => poll($, false))
    try {
      await $.tool.register({
        name: 'prs',
        description: "The user's open GitHub pull requests from PR Radar: status, checks, reviews, merge state, failing checks and the latest comments, as markdown with links. Use it when the user asks about their PRs.",
        inputSchema: { type: 'object', properties: {} },
      })
    } catch (err) {
      // tool name taken (e.g. by the 1.x pr-radar MCP server); /prs still works
      await $.store.set('diag.tool', { error: err?.message || String(err) })
    }
    try {
      await $.command.register({
        name: 'prs',
        description: 'Open PR Radar: your open GitHub PRs, checks, reviews and comments',
        argumentHint: '[refresh | tickets <format> | ticket-url <link> | band on|off | notify on|off | hide <login>]',
        immediate: true,
      })
    } catch {
      // name taken by another plugin; the band's Open button still works
    }
    return next(e)
  })

  // A session that closes mid-fetch hands the lease back, so others don't wait it out.
  on('session.end', async ($, e, next) => {
    await releaseLease($)
    return next(e)
  })

  on('command.run', { command: 'prs' }, async ($, e) => runCommand($, e.args || '', e.presentation))

  on('tool.call', { tool: 'mcp__pr-radar__prs' }, async ($) => ({ result: await prsReport($) }))

  // The one-line summary above the prompt
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface === 'terminal' && typeof e.viewport?.isFullscreen === 'boolean') bandFullscreen = e.viewport.isFullscreen
    if (e.surface === 'desktop') drawsOnDesktop = true
    const theirs = await next(e)
    if (!cfg.band || (!data && !error)) return theirs
    const { Box, Text, Button } = $.ui.resolve(e)
    const parts = [Text({ bold: true, children: ['PR Radar'] })]
    const view = data ? inView(data.prs, await $.session.id()) : null
    const shown = view ? view.prs : []
    if (view?.scoped) parts.push(Text({ dimColor: true, children: ['this session'] }))
    if (!data) {
      parts.push(Text({ color: 'red', wrap: 'truncate', children: [error] }))
    } else if (!shown.length) {
      parts.push(Text({ dimColor: true, children: [data.prs.length ? 'no PRs match your filters' : 'no open PRs'] }))
    } else {
      for (const p of sorted(shown).slice(0, 4)) {
        parts.push(Text({ wrap: 'truncate', children: [
          Text({ color: DOT_COLOR[p.severity], children: ['● '] }),
          `${p.repo.split('/').pop()}#${p.number} ${p.headline}`,
        ] }))
      }
      if (shown.length > 4) parts.push(Text({ dimColor: true, children: [`+${shown.length - 4} more`] }))
    }
    parts.push(Button({ key: 'pr-radar-open', label: 'Open', plain: true, onPress: () => openPane($) }))
    const mine = Box({ flexDirection: 'row', columnGap: 2, children: parts })
    return theirs ? Box({ flexDirection: 'column', children: [mine, theirs] }) : mine
  })

  // The /prs pane: a header, a count, then the PRs' cards under a heading per status.
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    if (e.surface === 'desktop') drawsOnDesktop = true
    const el = $.ui.resolve(e)
    const { Box, Text, Button } = el
    const now = await $.clock.now()
    const me = await $.session.id()
    const view = inView(data?.prs || [], me)
    const prs = sorted(view.prs)
    if (view.scoped) ticketMenuOpen = false // the menu filters the full list only

    // Title and Refresh; who and when; then the count beside the ticket filter.
    const header = Box({ flexDirection: 'column', children: [
      Box({ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', columnGap: 2, children: [
        Text({ bold: true, children: ['PR Radar'] }),
        Button({ key: 'refresh', label: 'Refresh', hotkey: 'r', plain: true, onPress: () => poll($, true) }),
      ] }),
      Text({ dimColor: true, wrap: 'truncate-end', children: [
        (data ? `@${data.login} · ` : '') + (scopeOf(cfg).length ? `${scopeOf(cfg).join(', ')} · ` : '') + (fetching ? `${SPINNER[frame % SPINNER.length]} refreshing` : data ? `updated ${ago(data.fetchedAt, now)}` : 'loading…'),
      ] }),
    ] })
    // Scoped to this session, Show all; showing all, This session (when it has
    // PRs) and the ticket filter, which applies only to the full list.
    const filters = []
    if (view.ours) filters.push(hoverButton(Box, Button, 'scope', view.scoped ? 'Show all' : 'This session', () => toggleScope($)))
    if (!view.scoped) filters.push(hoverButton(Box, Button, 'tickets', `${ticketsLabel()} ${ticketMenuOpen ? '▴' : '▾'}`, () => toggleTicketMenu($)))

    const rows = [header]
    rows.push(Box({ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', columnGap: 2, children: [
      Text({ children: [data ? `${prs.length} open${view.scoped ? ' in this session' : ''}` : ''] }),
      Box({ flexDirection: 'row', columnGap: 2, flexShrink: 0, children: filters }),
    ] }))
    if (ticketMenuOpen && data && !view.scoped) rows.push(ticketMenu($, data.prs, Box, Button))
    if (error) rows.push(Text({ color: 'red', wrap: 'wrap', children: [`Last refresh failed: ${error}`] }))
    // The PRs Show hidden PRs would add, under the ticket filter; none while scoped.
    const parked = view.scoped || !data ? 0 : visible(data.prs, true).length - visible(data.prs, false).length
    if (data && !prs.length) {
      const why = !data.prs.length ? 'No open pull requests. Nothing waiting on you.'
        : parked && !showParked ? 'Your PRs here are all from Postponed or Old sessions.' : 'No PRs match your filters.'
      rows.push(Text({ dimColor: true, children: [why] }))
    }
    for (const [severity, name] of SECTIONS) {
      const group = prs.filter((p) => p.severity === severity)
      if (!group.length) continue
      const heading = Box({ flexDirection: 'row', columnGap: 1, paddingLeft: 1, children: [
        Text({ color: SEV_COLOR[severity], bold: true, children: [name] }),
        Text({ dimColor: true, children: [`· ${group.length}`] }),
      ] })
      const cards = group.map((p) => prCard($, p, el, now, isOpen(p, prs.length), e.surface === 'desktop' ? me : null))
      // The heading sits on its first card; a blank row parts the cards.
      rows.push(Box({ flexDirection: 'column', rowGap: 1, children: [
        Box({ flexDirection: 'column', children: [heading, cards[0]] }),
        ...cards.slice(1),
      ] }))
    }
    const hidden = sorted((data?.prs || []).filter((p) => isHidden(p) && (!view.scoped || fromHere(p, me))))
    if (hidden.length) rows.push(hiddenSection($, hidden, el))
    // Last, the switch for the PRs of sessions parked in Postponed or Old.
    if (parked) {
      rows.push(hoverButton(Box, Button, 'show-parked', showParked ? `Hide PRs from Postponed and Old (${parked})` : `Show hidden PRs from Postponed and Old (${parked})`, () => {
        showParked = !showParked
        redraw($)
      }, { dimColor: true }))
    }
    return Box({ flexDirection: 'column', paddingX: 1, rowGap: 1, children: rows })
  })
}

// ---------------------------------------------------------------- text fallback

// The PR list as markdown, fetching first when nothing is cached yet.
async function prsReport($) {
  if (!data) await (polling ?? poll($, true)) // the fetch already running is enough
  return prsAsMarkdown(data, error, await $.clock.now())
}

// /prs as a transcript message, for apps that don't draw mod panes.
function prsAsMarkdown(d, err, now) {
  if (!d) return `**PR Radar** couldn't load your PRs${err ? `: ${err}` : '.'}`
  const icon = { [OK]: '🟢', [WAITING]: '🟡', [BAD]: '🔴' }
  const scope = scopeOf(cfg).length ? ` · ${scopeOf(cfg).join(', ')}` : ''
  const lines = [`**PR Radar** · @${d.login}${scope} · updated ${ago(d.fetchedAt, now)}`]
  const shown = visible(d.prs)
  if (!d.prs.length) lines.push('', 'No open pull requests.')
  for (const p of sorted(shown)) {
    lines.push('', `${icon[p.severity]} **[${p.repo.split('/').pop()}#${p.number}](${p.url})** ` +
      ticketsOf(p, fmt).map((t) => (ticketUrl(t, cfg.ticketUrl) ? `[${t}](${ticketUrl(t, cfg.ticketUrl)}) ` : `${t} `)).join('') + `${titleWithoutTicket(p.title, fmt)} · _${p.headline}_`)
    lines.push(`${checksText(p)} · ${reviewText(p)} · ${mergeText(p)}` +
      (p.threadsTotal ? ` · ${p.threadsUnresolved}/${p.threadsTotal} threads unresolved` : ''))
    for (const c of p.checks.filter((x) => x.state === 'failed' && x.url).slice(0, 4)) lines.push(`- ❌ [${c.name}](${c.url})`)
    for (const a of p.activity.slice(0, 2)) {
      const preview = a.body.split('\n').map((l) => l.trim()).find((l) => l && !/^#+\s*$/.test(l)) || ''
      lines.push(`- [${displayName(a.author)} ${verb(a)}${a.path ? ' ' + a.path.split('/').pop() : ''} · ${ago(a.at, now)}](${a.url || p.url})${preview ? ': ' + preview.replace(/^#+\s*/, '').slice(0, 140) : ''}`)
    }
  }
  const left = d.prs.length - shown.length
  if (left) lines.push('', `_${left} more PR${left === 1 ? '' : 's'} left out by the ticket filter, Hide in the /prs pane, or a session in Postponed or Old._`)
  return lines.join('\n')
}

// ---------------------------------------------------------------- drawing helpers

const SEV_COLOR = DOT_COLOR
const C = {
  ok: '#3fb950', bad: '#f85149', wait: '#d29922', muted: 'gray',
  border: '#3d444d', accent: '#58a6ff', accentSoft: '#79c0ff',
}

function link(Link, Text, href, label) {
  const ok = safeHref(href)
  return ok ? Link({ href: ok, label }) : Text({ children: [label] })
}

// A plain button that lights up under the pointer. Hover styles apply only
// inside a keyed Box, so each one gets its own.
function hoverButton(Box, Button, key, label, onPress, extra = {}) {
  return Box({ key: `hb-${key}`, children: [
    Button({ key, label, plain: true, hover: { color: C.accent }, onPress, ...extra }),
  ] })
}

// The merge/confirm button: Claude Code's own default button, which each app
// draws in its native style (rounded on the desktop).
function actionButton(Button, key, label, onPress, primary = false) {
  return primary ? Button({ key, label, variant: 'primary', onPress }) : Button({ key, label, onPress })
}

// A Link only takes an https URL spelled the way URL() spells it; anything
// else would make the engine refuse the whole pane, so draw it as text.
function safeHref(href) {
  try {
    const url = new URL(href)
    return url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

// The header's filter button: which tickets are ticked.
function ticketsLabel() {
  const ticked = listOf(cfg.tickets).map((t) => (t === NO_TICKET ? 'no ticket' : t))
  if (!ticked.length) return 'Tickets: all'
  return ticked.length > 2 ? `Tickets: ${ticked.length} ticked` : `Tickets: ${ticked.join(', ')}`
}

function toggleTicketMenu($) {
  ticketMenuOpen = !ticketMenuOpen
  redraw($)
}

// The ticket filter's list: one tick row per ticket on a shown PR (and any
// still ticked after its PRs closed, so it can be unticked), then a reset. A
// ticket whose PRs were opened from another ticket's session sits under it,
// and ticking the parent shows its own PRs and all of its children's.
function ticketMenu($, allPrs, Box, Button) {
  const ticked = new Set(listOf(cfg.tickets))
  const shown = allPrs.filter((p) => !offList(p))
  const parentOf = ticketParents(shown)
  const byTicket = new Map()
  for (const p of shown) for (const t of ticketKeys(p, parentOf)) byTicket.set(t, [...(byTicket.get(t) || []), p])
  for (const t of ticked) if (!byTicket.has(t)) byTicket.set(t, [])
  const order = (a, b) => (a === NO_TICKET) - (b === NO_TICKET) || a.localeCompare(b, undefined, { numeric: true })
  const children = new Map()
  for (const t of byTicket.keys()) {
    const up = byTicket.has(parentOf.get(t)) ? parentOf.get(t) : null
    children.set(up, [...(children.get(up) || []), t])
  }
  const rows = []
  const add = (up, depth) => {
    for (const t of (children.get(up) || []).sort(order)) {
      const prs = byTicket.get(t)
      const name = t === NO_TICKET ? 'No ticket' : t
      const own = prs.find((p) => ticketsOf(p, fmt).includes(t))
      const title = own ? titleWithoutTicket(own.title, fmt) : typeof family?.titles?.[t] === 'string' ? family.titles[t] : ''
      const about = t !== NO_TICKET && title ? ` · ${title.slice(0, 60)}` : ''
      const label = `${ticked.has(t) ? '☑' : '☐'} ${name}${about} (${prs.length})`
      const button = hoverButton(Box, Button, `ticket-${t}`, label, () => toggleTicket($, t))
      rows.push(depth ? Box({ key: `indent-${t}`, paddingLeft: 2 * depth, children: [button] }) : button)
      add(t, depth + 1) // parentOf has no cycles, so this ends
    }
  }
  add(null, 0)
  rows.push(hoverButton(Box, Button, 'ticket-all', 'Show all tickets', () => saveConfig($, { tickets: [] }), { dimColor: true }))
  return Box({ key: 'ticket-menu', flexDirection: 'column', borderStyle: 'round', borderColor: C.border, paddingX: 1, children: rows })
}

// Hidden PRs, folded into one line that lists them with an Unhide button each.
function hiddenSection($, hidden, { Box, Text, Button, Link }) {
  const count = `${hidden.length} hidden PR${hidden.length === 1 ? '' : 's'}`
  const toggleRow = hoverButton(Box, Button, 'show-hidden', `${showHidden ? '▾' : '▸'} ${count}`, () => {
    showHidden = !showHidden
    redraw($)
  }, { dimColor: true })
  if (!showHidden) return toggleRow
  return Box({ flexDirection: 'column', children: [toggleRow, ...hidden.map((p) => Box({ flexDirection: 'row', columnGap: 2, paddingLeft: 2, children: [
    link(Link, Text, p.url, `${p.repo.split('/').pop()}#${p.number}`),
    Box({ flexShrink: 1, children: [Text({ dimColor: true, wrap: 'truncate-end', children: [p.title] })] }),
    hoverButton(Box, Button, `unhide-${p.key}`, 'Unhide', () => setHidden($, p.key, false)),
  ] }))] })
}

// The pane's headings, worst first, as `sorted` orders the PRs.
const SECTIONS = [[BAD, 'NEEDS ACTION'], [WAITING, 'WAITING'], [OK, 'READY TO MERGE']]

// Whether a card shows all it has, or its three lines. It starts open when it
// needs action or the list is short, then stays as it is or as the person set
// it, so a refresh doesn't fold what they are reading; and it opens again when
// the PR comes to need action.
function isOpen(p, listed) {
  const was = cardOpen.get(p.key)
  const turnedBad = p.severity === BAD && was?.severity !== BAD
  const open = was && !turnedBad ? was.open : p.severity === BAD || listed <= OPEN_ALL_UP_TO
  cardOpen.set(p.key, { open, severity: p.severity })
  return open
}

function setOpen($, p, open) {
  cardOpen.set(p.key, { open, severity: p.severity })
  redraw($)
}

// The status chips under a PR's title, each colored by what it means.
function statusChips(p) {
  const chips = []
  const total = p.checks.length
  const failed = p.checks.filter((c) => c.state === 'failed').length
  const pending = p.checks.filter((c) => c.state === 'pending').length
  if (!total) chips.push([C.muted, 'no checks'])
  else if (failed) chips.push([C.bad, `✗ ${failed}/${total} checks failing`])
  else if (pending) chips.push([C.muted, `◐ ${pending}/${total} checks running`])
  else chips.push([C.ok, `✓ ${total === 1 ? '1 check' : `${total} checks`} passed`])

  const people = (list) => (list.length > 2 ? `${list.slice(0, 2).join(', ')} +${list.length - 2}` : list.join(', '))
  if (p.changesRequestedBy.length) chips.push([C.bad, `↻ changes requested by ${people(p.changesRequestedBy)}`])
  else if (p.reviewDecision === 'APPROVED') chips.push([C.ok, `✓ approved by ${people(p.approvedBy) || 'reviewers'}`])
  else if (p.reviewRequested.length) chips.push([C.muted, `👀 waiting on ${people(p.reviewRequested)}`])
  else if (p.approvedBy.length) chips.push([C.ok, `✓ approved by ${people(p.approvedBy)}`])
  else if (p.reviewDecision === 'REVIEW_REQUIRED') chips.push([C.muted, '👀 review required'])

  const merge = {
    CLEAN: [C.ok, '⬆ mergeable'], HAS_HOOKS: [C.ok, '⬆ mergeable'], UNSTABLE: [C.muted, '⬆ mergeable, optional checks failing'],
    BLOCKED: [C.muted, '⛔ merge blocked'], BEHIND: [C.muted, '⬇ behind base'], DIRTY: [C.bad, '⚠ conflicts'], DRAFT: [C.muted, '✎ draft'],
  }[p.mergeState]
  if (merge) chips.push(merge)
  if (p.threadsUnresolved) chips.push([C.muted, `💬 ${p.threadsUnresolved} unresolved`])
  return chips
}

// A PR's card. Folded, it is three lines (name and headline, title, caption)
// and its merge or mark-ready button; open, it adds the chips, the failing
// checks, the quiet actions and the comments.
function prCard($, p, el, now, open, me) {
  const { Box, Text, Button, Link } = el
  const short = `${p.repo.split('/').pop()}#${p.number}`
  const color = SEV_COLOR[p.severity]
  const hasFresh = p.activity.some((a) => (freshUntil.get(a.id) || 0) > now)
  const blink = Math.floor(frame / 4) % 2 === 0

  // Tickets (each a link once `/prs ticket-url` is set), then size,
  // comments (`10+` when the list is full), last update. The size is colored
  // as GitHub colors it.
  const tickets = ticketsOf(p, fmt)
  const caption = tickets.length ? ['· '] : []
  let pieces = 0
  const piece = (...items) => caption.push(...(pieces++ ? [' · '] : []), ...items)
  piece(Text({ color: C.ok, children: [`+${p.additions}`] }), ' ', Text({ color: C.bad, children: [`−${p.deletions}`] }))
  if (p.activity.length) piece(`💬 ${p.activity.length}${p.activity.length >= MAX_ACTIVITY ? '+' : ''}`)
  if (p.updatedAt) piece(`updated ${ago(p.updatedAt, now)}`)

  const parts = [
    // The repo and number never wrap; the headline gives way first. The fold
    // arrow sits in no keyed Box of its own, so it lights with the card.
    Box({ flexDirection: 'row', justifyContent: 'space-between', columnGap: 2, children: [
      Box({ flexDirection: 'row', columnGap: 1, flexShrink: 0, children: [
        Text({ color, children: ['●'] }),
        link(Link, Text, p.url, short),
      ] }),
      Box({ flexDirection: 'row', columnGap: 2, flexShrink: 1, children: [
        Box({ flexShrink: 1, children: [
          Text({ color: p.severity === WAITING ? C.muted : color, bold: true, wrap: 'truncate-end', children: [p.headline + (p.draft ? ' · draft' : '')] }),
        ] }),
        Box({ flexShrink: 0, children: [
          Button({ key: `fold-${p.key}`, label: open ? '▾' : '▸', plain: true, dimColor: true, hover: { color, dimColor: false }, onPress: () => setOpen($, p, !open) }),
        ] }),
      ] }),
    ] }),
    Text({ bold: true, wrap: open ? 'wrap' : 'truncate-end', children: [titleWithoutTicket(p.title, fmt)] }),
    // A folded card hides its comments, so a new one is flagged here.
    Box({ flexDirection: 'row', columnGap: 1, children: [
      ...(hasFresh && !open ? [Text({ color: blink ? C.accentSoft : C.accent, bold: true, children: ['NEW'] })] : []),
      ...tickets.map((t) => Box({ flexShrink: 0, children: [link(Link, Text, ticketUrl(t, cfg.ticketUrl), t)] })),
      Box({ flexShrink: 1, children: [Text({ dimColor: true, wrap: 'truncate-end', children: caption })] }),
    ] }),
  ]

  const merge = mergeControls($, p, Box, Text, Button)
  if (!open) {
    if (merge) parts.push(merge)
  } else {
    parts.push(Box({ flexDirection: 'row', columnGap: 2, flexWrap: 'wrap', children:
      statusChips(p).map(([c, label]) => Text({ color: c, children: [label] })) }))

    const failed = p.checks.filter((c) => c.state === 'failed' && c.url)
    if (failed.length) {
      parts.push(Box({ flexDirection: 'row', columnGap: 2, flexWrap: 'wrap', children: [
        Text({ color: C.bad, children: ['✗'] }),
        ...failed.slice(0, 6).map((c) => link(Link, Text, c.url, c.name)),
      ] }))
    }

    // The PR's actions: merge or mark ready on the left, the quiet ones on the
    // right (Focus, when another session opened the PR); they move to their own
    // line when a confirm or an error needs the width.
    const opener = openerOf(p, me)
    parts.push(Box({ key: `actions-${p.key}`, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', columnGap: 2, children: [
      Box({ flexShrink: 1, children: [merge || Text({ children: [''] })] }),
      Box({ flexDirection: 'row', columnGap: 2, flexShrink: 0, children: [
        ...(opener ? [hoverButton(Box, Button, `focus-${p.key}`, 'Focus', () => focusSession($, opener.id), { dimColor: true })] : []),
        hoverButton(Box, Button, `teams-${p.key}`, 'Copy for Teams', (press) => copyTeamsMessage($, p, press.surface), { dimColor: true }),
        hoverButton(Box, Button, `hide-${p.key}`, 'Hide', () => setHidden($, p.key, true), { dimColor: true }),
      ] }),
    ] }))

    if (p.activity.length) {
      const showAll = expandedPrs.has(p.key)
      const shown = showAll ? p.activity : p.activity.slice(0, COMMENTS_SHOWN)
      const items = shown.map((a) => commentRow($, p, a, el, now))
      if (p.activity.length > COMMENTS_SHOWN) {
        items.push(Button({
          key: `all-${p.key}`,
          label: showAll ? 'Show fewer' : `Show all ${p.activity.length} comments`,
          plain: true,
          onPress: () => toggle($, expandedPrs, p.key),
        }))
      }
      parts.push(Box({ flexDirection: 'column', rowGap: 1, marginTop: 1, children: [
        Text({ dimColor: true, bold: true, children: ['COMMENTS'] }),
        ...items,
      ] }))
    }
  }

  // Under the pointer the border takes the PR's status color, and the fold arrow with it.
  return Box({
    key: `card-${p.key}`,
    flexDirection: 'column',
    borderStyle: 'round',
    borderColor: hasFresh && blink ? C.accent : C.border,
    hover: { borderColor: color },
    paddingX: 1,
    children: parts,
  })
}

// One comment: a linked header that opens it on GitHub, a one-line preview,
// and the full markdown when expanded.
function commentRow($, p, a, el, now) {
  const { Box, Text, Button, Link, Markdown } = el
  const open = expandedComments.has(a.id)
  const where = a.path ? ` on ${a.path.split('/').pop()}` : ''
  const label = `${displayName(a.author)}${a.bot ? ' (bot)' : ''} ${verb(a).replace(/ on$/, '')}${where} · ${ago(a.at, now)}`
  const fresh = (freshUntil.get(a.id) || 0) > now
  const who = Box({ flexDirection: 'row', columnGap: 1, flexShrink: 1, children: [
    ...(fresh ? [Text({ color: Math.floor(frame / 4) % 2 ? C.accent : C.accentSoft, bold: true, children: ['NEW'] })] : []),
    link(Link, Text, a.url || p.url, label),
  ] })
  const actions = a.body
    ? hoverButton(Box, Button, `more-${a.id}`, open ? 'Collapse' : 'Expand', () => toggle($, expandedComments, a.id), { dimColor: true })
    : Text({ children: [''] })
  const head = Box({ flexDirection: 'row', justifyContent: 'space-between', columnGap: 1, children: [who, actions] })
  const preview = previewOf(a.body)
  const body = open
    ? Markdown({ key: `md-${a.id}`, text: [...a.body].length > COMMENT_FULL ? [...a.body].slice(0, COMMENT_FULL).join('') + '…' : a.body })
    : preview ? Text({ dimColor: true, wrap: 'wrap', children: [preview] }) : null
  return Box({ flexDirection: 'column', paddingLeft: 1, children: body ? [head, body] : [head] })
}


function sorted(prs) {
  return [...prs].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.updatedAt.localeCompare(a.updatedAt))
}

function toggle($, set, id) {
  set.has(id) ? set.delete(id) : set.add(id)
  redraw($)
}

function setMergeStage($, key, stage) {
  stage ? mergeUi.set(key, { stage }) : mergeUi.delete(key)
  redraw($)
}

function mergeControls($, p, Box, Text, Button) {
  const ui = mergeUi.get(p.key)
  const row = (children) => Box({ flexDirection: 'row', columnGap: 2, children })
  if (p.draft && !ui) {
    if (readying.has(p.key)) return row([Text({ color: C.accent, children: ['Marking ready for review…'] })])
    return row([actionButton(Button, `ready-${p.key}`, 'Mark ready for review', () => markReady($, p.key))])
  }
  if (!ui && !canMerge(p)) return null
  const label = MERGE_LABEL[p.mergeMethod] || 'Merge'
  if (!ui) return row([actionButton(Button, `merge-${p.key}`, `✓ ${label}`, () => setMergeStage($, p.key, 'confirm'))])
  if (ui.stage === 'confirm') {
    return row([
      Text({ children: [`${label} into ${p.base}?`] }),
      actionButton(Button, `confirm-${p.key}`, 'Confirm', () => runMerge($, p.key), true),
      hoverButton(Box, Button, `cancel-${p.key}`, 'Cancel', () => setMergeStage($, p.key, null)),
    ])
  }
  if (ui.stage === 'merging') return row([Text({ color: C.accent, children: [`${SPINNER[frame % SPINNER.length]} Merging into ${p.base}…`] })])
  if (ui.stage === 'done') return row([Text({ color: C.ok, bold: true, children: [frame % 6 < 3 ? '✓ Merged 🎉' : '✓ Merged ✨'] })])
  return row([
    Text({ color: 'red', wrap: 'wrap', children: [ui.msg] }),
    Button({ key: `dismiss-${p.key}`, label: 'Dismiss', onPress: () => setMergeStage($, p.key, null) }),
  ])
}
