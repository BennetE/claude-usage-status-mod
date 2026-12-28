import type { EngineInterface, Register, RenderSurface, SessionCost, SessionRateLimit, Timer } from 'claude-code'
import { atom, memberOf, read, update } from 'claude-code'
import type { Limit, Req, Row, Took } from '../types'

const WINDOWS: Record<string, { label: string; ms: number }> = {
  five_hour: { label: '5h', ms: 5 * 3_600_000 },
  seven_day: { label: '7d', ms: 7 * 86_400_000 },
}
const BAR_CELLS = 10
const LIMITS_KEY = 'limits'
// A reading older than this is marked: more may be used by now, on claude.ai or another device.
const OLD_MS = 10 * 60_000
const OLD_MARK = '~'
const EIGHTHS = '▏▎▍▌▋▊▉'
const GROUPS = '  │  '
const MACHINE_ORIGINS = new Set([
  'task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel',
  'coordinator', 'observer', 'observer-activity', 'auto-continuation', 'slack-ping', 'plugin',
])
const SETTLE_MS = 500
const NO_STOP_MS = 3000
const RECHECK_MS = 10_000
const KEEP_DURATIONS = 500
// Work that ends by itself and wakes Claude, so a later request waits for it too. A shell may be a dev server.
const CARRIED = new Set(['subagent', 'workflow'])
const KEEP_ROWS = 200
const RUNNING = new Set(['pending', 'running', 'waiting'])
// A prompt that started no turn (a local slash command) must not time a later scheduled turn.
const PENDING_TTL_MS = 60_000

const REQ = atom({ plugin: 'usage-status', key: 'req' } as const, null, { shape: 'req-v2' })
// What the graphical row draws; stays empty without `graphicalBars`.
const ROW = atom({ plugin: 'usage-status', key: 'row' } as const, { limits: [] }, { shape: 'row-v1' })
// The last request's duration, kept through a reload of the mod.
const LAST = atom({ plugin: 'usage-status', key: 'last' } as const, null, { shape: 'last-v1' })
const TOOK = { plugin: 'usage-status', key: 'took' } as const

const pad = (n: number) => String(n).padStart(2, '0')

export const fmtDuration = (ms: number): string => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${pad(s % 60)}s` : `${Math.floor(m / 60)}h${pad(m % 60)}m`
}

const toEighths = (share: number) => Math.round(Math.min(Math.max(share, 0), 1) * BAR_CELLS * 8)

const fill = (eighths: number, cells: number) =>
  ('█'.repeat(Math.floor(eighths / 8)) + (eighths % 8 ? EIGHTHS[(eighths % 8) - 1] : '')).padEnd(cells, '░')

// Fill in eighths of a cell; `┊` sits where using the window evenly would be by now.
// The marker itself can only stand between cells, so the fill is cut at the exact pace:
// what is right of the marker is the use ahead of it, and use behind it never passes the marker.
export const usageBar = (percentUsed: number, elapsed: number | undefined) => {
  const used = toEighths(percentUsed / 100)
  if (elapsed === undefined) return fill(used, BAR_CELLS)
  const pace = toEighths(elapsed)
  let left = Math.min(used, pace)
  let at = used > pace ? Math.ceil(pace / 8) : Math.max(Math.round(pace / 8), Math.ceil(used / 8))
  // The cut leaves part of a cell empty; near a full bar the rest no longer fits, so cut at the cell before.
  if (used - left > (BAR_CELLS - at) * 8) {
    at = Math.floor(pace / 8)
    left = at * 8
  }
  return `${fill(left, at)}┊${fill(used - left, BAR_CELLS - at)}`
}

const WORK_WEEK_END_HOUR = 17

const mondayOf = (t: number) => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
}

const workWeekEnd = (monday: number) => {
  const d = new Date(monday)
  d.setDate(d.getDate() + 4)
  d.setHours(WORK_WEEK_END_HOUR)
  return d.getTime()
}

// Local time from Friday 17:00 to Monday 00:00.
export const isWeekend = (t: number) => t >= workWeekEnd(mondayOf(t))

const nextMonday = (monday: number) => {
  const d = new Date(monday)
  d.setDate(d.getDate() + 7)
  return d.getTime()
}

// Time between `from` and `to` that falls outside the weekend.
const workTime = (from: number, to: number) => {
  let total = 0
  for (let monday = mondayOf(from); monday < to; monday = nextMonday(monday)) {
    total += Math.max(0, Math.min(to, workWeekEnd(monday)) - Math.max(from, monday))
  }
  return total
}

// On weekdays the 7d limit is paced over its Mon–Fri time as 5d; on a worked weekend, or with `always7d`, over the whole week.
export const paceOf = (
  limit: SessionRateLimit,
  now: number,
  always7d = false,
): { label: string; elapsed: number | undefined } => {
  const { label, ms } = WINDOWS[limit.kind]!
  const reset = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
  if (Number.isNaN(reset)) return { label, elapsed: undefined }
  if (limit.kind === 'seven_day' && !always7d && !isWeekend(now)) {
    const start = reset - ms
    return { label: '5d', elapsed: workTime(start, now) / workTime(start, reset) }
  }
  return { label, elapsed: 1 - (reset - now) / ms }
}

const formatCost = (cost: SessionCost) => `$${cost.usd.toFixed(2)}`

export const formatStatus = (
  rateLimits: SessionRateLimit[],
  cost: SessionCost | undefined,
  now: number,
  always7d = false,
  isOld = false,
): string | undefined => {
  const parts: string[] = []
  const limits = rateLimits.filter(l => l.kind in WINDOWS)
  if (limits.length > 0) {
    parts.push(limits
      .map(l => {
        const { label, elapsed } = paceOf(l, now, always7d)
        return `${label} ${usageBar(l.percentUsed, elapsed)} ${isOld ? OLD_MARK : ''}${Math.round(l.percentUsed)}%`
      })
      .join(' · '))
  }
  if (cost) parts.push(formatCost(cost))
  return parts.length > 0 ? parts.join(GROUPS) : undefined
}

// Midtones that hold up on light and dark: an SVG image can't read the surface's theme.
const USED = '#3987e5'
const AHEAD = '#e0632f'
const PACE = '#8c8c8c'
const SVG_WIDTH = 112
const SVG_HEIGHT = 14
const TRACK = { y: 4, height: 6 }

export const limitsOf = (rateLimits: SessionRateLimit[], now: number, always7d = false, isOld = false): Limit[] =>
  rateLimits.filter(l => l.kind in WINDOWS).map(l => {
    const { label, elapsed } = paceOf(l, now, always7d)
    const used = Math.min(Math.max(l.percentUsed / 100, 0), 1)
    return {
      label,
      used,
      ...(elapsed !== undefined && { pace: Math.min(Math.max(elapsed, 0), 1) }),
      ...(isOld && { isOld }),
    }
  })

// The use up to the pace, the use ahead of it in a second color, and a line at the pace.
export const usageSvg = ({ used, pace }: Limit): string => {
  const x = (share: number) => Number((share * SVG_WIDTH).toFixed(2))
  const rect = (from: number, to: number, color: string, opacity = 1) =>
    to > from
      ? `<rect x="${x(from)}" y="${TRACK.y}" width="${x(to - from)}" height="${TRACK.height}" fill="${color}" fill-opacity="${opacity}"/>`
      : ''
  const even = Math.min(used, pace ?? 1)
  const line = pace === undefined
    ? ''
    : `<rect x="${Math.min(Math.max(x(pace) - 1, 0), SVG_WIDTH - 2)}" y="0" width="2" height="${SVG_HEIGHT}" rx="1" fill="${PACE}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}">` +
    `<clipPath id="c"><rect x="0" y="${TRACK.y}" width="${SVG_WIDTH}" height="${TRACK.height}" rx="${TRACK.height / 2}"/></clipPath>` +
    `<g clip-path="url(#c)">${rect(0, 1, USED, 0.25)}${rect(0, even, USED)}${rect(even, used, AHEAD)}</g>${line}</svg>`
}

const percent = (share: number) => `${Math.round(share * 100)}%`

const isGraphical = (surface: RenderSurface) => surface === 'vscode' || surface === 'desktop'

export const formatTimer = (req: Req | null, lastMs: number | undefined, now: number) => {
  if (req) return `⏱ ${fmtDuration(now - req.t0)}${req.mainOpen.length === 0 && req.tasks.length > 0 ? ' bg' : ''}`
  return lastMs === undefined ? undefined : `⏱ last ${fmtDuration(lastMs)}`
}

export const tookLabel = (t: Took) =>
  `⏱ ${t.how === 'superseded' ? '≥ ' : ''}${fmtDuration(t.ms)}` +
  (t.how === 'interrupted' ? ' (interrupted)' : t.how === 'error' ? ' (error)' : '')

const howOf = (reason: string | undefined): Took['how'] =>
  reason === 'aborted' ? 'interrupted' : reason === 'error' || reason === 'refusal' ? 'error' : 'done'

let usageText: string | undefined
// The row's part of the usage, set with `graphicalBars` alone.
let rowUsage: Omit<Row, 'timer'> | undefined
let isRowEnough = false
let lastMs: number | undefined
let ticker: Timer | undefined
let usageTimer: Timer | undefined
let settleTimer: Timer | undefined
let pending: { t0: number; promptId?: string; isWake?: true } | undefined
const stored = new Map<string, Took | null>()
let lastReply: { uuid: string; text: string } | undefined
// VS Code names a reply it streamed by its API message id, which no event carries, so its text finds it.
const liveRows = new Map<string, string>()
let unplaced: { text: string; took: Took }[] = []

const quietly = async (work: () => Promise<unknown>) => {
  try {
    await work()
  } catch {}
}

const paint = async ($: EngineInterface) => {
  const req = await read($, REQ)
  const timer = formatTimer(req, lastMs, await $.clock.now())
  if (rowUsage) {
    const row: Row = timer === undefined ? rowUsage : { ...rowUsage, timer }
    await update($, ROW, () => row)
  }
  const parts = isRowEnough ? [] : [timer, usageText].filter(Boolean)
  $.ui.status(parts.length > 0 ? parts.join(GROUPS) : undefined)
}

const startTicker = ($: EngineInterface) => {
  ticker ??= $.clock.every(1000, () => void paint($))
}

const stopTicker = () => {
  ticker?.cancel()
  ticker = undefined
}

const isLiveRow = (requestId: string) => /^b.+:\d+/.test(requestId)

const noteLiveRow = (requestId: string, text: string) => {
  liveRows.delete(requestId)
  liveRows.set(requestId, text.trim())
  if (liveRows.size > KEEP_ROWS) liveRows.delete(liveRows.keys().next().value!)
  const at = stored.get(requestId) ? -1 : unplaced.findIndex(u => u.text === text.trim())
  if (at >= 0) stored.set(requestId, unplaced.splice(at, 1)[0]!.took)
}

const placeLive = async ($: EngineInterface, uuid: string, took: Took) => {
  if (lastReply?.uuid !== uuid) return
  const { text } = lastReply
  const row = [...liveRows].reverse().find(([id, t]) => t === text && !stored.get(id))?.[0]
  if (row === undefined) {
    unplaced = [...unplaced, { text, took }].slice(-20)
    return
  }
  stored.set(row, took)
  await $.state.set({ ...TOOK, id: row }, took)
}

const record = async ($: EngineInterface, req: Req, end: number, how: Took['how']) => {
  const took: Took = { ms: Math.max(0, end - req.t0), how }
  const anchor = req.replyId ?? req.promptId
  lastMs = took.ms
  await update($, LAST, () => took.ms)
  if (!anchor) return
  stored.set(anchor, took)
  await $.state.set({ ...TOOK, id: anchor }, took)
  await $.store.set(`t:${anchor}`, { ...took, at: end })
  if (anchor === req.replyId) await placeLive($, anchor, took)
}

const close = async ($: EngineInterface, req: Req, end: number, how: Took['how']) => {
  let isClosed = false
  await update($, REQ, r => {
    // Only the request settle() judged: a turn or Stop that arrived meanwhile keeps it open.
    isClosed = !!r && r.t0 === req.t0 && r.mainOpen.length === 0 &&
      r.lastMainStart === req.lastMainStart && r.stopAt === req.stopAt
    return isClosed ? null : r
  })
  if (!isClosed) return
  stopTicker()
  await record($, req, end, how)
  await paint($)
}

const settle = async ($: EngineInterface) => {
  let req = await read($, REQ)
  if (!req) return
  const snap = await readStop($)
  if (snap && snap.at >= req.lastMainStart && snap.at !== req.stopAt) {
    const judged = req
    const tasks = snap.tasks === null ? judged.tasks : taskIds(snap).filter(id => !judged.baseline.includes(id))
    req = await update($, REQ, r => (r && r.t0 === judged.t0 ? { ...r, stopAt: snap.at, mainOpen: [], tasks } : r))
    if (!req || req.t0 !== judged.t0) return
  }
  if (req.mainOpen.length > 0) return
  const end = req.lastMainEnd ?? req.stopAt ?? (await $.clock.now())
  if (req.stopAt !== undefined && req.stopAt >= req.lastMainStart) {
    if (req.tasks.length === 0) await close($, req, end, howOf(req.reason))
    return
  }
  // No Stop for the last turn: give it a moment, then go by what is known to run.
  if ((await $.clock.now()) - (req.lastMainEnd ?? 0) < NO_STOP_MS) {
    scheduleSettle($, NO_STOP_MS)
    return
  }
  const running = (await $.agent.list()).filter(a => RUNNING.has(a.status)).length
  if (req.tasks.length > 0) return
  if (running > 0) scheduleSettle($, RECHECK_MS)
  else await close($, req, end, howOf(req.reason))
}

const scheduleSettle = ($: EngineInterface, ms = SETTLE_MS) => {
  settleTimer?.cancel()
  settleTimer = $.clock.after(ms, () => void settle($))
}

type StopSnapshot = { at: number; tasks: { id: string; type: string }[] | null }

// Written by hooks/stop_snapshot.py: the security guard keeps classic.Stop from hooks modules.
const readStop = async ($: EngineInterface): Promise<StopSnapshot | undefined> => {
  try {
    return JSON.parse(await $.fs.read(`${$.plugin.root}/state/stop-${await $.session.id()}.json`)) as StopSnapshot
  } catch {
    return undefined
  }
}

// A monitor can run for the whole session, so it never holds a request open.
const taskIds = (snap: StopSnapshot | undefined) =>
  (snap?.tasks ?? []).filter(t => t.type !== 'monitor').map(t => t.id)

// What already runs as a request starts and must not hold it open.
const baselineOf = (snap: StopSnapshot | undefined) =>
  (snap?.tasks ?? []).filter(t => !CARRIED.has(t.type)).map(t => t.id)

// VS Code draws a message it loaded under its transcript row uuid with a `u` in front.
export const rowId = (requestId: string) => (/^u[0-9a-f]{8}-/.test(requestId) ? requestId.slice(1) : requestId)

const tookFor = async ($: EngineInterface, id: string): Promise<Took | undefined> => {
  const live = await read($, memberOf(TOOK, { requestId: id }))
  if (live) return live
  if (!stored.has(id) && !isLiveRow(id)) {
    const saved = (await $.store.get(`t:${id}`)) as (Took & { at: number }) | undefined
    stored.set(id, saved ? { ms: saved.ms, how: saved.how } : null)
  }
  return stored.get(id) ?? undefined
}

const prune = async ($: EngineInterface) => {
  const keys = (await $.store.keys()).filter(k => k.startsWith('t:'))
  if (keys.length <= KEEP_DURATIONS + 100) return
  const dated = await Promise.all(
    keys.map(async k => ({ k, at: ((await $.store.get(k)) as { at?: number } | undefined)?.at ?? 0 })),
  )
  dated.sort((a, b) => a.at - b.at)
  for (const { k } of dated.slice(0, dated.length - KEEP_DURATIONS)) await $.store.delete(k)
}

type Options = { always7d: boolean; graphicalBars: boolean }

type Reading = { at: number; limits: SessionRateLimit[] }

// This session's own last reading.
let own: Reading | undefined

// The engine knows the limits only from this session's replies. The store holds the newest reading of all
// sessions: a reloaded session starts from it, and an idle one follows what the others use.
const newestReading = async ($: EngineInterface, rateLimits: SessionRateLimit[], now: number): Promise<Reading> => {
  let saved: Reading | undefined
  await quietly(async () => {
    saved = (await $.store.get(LIMITS_KEY)) as Reading | undefined
  })
  const newest = saved && (!own || saved.at > own.at) ? saved : own ?? { at: now, limits: rateLimits }
  // What is used of a window that has reset since is unknown.
  return { ...newest, limits: newest.limits.filter(l => !(l.resetsAt && Date.parse(l.resetsAt) <= now)) }
}

const showUsage = async (
  $: EngineInterface,
  rateLimits: SessionRateLimit[],
  cost: SessionCost | undefined,
  { always7d, graphicalBars }: Options,
) => {
  const now = await $.clock.now()
  const reading = await newestReading($, rateLimits, now)
  const isOld = now - reading.at > OLD_MS
  usageText = formatStatus(reading.limits, cost, now, always7d, isOld)
  if (graphicalBars) {
    // The status text is one for all surfaces, so it is hidden only when each of them draws the row.
    const surfaces = await $.session.surfaces()
    isRowEnough = surfaces.length > 0 && surfaces.every(isGraphical)
    const limits = limitsOf(reading.limits, now, always7d, isOld)
    rowUsage = cost ? { limits, cost: formatCost(cost) } : { limits }
  }
  await paint($)
}

const refreshUsage = async ($: EngineInterface, options: Options) => {
  const { rateLimits, cost } = await $.session.usage()
  await showUsage($, rateLimits, cost, options)
}

export const register: Register = (on, config) => {
  const options: Options = { always7d: config.always7d === true, graphicalBars: config.graphicalBars === true }

  on('session.start', async ($, e, next) => {
    await quietly(async () => {
      lastMs ??= (await read($, LAST)) ?? undefined
      await refreshUsage($, options)
      // session.measure doesn't fire while idle, so the pace markers need their own tick.
      usageTimer?.cancel()
      usageTimer = $.clock.every(60_000, () => void refreshUsage($, options))
      if (await read($, REQ)) {
        startTicker($)
        scheduleSettle($)
      }
      void prune($)
    })
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await quietly(async () => {
      pending = undefined
      stopTicker()
      settleTimer?.cancel()
      await update($, REQ, () => null)
    })
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await quietly(async () => {
      if (e.rateLimits.length === 0) return
      own = { at: await $.clock.now(), limits: e.rateLimits }
      await $.store.set(LIMITS_KEY, own)
    })
    await showUsage($, e.rateLimits, e.cost, options)
    return next(e)
  })

  if (options.graphicalBars) {
    on('session.attach', async ($, e, next) => {
      const result = await next(e)
      await quietly(() => refreshUsage($, options))
      return result
    })

    on('session.detach', async ($, e, next) => {
      const result = await next(e)
      if (e.reason !== 'end') await quietly(() => refreshUsage($, options))
      return result
    })

    on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
      if ((e.surface !== 'vscode' && e.surface !== 'desktop') || e.props.hasSurvey) return next(e)
      const { timer, limits, cost } = await read($, ROW)
      if (!timer && limits.length === 0 && !cost) return next(e)
      const { Box, Svg, Text } = $.ui.resolve(e)
      return (
        <Box columnGap={3} flexWrap="wrap" alignItems="center">
          {timer ? <Text dimColor size="footnote" tabular>{timer}</Text> : null}
          {limits.map(l => (
            <Box gap={1} alignItems="center">
              <Text dimColor size="footnote">{l.label}</Text>
              <Svg
                source={usageSvg(l)}
                alt={`${l.label} limit: ${percent(l.used)} used${l.isOld ? ' at the last reading' : ''}${l.pace === undefined ? '' : `, even pace ${percent(l.pace)}`}`}
                width={SVG_WIDTH}
                height={SVG_HEIGHT}
              />
              <Text dimColor size="footnote" tabular>{`${l.isOld ? OLD_MARK : ''}${percent(l.used)}`}</Text>
            </Box>
          ))}
          {cost ? <Text dimColor size="footnote" tabular>{cost}</Text> : null}
        </Box>
      )
    })
  }

  // Recorded before next(e): the prompt's row and its turn start inside it.
  on('prompt.submit', async ($, e, next) => {
    const isPerson = !e.isMeta && !MACHINE_ORIGINS.has(e.origin.kind)
    if (isPerson) {
      await quietly(async () => {
        const t0 = await $.clock.now()
        const req = await read($, REQ)
        const joins = e.turnId !== undefined && !!req?.mainOpen.includes(e.turnId)
        if (!joins) pending = { t0 }
      })
    } else if (e.origin.kind === 'task-notification' && e.turnId === undefined) {
      // Finished background work wakes Claude: a request of its own, unless one is still open.
      await quietly(async () => {
        pending ??= { t0: await $.clock.now(), isWake: true }
      })
    }
    const result = await next(e)
    if (result.drop !== undefined && (isPerson || pending?.isWake)) pending = undefined
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await quietly(async () => {
        const now = await $.clock.now()
        const p = pending && now - pending.t0 < PENDING_TTL_MS ? pending : undefined
        pending = undefined
        const baseline = p ? baselineOf(await readStop($)) : []
        const opened = (q: { t0: number; promptId?: string }): Req =>
          ({ t0: q.t0, mainOpen: [e.turnId], lastMainStart: now, baseline, tasks: [], promptId: q.promptId })
        let superseded: Req | undefined
        const req = await update($, REQ, r => {
          superseded = p && !p.isWake && r && r.mainOpen.length === 0 ? r : undefined
          if (superseded) return opened(p!)
          if (r) return { ...r, mainOpen: [...r.mainOpen, e.turnId], lastMainStart: now }
          return p ? opened(p) : null
        })
        if (superseded) await record($, superseded, p!.t0, 'superseded')
        if (req) {
          startTicker($)
          await paint($)
        }
      })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      await quietly(async () => {
        const now = await $.clock.now()
        const req = await update($, REQ, r =>
          r && { ...r, mainOpen: r.mainOpen.filter(id => id !== e.turnId), lastMainEnd: now, reason: e.reason },
        )
        if (req) {
          await paint($)
          scheduleSettle($)
        }
      })
    }
    return result
  })

  on('session.append', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    await quietly(async () => {
      if (e.door === 'response' && e.message.content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '')) {
        if (!(await read($, REQ))) return
        const text = e.message.content.flatMap(b => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
        lastReply = { uuid: e.uuid, text: text.join('\n\n').trim() }
        await update($, REQ, r => r && { ...r, replyId: e.uuid })
      } else if (e.door === 'prompt') {
        if (pending && !pending.promptId) pending.promptId = e.uuid
      }
    })
    return result
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const drawn = await next(e)
    if (e.props.isSummary) return drawn
    if (isLiveRow(e.requestId)) noteLiveRow(e.requestId, e.props.text)
    const took = await tookFor($, rowId(e.requestId))
    if (!took) return drawn
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {drawn}
        <Text dimColor>{tookLabel(took)}</Text>
      </Box>
    )
  })

  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const drawn = await next(e)
    const took = await tookFor($, rowId(e.requestId))
    if (!took) return drawn
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {drawn}
        <Text dimColor>{tookLabel(took)}</Text>
      </Box>
    )
  })
}
