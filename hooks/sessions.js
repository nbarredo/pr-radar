// Which session spawned which: read from the Claude desktop app's own session
// records, so a PR opened in a sub-session can be filed under the ticket of the
// session it was started from. Pure functions; register.js does the reading.

import { ticketsOf } from './github.js'

// A session's ticket, from its title, in format `fmt` (see ticketFormat).
export function sessionTicket(title, fmt) {
  const m = fmt && fmt.session.exec(String(title || ''))
  return (m && fmt.name(m)) || null // a regex may match empty text
}

// What a parent row in the filter says about its ticket: the session's title
// without its status emoji, and without the ticket when the title starts with
// it. Nothing for a bare `Session 12345`.
export function aboutOf(title, fmt) {
  let text = String(title || '').replace(/^[^\p{L}\p{N}]+/u, '')
  if (fmt) text = text.replace(fmt.sessionLead, '')
  text = text.replace(/\s+/g, ' ').trim()
  return /^session\s+\d+$/i.test(text) ? '' : text
}

// The part of one session record PR Radar needs, or null when it isn't one.
// `own` lists the PRs the session opened; `prs` every PR it has listed, as it
// also lists ones it only looked at. `cli` is what `$.session.id()` answers in
// that session (the app records it again after a resume or /clear); `repo` the
// name of the folder it was started in, which is the repository's for a clone;
// `archived` whether the person archived it, as the app can't open it then.
export function sessionRecord(json) {
  if (!json || typeof json !== 'object' || typeof json.sessionId !== 'string') return null
  const listed = (Array.isArray(json.prs) ? json.prs : []).filter((p) => typeof p?.url === 'string')
  const urls = (list) => list.map((p) => p.url.toLowerCase())
  const parent = typeof json.spawnedFrom?.sessionId === 'string' ? json.spawnedFrom.sessionId : null
  const cli = [...new Set([json.cliSessionId, json.lastAssistantCliSessionId].filter((x) => typeof x === 'string' && x))]
  const folder = (typeof json.originCwd === 'string' ? json.originCwd : typeof json.cwd === 'string' ? json.cwd : '')
    .replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, '')
  const repo = folder.split(/[\\/]+/).filter(Boolean).pop()?.toLowerCase() || ''
  return { id: json.sessionId, parent, title: typeof json.title === 'string' ? json.title : '', cli, repo, prs: urls(listed), own: urls(listed.filter((p) => p.own === true)), archived: json.isArchived === true }
}

// The sidebar groups whose sessions are parked: their PRs leave the pane's list.
const PARKED_GROUPS = new Set(['postponed', 'old'])

// Each session (`local_…`) the person filed in a group of the desktop app's
// sidebar, from its claude_desktop_config.json: true when the group is a parked
// one. The app keeps one set of groups per account and organization; all count.
export function sessionGroups(config) {
  const scopes = config?.preferences?.epitaxyPrefs?.['dframe-group-scopes']
  const filed = {}
  if (!scopes || typeof scopes !== 'object') return filed
  for (const scope of Object.values(scopes)) {
    const groups = Array.isArray(scope?.groups) ? scope.groups : []
    const known = new Set(groups.filter((g) => typeof g?.id === 'string').map((g) => g.id))
    const parked = new Set(groups.filter((g) => known.has(g.id) && PARKED_GROUPS.has(String(g.name || '').trim().toLowerCase())).map((g) => g.id))
    const assigned = scope?.assignments && typeof scope.assignments === 'object' ? scope.assignments : {}
    for (const [key, group] of Object.entries(assigned)) if (known.has(group)) filed[key.replace(/^code:/, '')] = parked.has(group)
  }
  return filed
}

const MAX_DEPTH = 5

// The sessions above `s`, nearest first, ending at a loop or MAX_DEPTH.
function above(byId, s) {
  const out = []
  const seen = new Set([s.id])
  for (let cur = byId.get(s.parent); cur && !seen.has(cur.id) && seen.size <= MAX_DEPTH; cur = byId.get(cur.parent)) {
    seen.add(cur.id)
    out.push(cur)
  }
  return out
}

// For each PR, the tickets of the sessions above the session that opened it,
// nearest first, leaving out its own tickets (a fork of the same task). That
// session is the one the app records as opening it; when none is, one that
// lists it, or a session named after the PR's ticket, as the app doesn't
// always list a PR; of those, the ones started in a clone of the PR's
// repository first. A PR without a ticket of its own starts with its session's.
// `titles` has what each of those tickets' sessions is called. `sessions` has,
// per PR, the `$.session.id()` of the sessions it came from and of every
// session above them: the one that opened it; else the ones named after its
// ticket, only those in its repository when there are any; else the ones that
// list it, as a session that only looked at a PR mustn't narrow its pane to it.
// `parked` lists the PRs whose sessions are all parked: the one that opened it,
// else the ones named after its ticket. A session is parked by its own sidebar
// group (`groups`, from sessionGroups), or when it has none by the nearest
// session above it that has one. A session that only listed a PR doesn't park it.
export function lineage(records, prs, groups = {}, fmt = null) {
  const byId = new Map(records.map((r) => [r.id, r]))
  // The nearest session, from `s` up, that the person filed in a group decides.
  const parkedBy = (s) => {
    const filed = [s, ...above(byId, s)].find((x) => Object.hasOwn(groups, x.id))
    return !!filed && groups[filed.id] === true
  }
  const opened = new Map()
  const listed = new Map()
  const named = new Map()
  const push = (map, k, r) => map.set(k, [...(map.get(k) || []), r])
  for (const r of records) {
    for (const u of r.own || []) push(opened, u, r)
    for (const u of r.prs) push(listed, u, r)
    const t = sessionTicket(r.title, fmt)
    if (t) push(named, t, r)
  }
  const ancestors = {}
  const titles = {}
  const sessions = {}
  const parked = []
  const openers = {}
  for (const p of prs) {
    const own = new Set(ticketsOf(p, fmt))
    const url = String(p.url).toLowerCase()
    const repos = [p.repo, p.headRepo].map((r) => String(r || '').split('/').pop().toLowerCase()).filter(Boolean)
    const byTicket = [...own].flatMap((t) => named.get(t) || [])
    const inRepo = byTicket.filter((s) => s.repo && repos.includes(s.repo))
    const from = opened.get(url) || [...(listed.get(url) || []), ...inRepo, ...byTicket.filter((s) => !inRepo.includes(s))]
    const makers = opened.get(url) || (inRepo.length ? inRepo : byTicket.length ? byTicket : listed.get(url) || [])
    const ids = new Set(makers.flatMap((s) => [s, ...above(byId, s)]).flatMap((s) => s.cli || []))
    if (ids.size) sessions[p.key] = [...ids]
    const creators = opened.get(url) || (inRepo.length ? inRepo : byTicket)
    if (creators.length && creators.every(parkedBy)) parked.push(p.key)
    const opener = [...creators].sort((a, b) => b.prs.includes(url) - a.prs.includes(url)).find((s) => !s.archived)
    if (opener) openers[p.key] = { id: opener.id, cli: opener.cli || [] }
    for (const s of from) {
      const chain = []
      const mine = own.size ? null : sessionTicket(s.title, fmt)
      if (mine) chain.push(mine)
      for (const cur of above(byId, s)) {
        const t = sessionTicket(cur.title, fmt)
        if (!t || own.has(t) || chain.includes(t)) continue
        chain.push(t)
        if (!(t in titles)) titles[t] = aboutOf(cur.title, fmt)
      }
      if (chain.length > (mine ? 1 : 0)) {
        ancestors[p.key] = chain
        break
      }
      if (opened.has(url)) break // the session that opened it is a top-level one
    }
  }
  return { ancestors, titles, sessions, parked, openers }
}
