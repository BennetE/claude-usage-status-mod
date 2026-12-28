import type { On, RenderSurface } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { fmtDuration, formatStatus, isWeekend, paceOf, usageBar, usageSvg } from './register'

const NOW = Date.parse('2026-10-27T10:34:00Z')
const LIMITS = [
  { kind: 'five_hour', percentUsed: 42.4, resetsAt: '2026-10-27T14:00:00Z' },
  { kind: 'seven_day', percentUsed: 17.6, resetsAt: '2026-10-30T09:00:00Z' },
]
const PERSON = { kind: 'composer' } as const

const row = (door: 'prompt' | 'response', uuid: string, text: string) => ({
  door,
  uuid,
  origin: door === 'prompt' ? PERSON : ({ kind: 'model', model: 'test' } as const),
  message: {
    type: door === 'prompt' ? ('user' as const) : ('assistant' as const),
    role: door === 'prompt' ? ('user' as const) : ('assistant' as const),
    content: [{ type: 'text' as const, text }],
  },
})

const done = (turnId: string, reason: 'answer' | 'aborted' = 'answer') =>
  ({ answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId, reason }) as const

// As the engine does, the prompt's row is stored and its turn started inside prompt.submit's next(e).
const engine = ($: any, on: On, stored: Record<string, unknown> = {}, rateLimits: typeof LIMITS = [], surfaces: RenderSurface[] = []) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, stored)
  mock.session(on)
  const status: (string | undefined)[] = []
  let turn: { promptId?: string; turnId: string } | undefined
  let snapshot: string | undefined
  on('fs.read', () => (snapshot ? { value: snapshot } : { deny: 'no such file' }))
  on('session.id', () => ({ value: 's1' }))
  on('ui.status', (_, e) => (status.push(e.text), { value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits, cost: { usd: 0 } } }))
  on('session.surfaces', () => ({ value: surfaces }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', async (_, e) => {
    const t = turn
    turn = undefined
    if (t?.promptId) await $.session.append(row('prompt', t.promptId, e.text))
    if (t) await $.turn.start({ text: e.text, turnId: t.turnId })
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.component}</Text>
  })
  const send = async (text: string, turnId: string, promptId?: string) => {
    turn = { turnId, promptId }
    await $.prompt.submit({ text, origin: PERSON, wait: false })
  }
  const notify = async (turnId: string) => {
    turn = { turnId }
    await $.prompt.submit({ text: '<task-notification>', origin: { kind: 'task-notification' }, wait: false })
  }
  // What hooks/stop_snapshot.py writes when the Stop hook runs.
  const stopped = (tasks: { id: string; type: string }[] = []) => {
    snapshot = JSON.stringify({ at: clock.now(), tasks })
  }
  return { clock, send, notify, stopped, last: () => status.at(-1) }
}

const lineUnder = async ($: any, component: 'AssistantMessage' | 'UserMessage', requestId: string, reply = 'reply') => {
  const props =
    component === 'AssistantMessage'
      ? { text: reply, isFirstOfReply: true }
      : { text: 'prompt', origin: PERSON, isExpanded: false }
  const ui = await $.ui.mount({ plugin: 'usage-status', component, requestId, surface: 'vscode', props })
  const text = (await ui.find({ type: 'Text', text: /⏱/ }))?.text
  await ui.unmount()
  return text
}

const START = { cwd: '/', surface: 'vscode', isInteractive: true } as const

test('formats both limits with bars and pace markers, then the cost', () => {
  expect(formatStatus(LIMITS, { usd: 2.4 }, NOW)).toBe('5h ███▏┊█▏░░░░ 42% · 5d █▊░░┊░░░░░░ 18%  │  $2.40')
  expect(formatStatus([{ kind: 'five_hour', percentUsed: 3 }], undefined, NOW)).toBe('5h ▎░░░░░░░░░ 3%')
  expect(formatStatus([], undefined, NOW)).toBe(undefined)
})

test('fills the bar in eighths and marks the pace', () => {
  expect(usageBar(10, 0.6)).toBe('█░░░░░┊░░░░')
  expect(usageBar(42, 0.6)).toBe('████▎░┊░░░░')
  expect(usageBar(75, 0.6)).toBe('██████┊█▌░░')
  expect(usageBar(97, 0.6)).toBe('██████┊███▊')
  expect(usageBar(130, 1.2)).toBe('██████████┊')
})

test('the fill is cut at the exact pace', () => {
  expect(usageBar(46, 0.44)).toBe('████▍┊▎░░░░')
  expect(usageBar(42, 0.44)).toBe('████▎┊░░░░░')
  expect(usageBar(44, 0.44)).toBe('████▍┊░░░░░')
  expect(usageBar(20, 0.44)).toBe('██░░┊░░░░░░')
  expect(usageBar(100, 0.95)).toBe('█████████┊█')
})

test('the marker is on the right side of the fill, and the bar keeps its width and fill', () => {
  const eighths = (s: string) => [...s].reduce((n, c) => n + (c === '█' ? 8 : '▏▎▍▌▋▊▉'.indexOf(c) + 1), 0)
  for (let used = 0; used <= 100; used++) {
    for (let pace = 0; pace <= 100; pace++) {
      const bar = usageBar(used, pace / 100)
      const [left, right] = bar.split('┊') as [string, string]
      const u = Math.round(used * 0.8)
      const p = Math.round(pace * 0.8)
      expect(bar.length).toBe(11)
      expect(eighths(left) + eighths(right)).toBe(u)
      expect(eighths(right) > 0).toBe(u > p)
    }
  }
})

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()
const week = (resetsAt: number, now: number) =>
  paceOf({ kind: 'seven_day', percentUsed: 30, resetsAt: new Date(resetsAt).toISOString() }, now)
const WED_NOON = at(2026, 11, 11, 12)

test('a weekend reset paces the 7d limit over Mon 00:00 to Fri 17:00', () => {
  expect(week(at(2026, 11, 14, 10), WED_NOON)).toEqual({ label: '5d', elapsed: 60 / 113 })
  expect(week(at(2026, 11, 15, 20), at(2026, 11, 9))).toEqual({ label: '5d', elapsed: 0 })
  expect(week(at(2026, 11, 13, 17), WED_NOON)).toEqual({ label: '5d', elapsed: 60 / 113 })
  expect(week(at(2026, 3, 29, 12), at(2026, 3, 25, 12))).toEqual({ label: '5d', elapsed: 60 / 113 })
  expect(formatStatus([{ kind: 'seven_day', percentUsed: 30, resetsAt: new Date(at(2026, 11, 14, 10)).toISOString() }],
    undefined, WED_NOON)).toBe('5d ███░░┊░░░░░ 30%')
})

test('a midweek reset paces over its Mon–Fri time, the past and the coming weekend left out', () => {
  expect(week(at(2026, 11, 13, 16, 59), WED_NOON)).toEqual({ label: '5d', elapsed: (60 + 1 / 60) / 113 })
  expect(week(at(2026, 11, 11, 18), at(2026, 11, 9, 8))).toEqual({ label: '5d', elapsed: (47 + 8) / 113 })
  expect(week(at(2026, 11, 11, 18), at(2026, 11, 6, 16))).toEqual({ label: '5d', elapsed: 46 / 113 })
  expect(week(at(2026, 4, 3, 17, 30), at(2026, 3, 27, 16, 45))).toEqual({ label: '5d', elapsed: 0.25 / 113.5 })
  expect(formatStatus([{ kind: 'seven_day', percentUsed: 30, resetsAt: new Date(at(2026, 11, 4, 18)).toISOString() }],
    undefined, WED_NOON)).toBe('5d ███░░░░░░░┊ 30%')
})

test('a worked weekend shows the calendar 7d pace', () => {
  expect(week(at(2026, 11, 14, 10), at(2026, 11, 14, 9))).toEqual({ label: '7d', elapsed: 1 - 1 / 168 })
  expect(week(at(2026, 11, 14, 10), at(2026, 11, 13, 17))).toEqual({ label: '7d', elapsed: 1 - 17 / 168 })
  expect(week(at(2026, 11, 11, 18), at(2026, 11, 7, 12))).toEqual({ label: '7d', elapsed: 1 - (4 * 24 + 6) / 168 })
})

test('always7d keeps the calendar 7d pace on weekdays', () => {
  const limit = { kind: 'seven_day', percentUsed: 30, resetsAt: new Date(at(2026, 11, 14, 12)).toISOString() }
  expect(paceOf(limit, WED_NOON, true)).toEqual({ label: '7d', elapsed: 1 - 3 / 7 })
  expect(formatStatus([limit], undefined, WED_NOON, true)).toBe('7d ███░░░┊░░░░ 30%')
})

for (const [options, label] of [[{}, '5d'], [{ always7d: true }, '7d']] as const) {
  test(`the status line shows ${label} on a weekday with ${JSON.stringify(options)}`, { options }, async ($, on) => {
    const { last } = engine($, on, {}, LIMITS)
    await $.session.start(START)
    expect(last()).toMatch(new RegExp(` · ${label} `))
  })
}

const rects = (svg: string) =>
  [...svg.matchAll(/<rect x="([\d.]+)" y="\d+" width="([\d.]+)" height="\d+"(?: rx="1")? fill="(#\w+)"/g)]
    .map(m => [Number(m[1]), Number(m[2]), m[3]])

test('the graphical bar puts the pace line and the use ahead of it at their exact place', () => {
  expect(rects(usageSvg({ label: '5h', used: 0.5, pace: 0.4 }))).toEqual([
    [0, 112, '#3987e5'], [0, 44.8, '#3987e5'], [44.8, 11.2, '#e0632f'], [43.8, 2, '#8c8c8c'],
  ])
  expect(rects(usageSvg({ label: '5h', used: 0.2, pace: 0.43 }))).toEqual([
    [0, 112, '#3987e5'], [0, 22.4, '#3987e5'], [47.16, 2, '#8c8c8c'],
  ])
  expect(rects(usageSvg({ label: '5h', used: 0 }))).toEqual([[0, 112, '#3987e5']])
  expect(rects(usageSvg({ label: '5h', used: 1, pace: 1 })).at(-1)).toEqual([110, 2, '#8c8c8c'])
})

const BAND = { plugin: 'usage-status', component: 'AbovePrompt' } as const
const drawBand = async ($: any, surface: RenderSurface) => {
  const ui = await $.ui.mount({
    ...BAND, surface, props: { hasSurvey: false, isCollapsed: false, isWorking: false, bodyColumns: 80, view: {} },
  })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text)
  const svgs = surface === 'terminal' ? [] : (await ui.findAll({ type: 'Svg' })).map((s: any) => s.props.alt)
  await ui.unmount()
  return { texts, svgs }
}

for (const surface of ['vscode', 'desktop'] as const) {
  test(`graphicalBars moves everything to a row above the prompt on ${surface}`, { options: { graphicalBars: true } }, async ($, on) => {
    const { clock, send, last } = engine($, on, {}, LIMITS, [surface])
    await $.session.start(START)
    await send('go', 't1')
    await clock.advance(5_000)
    expect(last()).toBe(undefined)
    expect(await drawBand($, surface)).toEqual({
      // The last is the stand-in engine's own row.
      texts: ['⏱ 5s', '5h', '42%', '5d', '18%', '$0.00', 'AbovePrompt'],
      svgs: ['5h limit: 42% used, even pace 31%', expect.stringMatching(/^5d limit: 18% used, even pace \d+%$/)],
    })
  })
}

test('graphicalBars keeps the status text while a terminal is attached', { options: { graphicalBars: true } }, async ($, on) => {
  const surfaces: RenderSurface[] = ['vscode']
  const { last } = engine($, on, {}, LIMITS, surfaces)
  await $.session.start(START)
  expect(last()).toBe(undefined)
  surfaces.unshift('terminal')
  await $.session.attach({ surface: 'terminal', clientId: 'c' })
  expect(last()).toMatch(/^5h /)
  expect((await drawBand($, 'terminal')).texts).toEqual(['AbovePrompt'])
})

const MIN = 60_000
const measured = ($: any, rateLimits: typeof LIMITS) =>
  $.session.measure({ context: { window: 1_000_000 }, rateLimits, cost: { usd: 0 }, changed: ['rateLimits'] })

test('a reloaded session shows the newest saved limits', { options: { graphicalBars: true } }, async ($, on) => {
  const { clock } = engine($, on, { limits: { at: NOW - 5 * MIN, limits: LIMITS } }, [], ['vscode'])
  await $.session.start(START)
  expect((await drawBand($, 'vscode')).texts.slice(0, 4)).toEqual(['5h', '42%', '5d', '18%'])

  await clock.advance(6 * MIN)
  const old = await drawBand($, 'vscode')
  expect(old.texts.slice(0, 4)).toEqual(['5h', '~42%', '5d', '~18%'])
  expect(old.svgs[0]).toMatch(/^5h limit: 42% used at the last reading, even pace \d+%$/)

  // The 5h window resets at 14:00, the 7d one days later.
  await clock.advance(4 * 60 * MIN)
  expect((await drawBand($, 'vscode')).texts.slice(0, 2)).toEqual(['5d', '~18%'])

  await measured($, [{ kind: 'five_hour', percentUsed: 3, resetsAt: '2026-10-27T19:00:00Z' }])
  expect((await drawBand($, 'vscode')).texts.slice(0, 2)).toEqual(['5h', '3%'])
})

test('the status text marks an old reading', async ($, on) => {
  const { last } = engine($, on, { limits: { at: NOW - 11 * MIN, limits: LIMITS } })
  await $.session.start(START)
  expect(last()).toMatch(/^5h \S+ ~42% · 5d \S+ ~18%/)
})

test('an idle session follows a newer reading of another one, and never an older', async ($, on) => {
  const other = (percentUsed: number, at: number) => ({ at, limits: [{ ...LIMITS[0]!, percentUsed }] })
  let shared: unknown = other(60, NOW - MIN)
  on('store.get', { key: 'limits' }, () => ({ value: shared }))
  const { clock, last } = engine($, on, {}, LIMITS)
  await $.session.start(START)
  await measured($, LIMITS)
  expect(last()).toMatch(/^5h \S+ 42%/)

  await clock.advance(5 * MIN)
  expect(last()).toMatch(/^5h \S+ 42%/)
  shared = other(70, NOW + 5 * MIN)
  await clock.advance(MIN)
  expect(last()).toMatch(/^5h \S+ 70%/)
})

test('a reading is saved for the other sessions, one without limits is not', async ($, on) => {
  const saved: unknown[] = []
  on('store.set', { key: 'limits' }, (_, e) => (saved.push(e.value), { value: undefined }))
  engine($, on)
  await $.session.start(START)
  await measured($, LIMITS)
  await measured($, [])
  expect(saved).toEqual([{ at: NOW, limits: LIMITS }])
})

test('without graphicalBars nothing is drawn above the prompt', async ($, on) => {
  const { last } = engine($, on, {}, LIMITS, ['vscode'])
  await $.session.start(START)
  expect(last()).toMatch(/^5h /)
  expect((await drawBand($, 'vscode')).texts).toEqual(['AbovePrompt'])
})

test('the weekend runs from Friday 17:00 to Monday 00:00', () => {
  expect(isWeekend(at(2026, 11, 13, 16, 59))).toBe(false)
  expect(isWeekend(at(2026, 11, 13, 17))).toBe(true)
  expect(isWeekend(at(2026, 11, 15, 23, 59))).toBe(true)
  expect(isWeekend(at(2026, 11, 16))).toBe(false)
})

test('formats durations', () => {
  expect(fmtDuration(42_000)).toBe('42s')
  expect(fmtDuration(252_000)).toBe('4m12s')
  expect(fmtDuration(3_780_000)).toBe('1h03m')
})

test('a request is timed until its background agent has finished', async ($, on) => {
  const { clock, send, notify, stopped, last } = engine($, on)
  await $.session.start(START)

  await send('go', 't1', 'p1')
  await clock.advance(65_000)
  expect(last()).toMatch(/^⏱ 1m05s/)

  await $.session.append(row('response', 'm1', 'started an agent'))
  await $.turn.complete(done('t1'))
  stopped([{ id: 'a1', type: 'subagent' }])
  await clock.advance(10_000)
  expect(last()).toMatch(/^⏱ 1m15s bg/)

  await notify('t2')
  await $.session.append(row('response', 'm2', 'the agent is done'))
  await $.turn.complete(done('t2'))
  stopped()
  await clock.advance(1_000)

  expect(last()).toMatch(/^⏱ last 1m15s/)
  expect(await lineUnder($, 'AssistantMessage', 'm2')).toBe('⏱ 1m15s')
  expect(await lineUnder($, 'AssistantMessage', 'm1')).toBe(undefined)
})

test('background work that ran before the request does not hold it open', async ($, on) => {
  const { clock, send, stopped } = engine($, on)
  await $.session.start(START)
  stopped([{ id: 'dev-server', type: 'shell' }])

  await send('go', 't1')
  await clock.advance(8_000)
  await $.session.append(row('response', 'm1', 'done'))
  await $.turn.complete(done('t1'))
  stopped([{ id: 'dev-server', type: 'shell' }])
  await clock.advance(1_000)

  expect(await lineUnder($, 'AssistantMessage', 'm1')).toBe('⏱ 8s')
})

test('an interrupt with no Stop closes on the fallback, under the prompt', async ($, on) => {
  const { clock, send } = engine($, on)
  await $.session.start(START)

  await send('go', 't1', 'p1')
  await clock.advance(5_000)
  await $.turn.complete(done('t1', 'aborted'))
  await clock.advance(1_000)
  expect(await lineUnder($, 'UserMessage', 'p1')).toBe(undefined)

  await clock.advance(5_000)
  expect(await lineUnder($, 'UserMessage', 'p1')).toBe('⏱ 5s (interrupted)')
})

test('a new prompt while background work runs closes the request as a lower bound', async ($, on) => {
  const { clock, send, stopped, last } = engine($, on)
  await $.session.start(START)

  await send('go', 't1')
  await $.session.append(row('response', 'm1', 'started a workflow'))
  await clock.advance(20_000)
  await $.turn.complete(done('t1'))
  stopped([{ id: 'w1', type: 'workflow' }])
  await clock.advance(40_000)

  await send('next', 't2')
  expect(await lineUnder($, 'AssistantMessage', 'm1')).toBe('⏱ ≥ 1m00s')
  await clock.advance(3_000)
  expect(last()).toMatch(/^⏱ 3s/)
})

test('a hidden delivery does not supersede a request waiting on background work', async ($, on) => {
  const { clock, send, stopped, last } = engine($, on)
  await $.session.start(START)

  await send('go', 't1')
  await $.turn.complete(done('t1'))
  stopped([{ id: 'a1', type: 'subagent' }])
  await $.prompt.submit({ text: 'receipt', origin: { kind: 'unclassified' }, isMeta: true, wait: false })
  await clock.advance(2_000)

  expect(last()).toMatch(/^⏱ 2s bg/)
})

test('VS Code draws a reply under its row uuid with a u in front', async ($, on) => {
  const { clock, send, stopped } = engine($, on)
  await $.session.start(START)

  await send('go', 't1')
  await clock.advance(4_000)
  await $.session.append(row('response', '2dc80100-287d-4503-b9cf-96deca1b8129', 'ok'))
  await $.turn.complete(done('t1'))
  stopped()
  await clock.advance(1_000)

  expect(await lineUnder($, 'AssistantMessage', 'u2dc80100-287d-4503-b9cf-96deca1b8129')).toBe('⏱ 4s')
})

test('VS Code draws a reply it streamed under its API message id', async ($, on) => {
  const { clock, send, stopped } = engine($, on)
  await $.session.start(START)
  const answer = async (turn: string, uuid: string, text: string, seconds: number) => {
    await send('go', turn)
    await clock.advance(seconds * 1_000)
    await $.session.append(row('response', uuid, text))
    await $.turn.complete(done(turn))
    stopped()
    await clock.advance(1_000)
  }

  // Drawn before its request ends, with the same words as an earlier reply, and only after its request ended.
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_1:0', 'Done.')).toBe(undefined)
  await answer('t1', 'm1', 'Done.', 4)
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_1:0', 'Done.')).toBe('⏱ 4s')
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_2:1', 'Done.')).toBe(undefined)
  await answer('t2', 'm2', 'Done.', 7)
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_2:1', 'Done.')).toBe('⏱ 7s')
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_1:0', 'Done.')).toBe('⏱ 4s')
  await answer('t3', 'm3', 'Late.\n', 9)
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_3:0', 'Late.')).toBe('⏱ 9s')
  expect(await lineUnder($, 'AssistantMessage', 'bmsg_4:0', 'Other.')).toBe(undefined)
})

test('a drawn reply is drawn again when its request ends', async ($, on) => {
  const { clock, send, stopped } = engine($, on)
  await $.session.start(START)
  await send('go', 't1')
  const ui = await $.ui.mount({
    plugin: 'usage-status', component: 'AssistantMessage', requestId: 'bmsg_1:0', surface: 'vscode',
    props: { text: 'Hi.', isFirstOfReply: true },
  })
  await clock.advance(3_000)
  await $.session.append(row('response', 'm1', 'Hi.'))
  await $.turn.complete(done('t1'))
  stopped()
  await clock.advance(1_000)
  expect((await ui.find({ type: 'Text', text: /⏱/ }))?.text).toBe('⏱ 3s')
  await ui.unmount()
})

test('a follow-up request waits for the workflow an earlier one started', async ($, on) => {
  const { clock, send, notify, stopped, last } = engine($, on)
  await $.session.start(START)
  const running = [{ id: 'w1', type: 'workflow' }, { id: 'dev-server', type: 'shell' }]
  await send('go', 't1')
  await $.turn.complete(done('t1'))
  stopped(running)
  await clock.advance(20_000)

  await send('and?', 't2')
  await clock.advance(5_000)
  await $.turn.complete(done('t2'))
  stopped(running)
  await clock.advance(10_000)
  expect(last()).toMatch(/^⏱ 15s bg/)

  await notify('t3')
  await clock.advance(5_000)
  expect(last()).toMatch(/^⏱ 20s(?! bg)/)
  await $.turn.complete(done('t3'))
  stopped([{ id: 'dev-server', type: 'shell' }])
  await clock.advance(1_000)
  expect(last()).toMatch(/^⏱ last 20s/)
})

test('work woken by a finished task after its request closed is timed', async ($, on) => {
  const { clock, notify, stopped, last } = engine($, on)
  await $.session.start(START)
  await notify('t1')
  await clock.advance(6_000)
  expect(last()).toMatch(/^⏱ 6s/)
  await $.session.append(row('response', 'm1', 'the tests passed'))
  await $.turn.complete(done('t1'))
  stopped()
  await clock.advance(1_000)
  expect(last()).toMatch(/^⏱ last 6s/)
  expect(await lineUnder($, 'AssistantMessage', 'm1')).toBe('⏱ 6s')
})

test('the last duration is kept when the mod reloads', async ($, on) => {
  const { last } = engine($, on)
  on('state.get', { plugin: 'usage-status', key: 'last' }, () => ({ value: { value: { shape: 'last-v1', value: 12_000 }, version: 1 } }))
  await $.session.start(START)
  expect(last()).toMatch(/^⏱ last 12s/)
})

test('a duration an earlier session stored is drawn', async ($, on) => {
  engine($, on, { 't:old': { ms: 252_000, how: 'done', at: NOW } })
  expect(await lineUnder($, 'AssistantMessage', 'old')).toBe('⏱ 4m12s')
})
