/**
 * The mod's wiring to `$` (mod/register.tsx), in Claude Code's own test kit: `bun run test:mod`.
 * The rules themselves (indicator, grace, verbs) are unit-tested in test/mod-model.test.ts.
 *
 * Each test stands in for the plugin's MCP server (`mcp.call`) and the relay child
 * (`process.spawn`), so nothing here needs a running plugin.
 */
import { expect, mock, test } from 'claude-code/testing'

import type { UiSnapshot } from '../types'
import { MIN_CLAUDE_CODE } from './min-claude-code'
import { PALETTE, senderColor } from './model'

const SNAP: UiSnapshot = {
  v: 1,
  connection: { state: 'connected', detail: null },
  session: { agent: 'bellman', manualName: 'probe', name: 'probe', kind: 'session', scope: { mode: 'none', channelIds: [] } },
  holds: [{ threadId: 't1', title: 'Fix the build' }],
  waiting: { forYou: 2, channel: 0, more: false, top: [] },
  version: '0.38.0',
  staleSince: null,
}
const DOWN: UiSnapshot = { ...SNAP, connection: { state: 'disconnected', detail: 'disconnected (reconnect attempt 3, in 8s)' }, holds: [], waiting: null }
const line = (rev: number, state: UiSnapshot) => JSON.stringify({ ok: true, op: 'watch', rev, state }) + '\n'
const text = (t: string) => ({ content: [{ type: 'text', text: t }], isError: false })

const HINT = { plugin: 'einweave', component: 'PromptHint', surface: 'terminal', props: { isDraft: false, isWorking: false, hint: '? for shortcuts' } } as const
const BAND = { plugin: 'einweave', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} } } as const
const PANE = {
  plugin: 'einweave',
  component: 'Pane',
  requestId: 'einweave',
  viewport: { columns: 160, rows: 40 },
  props: { title: 'einweave', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

/**
 * A pane wide enough that the tab row stays one row with a thread tab open (five fixed tabs since the Sessions tab,
 * 1b-2): the thread tests count the window's rows from a one-row tab line.
 */
const WIDE = 72

type Call = { tool: string; args: Record<string, unknown> }

/**
 * The engine under the mod: `ui_state` answers `polled` at `polledRev` as Claude Code does, in the
 * text block only (its `$.mcp.call` drops structuredContent, measured 2026-10-29); the server
 * connects `connectAfterMs` after the session starts. The relay writes `pushed` (or, per start,
 * `pushes[n]`) and then exits, or stays open with `stayOpen`; other tools answer `answer(tool)`.
 * Every MCP call and relay start is recorded.
 */
function engine(
  on: Parameters<Parameters<typeof test>[1]>[1],
  o: { engineVersion?: string | null; env?: Record<string, string>; now?: number; polled?: UiSnapshot | null; polledRev?: number; connectAfterMs?: number; pushed?: string[]; pushes?: string[][]; stayOpen?: boolean; hang?: boolean; answer?: (c: Call) => unknown } = {},
) {
  const calls: Call[] = []
  const spawns: { env?: Record<string, string> }[] = []
  const toasts: string[] = []
  const clock = mock.clock(on, o.now === undefined ? undefined : { now: o.now })
  // The server connects on its own, connectAfterMs after the session starts; until then a call fails as Claude Code's does.
  let connected = !o.connectAfterMs
  on('session.start', () => {
    if (!connected) void clock.sleep(o.connectAfterMs!).then(() => (connected = true))
    return { cwd: '/work' }
  })
  on('session.end', () => ({ sessionId: 's1' }))
  on('classic.SessionStart', () => ({}))
  // The process environment the mod reads: a terminal with OSC 8 links unless the test names another.
  on('env.get', (_$, e) => ({ value: (o.env ?? { TERM_PROGRAM: 'iTerm.app' })[e.name] }))
  // The engine's version: a current one unless the test names another; null, an engine without the call.
  on('session.version', () => {
    if (o.engineVersion === null) throw new Error('$.session.version is not a function')
    const v = o.engineVersion ?? MIN_CLAUDE_CODE
    return { value: { version: v, base: v, builtAt: '2026-11-01T00:00:00Z' } }
  })
  const registered: string[] = []
  on('command.register', ($, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  // The engine's record of the pane: open, listed, closed.
  const pane = { up: false, opens: 0 }
  on('ui.open', () => {
    pane.up = true
    pane.opens++
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: pane.up ? [{ id: 'einweave', title: 'einweave', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  on('ui.close', () => {
    pane.up = false
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('mcp.connect', async ($, e) => {
    // The plugin's own manifest names the server `einweave`; any other name is not the mod's to connect.
    if (e.server !== 'einweave') return { value: { isConnected: false, reason: 'unlisted', message: `${e.server} is not in this plugin's manifest` } }
    while (!connected) await clock.sleep(100)
    return { value: { isConnected: true, server: 'plugin:einweave:einweave' } }
  })
  on('mcp.call', async ($, e) => {
    calls.push({ tool: e.tool, args: e.args })
    if (!connected) throw new Error(`no connected MCP tool "${e.tool}" on a server named "plugin:einweave:einweave"`)
    if (o.hang) return new Promise<never>(() => {})
    if (e.tool === 'ui_state') return { value: o.polled === null ? { content: [], isError: true } : text(JSON.stringify({ rev: o.polledRev ?? 1, ...(o.polled ?? SNAP) })) }
    return { value: (await o.answer?.({ tool: e.tool, args: e.args })) ?? text(`${e.tool} done`) }
  })
  on('process.spawn', async function* ($, e) {
    spawns.push({ env: e.env })
    for (const l of o.pushes?.[spawns.length - 1] ?? o.pushed ?? []) yield { stream: 'stdout' as const, text: l }
    if (o.stayOpen) await clock.sleep(10 ** 12)
    // A call on $, so its result comes back as { value }.
    return { value: { code: 0, signal: null } } as never
  })
  // The engine's own drawing, which records the hint tail handed on.
  const tails: (string | undefined)[] = []
  on('ui.render', ($, e) => {
    if (e.component === 'PromptHint') tails.push((e.props as { tail?: string }).tail)
    return { type: 'Text', props: {}, children: ['drawn by Claude Code'] }
  })
  return { calls, spawns, toasts, tails, clock, registered, pane }
}

/** What the band says of einweave: its label, then its state line (the counts or what went wrong), as read. */
const said = async (band: { find(q: object): Promise<{ text?: string } | undefined> }) => {
  const state = await band.find({ key: 'state' })
  return state ? `einweave · ${state.text}` : undefined
}

/** The shown tab (board Main): a filled pill, bold. A desktop draws its own button, so it is also not dim. */
const PILL = { backgroundColor: '#e4e4e4', color: '#121212', weight: 'bold' }
const shownPill = (b: { props: object; children?: unknown[] } | undefined) => {
  expect(b?.props).not.toHaveProperty('dimColor')
  expect((b?.children?.[0] as { props?: object } | undefined)?.props).toMatchObject(PILL)
}

/**
 * A styled run as drawn: a record's line is ONE Text whose runs are inline Text children (register.tsx,
 * live check 2026-11-04), so the run carrying a style is found inside it. A plain Text with that one
 * string is found as before.
 */
/** A record's first meta row: the second child of its keyed Box (the title row first). */
async function metaRow(ui: { find: (q: any) => Promise<unknown> }, id: string): Promise<any> {
  return ((await ui.find({ key: `rec:${id}` })) as any)?.children?.[1]
}

/**
 * A prose block's text, its rows joined, and its first row's Text props: the shell wraps free text into rows
 * of its own (so the window knows its height), each row one Text.
 */
async function proseOf(ui: { find: (q: any) => Promise<unknown> }, key: string): Promise<{ text: string; props: Record<string, unknown> } | undefined> {
  const box = (await ui.find({ key: `prose:${key}` })) as { children?: { children?: { type?: string; props?: Record<string, unknown>; children?: unknown[] }[] }[] } | undefined
  if (!box) return undefined
  const texts = (box.children ?? []).flatMap(row => (row.children ?? []).filter(c => c.type === 'Text'))
  return { text: texts.map(t => String(t.children?.[0] ?? '')).join(' ').trim(), props: texts[0]?.props ?? {} }
}

async function findRun(ui: { findAll: (q: { type: 'Text' }) => Promise<unknown[]>; find: (q: any) => Promise<unknown> }, text: any): Promise<any> {
  const walk = (n: any): any => {
    if (!n || typeof n !== 'object') return undefined
    if (n.type === 'Text' && Array.isArray(n.children) && n.children.length === 1 && n.children[0] === text) return n
    for (const c of n.children ?? []) {
      const r = walk(c)
      if (r) return r
    }
    return undefined
  }
  if (typeof text === 'string') {
    for (const t of await ui.findAll({ type: 'Text' })) {
      const r = walk(t)
      if (r) return r
    }
  }
  // Not one run of a line: the kit's own match (a matcher, a whole Text).
  return ui.find({ type: 'Text', text })
}

const start = async ($: Parameters<Parameters<typeof test>[1]>[0], clock: { settle(): Promise<void> }) => {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await clock.settle()
}

test('the hint tail shows the first snapshot, then what the relay pushes', async ($, on) => {
  const { clock } = engine(on, { pushed: [line(2, { ...SNAP, holds: [...SNAP.holds, { threadId: 't2', title: null }] })] })
  await start($, clock)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · holds 2 · 2 for you')
  await ui.unmount()
})

test('the band is always there: what waits, dim, and Show / Hide for the pane (no hotkey); the hint line no longer says it', async ($, on) => {
  const { pane, tails, clock } = engine(on)
  await start($, clock)
  const band = await $.ui.mount(BAND)
  expect(await said(band)).toBe('einweave · holds 1 · 2 for you')
  // The canvas (boards Main, Indicator): the label bold in the brand colour, what is aimed at you amber.
  expect(await findRun(band, 'einweave')).toMatchObject({ props: { color: '#4cc3ad', weight: 'bold' } })
  expect(await findRun(band, '2 for you')).toMatchObject({ props: { color: '#e8b04a' } })
  expect(await band.find({ key: 'connect' })).toBeUndefined()
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Show pane ]', dimColor: true } })
  // A bare letter in an empty composer presses a band Button that has a hotkey.
  expect((await band.find({ key: 'pane' }))?.props.hotkey).toBeUndefined()
  await band.press({ key: 'pane' })
  await clock.settle()
  expect(pane).toMatchObject({ up: true, opens: 1 })
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Hide pane ]', dimColor: true } })
  await band.press({ key: 'pane' })
  await clock.settle()
  expect(pane).toMatchObject({ up: false, opens: 1 })
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Show pane ]', dimColor: true } })
  await band.unmount()
  const hint = await $.ui.mount(HINT)
  expect(tails).toEqual([undefined])
  await hint.unmount()
})

test('/einweave toggles the pane as the band does; closed any other way (its ×), the band says Show again', async ($, on) => {
  const { pane, clock } = engine(on)
  await start($, clock)
  await $.command.run({ command: 'einweave', args: '' })
  expect(pane).toMatchObject({ up: true, opens: 1 })
  const band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Hide pane ]', dimColor: true } })
  await $.command.run({ command: 'einweave', args: '' })
  expect(pane).toMatchObject({ up: false, opens: 1 })
  await $.command.run({ command: 'einweave', args: '' })
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Hide pane ]', dimColor: true } })
  // Closed by its × (the engine's record changes; a test cannot press the engine's mark): the band follows the record.
  pane.up = false
  await band.redraw()
  expect(await band.find({ key: 'pane' })).toMatchObject({ props: { label: '[ Show pane ]', dimColor: true } })
  await band.unmount()
})

/** A file system for the mod's $.fs: what is written is read back, each write a newer mtime. */
const disk = (on: Parameters<Parameters<typeof test>[1]>[1], files: Record<string, string> = {}) => {
  let mtime = 1
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.stat', (_$, e) => {
    if (!(e.path in files)) throw new Error(`ENOENT ${e.path}`)
    return { value: { kind: 'file', size: files[e.path]!.length, mtimeMs: mtime, isLink: false } }
  })
  on('fs.read', (_$, e) => ({ value: files[e.path]! }))
  on('fs.write', (_$, e) => {
    files[e.path] = e.text
    mtime++
    return { value: undefined }
  })
  return files
}

test('the pane\'s key: the hint names the chord bound to pane:next (else ctrl+x tab); /einweave bind asks, writes it, keeps the rest; unbind takes it out', async ($, on) => {
  const path = '/home/me/.claude/keybindings.json'
  const files = disk(on, { [path]: JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'shift+enter': 'chat:newline' } }] }) })
  let answer = 'Leave it'
  const asked: string[] = []
  on('tool.call', ($, e) => {
    const q = (e as { questions: { question: string }[] }).questions[0]!.question
    asked.push(q)
    return { result: { answers: { [q]: answer } } }
  })
  const { clock } = engine(on, { env: { TERM_PROGRAM: 'iTerm.app', HOME: '/home/me' } })
  await start($, clock)
  await $.command.run({ command: 'einweave', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { label: 'ctrl+x tab: keys', action: 'pane:next', dimColor: true } })
  // Asked, and left: nothing written.
  const before = files[path]
  expect((await $.command.run({ command: 'einweave', args: 'bind' })).text).toBe('Nothing changed.')
  expect(asked[0]).toBe(`Bind ctrl+x p to put the keyboard in the einweave pane? It is saved in ${path}.`)
  expect(files[path]).toBe(before)
  answer = 'Bind it'
  expect((await $.command.run({ command: 'einweave', args: 'bind' })).text).toMatch(/^Bound: ctrl\+x p puts the keyboard in the pane from an empty prompt, on every tab; Esc hands it back\./)
  expect(JSON.parse(files[path]!).bindings).toEqual([{ context: 'Chat', bindings: { 'shift+enter': 'chat:newline', 'ctrl+x p': 'pane:next' } }])
  await ui.redraw()
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { label: 'ctrl+x p: keys' } })
  // Another key replaces it; a default of Claude Code's is refused unasked.
  const n = asked.length
  expect((await $.command.run({ command: 'einweave', args: 'bind ctrl+r' })).text).toMatch(/^ctrl\+r is already history:search/)
  expect(asked.length).toBe(n)
  await $.command.run({ command: 'einweave', args: 'bind ctrl+x e' })
  expect(asked.at(-1)).toMatch(/^Bind ctrl\+x e .* \(instead of ctrl\+x p\)\?/)
  await ui.redraw()
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { label: 'ctrl+x e: keys' } })
  answer = 'Remove it'
  expect((await $.command.run({ command: 'einweave', args: 'unbind' })).text).toMatch(/^Unbound/)
  expect(JSON.parse(files[path]!).bindings).toEqual([{ context: 'Chat', bindings: { 'shift+enter': 'chat:newline' } }])
  await ui.redraw()
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { label: 'ctrl+x tab: keys' } })
  // A press of it (the chord, or a click) opens the pane with the keyboard.
  await ui.press({ key: 'rest' })
  await ui.unmount()
})

test('the pane\'s key lives where CLAUDE_CONFIG_DIR says; no file there, bind makes one', async ($, on) => {
  const files = disk(on)
  on('tool.call', ($, e) => ({ result: { answers: { [(e as { questions: { question: string }[] }).questions[0]!.question]: 'Bind it' } } }))
  const { clock } = engine(on, { env: { TERM_PROGRAM: 'iTerm.app', HOME: '/home/me', CLAUDE_CONFIG_DIR: '/cfg/' } })
  await start($, clock)
  await $.command.run({ command: 'einweave', args: 'bind' })
  expect(Object.keys(files)).toEqual(['/cfg/keybindings.json'])
  expect(JSON.parse(files['/cfg/keybindings.json']!).bindings).toEqual([{ context: 'Chat', bindings: { 'ctrl+x p': 'pane:next' } }])
})

test('a relay started against an older plugin, which refuses watch, leaves the poll in charge', async ($, on) => {
  const { calls, clock } = engine(on, { pushed: [JSON.stringify({ ok: false, error: 'bad request' }) + '\n'] })
  await start($, clock)
  const before = calls.filter(c => c.tool === 'ui_state').length
  await clock.advance(60_000)
  expect(calls.filter(c => c.tool === 'ui_state').length).toBe(before + 1)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · holds 1 · 2 for you')
  await ui.unmount()
})

test('a drop shows in the band only after 10 s, with Connect; the hint says reconnecting meanwhile', async ($, on) => {
  const { calls, clock } = engine(on, { polled: DOWN })
  await start($, clock)
  let band = await $.ui.mount(BAND)
  expect(await findRun(band, /disconnected/)).toBeUndefined()
  await band.unmount()
  const hint = await $.ui.mount(BAND)
  expect(await said(hint)).toBe('einweave · ↻ reconnecting')
  await hint.unmount()
  // Drawn once and left on screen: the band appears when the grace period ends, with no other change.
  band = await $.ui.mount(BAND)
  await clock.advance(10_100)
  expect(await said(band)).toBe('einweave · ○ disconnected · messages are not arriving')
  expect(await findRun(band, /disconnected/)).toMatchObject({ props: { color: '#f07a7a' } })
  await band.press({ key: 'connect' })
  expect(calls.some(c => c.tool === 'connect')).toBe(true)
  await band.unmount()
})

test('the band yields to a survey', async ($, on) => {
  const { clock } = engine(on, { polled: DOWN })
  await start($, clock)
  await clock.advance(10_100)
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, hasSurvey: true } })
  expect(await findRun(band, /drawn by Claude Code/)).toBeDefined()
  await band.unmount()
})

test('/einweave is registered even while the plugin\'s server does not answer (a reload)', async ($, on) => {
  const { registered, clock } = engine(on, { hang: true })
  await start($, clock)
  expect(registered).toEqual(['einweave'])
})

test('/einweave status prints the summary; status full the JSON as it came', async ($, on) => {
  const json = JSON.stringify({ websocket: 'connected', agent: 'bellman', holds: [], version: '0.37.1', configured: true })
  const { clock } = engine(on, { answer: c => (c.tool === 'status' ? text(json) : undefined) })
  await start($, clock)
  expect((await $.command.run({ command: 'einweave', args: 'status' })).text).toBe('connected · agent bellman\nholds 0 · 2 for you (/einweave:take)\nplugin 0.37.1')
  expect((await $.command.run({ command: 'einweave', args: 'status full' })).text).toBe(json)
})

test('/einweave verbs call the plugin\'s own tools and print their answer', async ($, on) => {
  const { calls, clock } = engine(on, { answer: c => text(`${c.tool} ${JSON.stringify(c.args)}`) })
  await start($, clock)
  expect((await $.command.run({ command: 'einweave', args: 'release 2' })).text).toBe('release {"ref":"2"}')
  expect((await $.command.run({ command: 'einweave', args: 'rename review bot' })).text).toBe('rename_session {"name":"review bot"}')
  expect((await $.command.run({ command: 'einweave', args: 'handover 1 review' })).text).toBe('handover {"ref":"1","to":"review"}')
  expect(calls.filter(c => c.tool !== 'ui_state').map(c => c.tool)).toEqual(['release', 'rename_session', 'handover'])
  expect((await $.command.run({ command: 'einweave', args: 'bogus' })).text).toContain('Unknown: bogus')
})

test('connect into standby asks first, and takes the lock only on yes', async ($, on) => {
  const STANDBY: UiSnapshot = { ...SNAP, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  const { calls, clock } = engine(on, { polled: STANDBY })
  on('tool.call', ($, e) => ({ result: { answers: { [(e as { questions: { question: string }[] }).questions[0]!.question]: 'Take it over' } } }))
  await start($, clock)
  await $.command.run({ command: 'einweave', args: 'connect' })
  expect(calls.filter(c => c.tool === 'connect').map(c => c.args)).toEqual([{}, { takeover: 'lock' }])
})

test('a takeover that answers "connecting" waits and reports the settled state, not "connecting"', async ($, on) => {
  const STANDBY: UiSnapshot = { ...SNAP, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  // The lock is taken; the socket signs in two reads later.
  let reads = 0
  let taken = false
  const o = {
    get polled() {
      return !taken ? STANDBY : ++reads > 2 ? SNAP : DOWN
    },
    answer: (c: Call) => {
      if (c.args.takeover) taken = true
      return text('connecting')
    },
  }
  const { clock } = engine(on, o)
  on('tool.call', ($, e) => ({ result: { answers: { [(e as { questions: { question: string }[] }).questions[0]!.question]: 'Take it over' } } }))
  await start($, clock)
  const run = $.command.run({ command: 'einweave', args: 'connect' })
  await clock.advance(2_000)
  expect((await run).text).toBe('connected · holds 1 · 2 for you')
})

test('a connect that never signs in says so after 10 s instead of hanging', async ($, on) => {
  const { clock } = engine(on, { polled: DOWN, answer: () => text('connecting') })
  await start($, clock)
  const run = $.command.run({ command: 'einweave', args: 'connect' })
  await clock.advance(11_000)
  expect((await run).text).toContain('still connecting')
})

test('a window another one took over says so at once, and its band takes it back without asking', async ($, on) => {
  const GONE: UiSnapshot = { ...SNAP, connection: { state: 'superseded', detail: 'disconnected — another window took over' }, holds: [], waiting: null }
  const { calls, clock } = engine(on, { polled: GONE })
  await start($, clock)
  const hint = await $.ui.mount(BAND)
  expect(await said(hint)).toBe('einweave · ○ moved to another window · messages arrive there')
  await hint.unmount()
  const band = await $.ui.mount(BAND)
  expect(await findRun(band, /moved to another window/)).toMatchObject({ props: { color: '#f07a7a' } })
  // A bare digit in an empty composer presses a band Button that has a hotkey: this one must not have one.
  expect((await band.find({ type: 'Button', key: 'take-back' }))?.props.hotkey).toBeUndefined()
  // The name is the status light: dim while not connected.
  expect(await findRun(band, 'einweave')).toMatchObject({ props: { dimColor: true, weight: 'bold' } })
  expect((await findRun(band, 'einweave'))?.props).not.toHaveProperty('color')
  // Plain, brackets and all in the brand: the pointer's inversion is one colour (Jörgen 2026-10-31).
  expect(await band.find({ type: 'Button', key: 'take-back' })).toMatchObject({ props: { plain: true }, children: [{ type: 'Text', props: { color: PALETTE.brand, weight: 'bold' }, children: ['[ Take it back ]'] }] })
  await band.press({ key: 'take-back' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'connect').map(c => c.args)).toEqual([{ takeover: 'lock' }])
})

test('a band never connected (idle) offers Connect, bold brand like the header\'s', async ($, on) => {
  const IDLE: UiSnapshot = { ...SNAP, connection: { state: 'idle', detail: null }, holds: [], waiting: null }
  const { calls, clock } = engine(on, { polled: IDLE })
  await start($, clock)
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'connect' })).toMatchObject({ props: { plain: true }, children: [{ type: 'Text', props: { color: PALETTE.brand, weight: 'bold' }, children: ['[ Connect ]'] }] })
  await band.press({ key: 'connect' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'connect').map(c => c.args)).toEqual([{}])
  await band.unmount()
})

test('a band in standby offers Connect (it asks before taking over)', async ($, on) => {
  const STANDBY: UiSnapshot = { ...SNAP, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  const { clock } = engine(on, { polled: STANDBY })
  await start($, clock)
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'connect' })).toBeDefined()
  await band.unmount()
})

test('a band still reconnecting offers no Connect: it is already retrying', async ($, on) => {
  const { clock } = engine(on, { polled: DOWN })
  await start($, clock)
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Button', key: 'connect' })).toBeUndefined()
  await band.unmount()
})

test('the pane keeps a column free each side, its rules fitting inside it', async ($, on) => {
  const { clock } = engine(on)
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'pane' })).toMatchObject({ props: { paddingX: 1 } })
  // A blank row between the name and the tabs (Jörgen 2026-11-03).
  expect(await ui.find({ key: 'gap:tabs' })).toMatchObject({ props: { height: 1 } })
  expect((await findRun(ui, /^─+$/))?.text).toBe('─'.repeat(PANE.props.bodyColumns - 2))
  await ui.unmount()
})

test('connect into standby, the question blocked by a hook: no takeover, and it says why', async ($, on) => {
  const STANDBY: UiSnapshot = { ...SNAP, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  const { calls, clock } = engine(on, { polled: STANDBY })
  on('tool.call', () => ({ deny: HOOK_SAID_NO }))
  await start($, clock)
  expect((await $.command.run({ command: 'einweave', args: 'connect' })).text).toBe('Not taken over: the question was blocked here (Question(s) without a recommendation: Plugin).')
  expect(calls.filter(c => c.tool === 'connect').map(c => c.args)).toEqual([{}])
})

test('connect into standby, declined: no takeover', async ($, on) => {
  const STANDBY: UiSnapshot = { ...SNAP, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  const { calls, clock } = engine(on, { polled: STANDBY })
  on('tool.call', ($, e) => ({ result: { answers: { [(e as { questions: { question: string }[] }).questions[0]!.question]: 'Leave it' } } }))
  await start($, clock)
  await $.command.run({ command: 'einweave', args: 'connect' })
  expect(calls.filter(c => c.tool === 'connect').map(c => c.args)).toEqual([{}])
})

test('the Held tab lists held threads, the Session tab has the name field; Release calls release with the thread id', async ($, on) => {
  const { calls, toasts, clock } = engine(on)
  await start($, clock)
  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'tab:held' })
    expect(await ui.find({ key: 'open:t1' })).toMatchObject(surface === 'terminal' ? { type: 'Button', props: { label: 'Fix the build' } } : { type: 'Markdown', props: { text: '[Fix the build](https://einweave.invalid/t1)' } })
    await ui.press({ key: 'tab:session' })
    expect(await ui.find({ key: 'label' })).toBeDefined()
    await ui.unmount()
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'release:t1' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'release')).toEqual([{ tool: 'release', args: { ref: 't1' } }])
  expect(toasts).toEqual(['release done'])
  await ui.unmount()
})

// Red: drop the channel title → no '#dev'; unseenByModel from anywhere else (or 0 shown) → no '3 new'; picker unsorted →
// offline first; handover args wrong → calls differ; the old typed hint kept → found.
test('board Held: rows as the Inbox (#channel Title, N new · last @x · age), Release and Hand over; the picker lists the online windows and hands over', async ($, on) => {
  const NOW = Date.parse('2026-11-03T12:00:00.000Z')
  const HELD: UiSnapshot = {
    ...SNAP,
    holds: [
      { threadId: 't1', title: 'Fix the build', channel: 'dev', quietSince: '2026-11-03T11:50:00.000Z', unseenByModel: 3, lastBy: '@kevin' },
      { threadId: 't2', title: 'Old one', channel: 'ops', quietSince: '2026-11-03T09:00:00.000Z', unseenByModel: 0, lastBy: null },
      { threadId: 't3', title: null },
    ],
    sessions: [
      { id: 's3', name: 'parked one', online: false },
      { id: 's2', name: 'live one', online: true },
    ],
  }
  const { calls, toasts, clock } = engine(on, { polled: HELD, now: NOW })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  expect(await ui.find({ key: 'open:t1' })).toMatchObject({ type: 'Button', props: { label: 'Fix the build' } })
  expect(await findRun(ui, '#dev')).toMatchObject({ props: { color: PALETTE.brand } })
  expect(await findRun(ui, '3 new')).toMatchObject({ props: { color: PALETTE.brand } })
  expect(await ui.find({ type: 'Text', text: 'last @kevin' })).toBeDefined()
  expect(await findRun(ui, '10 min')).toBeDefined()
  // Quiet three hours: the age amber; nothing unseen: no "0 new".
  expect(await findRun(ui, '3 h')).toMatchObject({ props: { color: PALETTE.amber } })
  expect(await findRun(ui, '0 new')).toBeUndefined()
  // Not in the server's list yet: its id, no meta.
  expect(await ui.find({ key: 'open:t3' })).toMatchObject({ props: { label: 't3' } })
  expect(await ui.find({ type: 'Text', text: /Hand one over/ })).toBeUndefined()

  await ui.press({ key: 'handover:t1' })
  const picks = async () => (await ui.findAll({ type: 'Button' })).map(b => b.key).filter((k): k is string => !!k && k.startsWith('pick'))
  // Option B (Jörgen 2026-11-05): online windows only, the offline ones counted under the edge; then New window and Cancel.
  expect(await picks()).toEqual(['pick:t1:s2', 'pick-new:t1', 'pick-cancel:t1'])
  expect(await findRun(ui, '1 offline not shown')).toBeDefined()
  expect(await findRun(ui, '╭ ')).toBeDefined()
  expect(await ui.find({ key: 'pick-new:t1' })).toMatchObject({ props: { label: 'New window' } })
  await ui.press({ key: 'pick:t1:s2' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'handover')).toEqual([{ tool: 'handover', args: { ref: 't1', to: 's2' } }])
  expect(toasts.at(-1)).toBe('handover done')
  // Picked: the picker closes.
  expect(await ui.find({ key: 'pick:t1:s2' })).toBeUndefined()
  // Cancel closes it too; Hand over again toggles it.
  await ui.press({ key: 'handover:t1' })
  await ui.press({ key: 'pick-cancel:t1' })
  expect(await ui.find({ key: 'pick:t1:s2' })).toBeUndefined()
  await ui.unmount()
})

// Red: no fallback copy → copied empty; the "no other session" line missing → not found.
test('board Held: with no other session the picker says so and New window copies the command that takes it there', async ($, on) => {
  const { clock } = engine(on, { polled: { ...SNAP, holds: [{ threadId: 't1', title: 'Fix the build', channel: 'dev', quietSince: null, unseenByModel: 0, lastBy: null }], sessions: [] } })
  const copied: string[] = []
  on('ui.copy', ($, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'handover:t1' })
  expect(await ui.find({ type: 'Text', text: 'No other session of @bellman · start one' })).toBeDefined()
  // No offline session either: no fold row.
  expect(await ui.find({ key: 'pick-offline:t1' })).toBeUndefined()
  await ui.press({ key: 'pick-new:t1' })
  await clock.settle()
  expect(copied).toEqual(['claude "/einweave:take t1"'])
  expect(await ui.find({ key: 'pick-new:t1' })).toBeUndefined()
  await ui.unmount()
})

test('on mobile, which has no fields, the pane shows the name and scope as text', async ($, on) => {
  const { clock } = engine(on)
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
  await ui.press({ key: 'tab:session' })
  expect(await ui.find({ key: 'row:label' })).toMatchObject({ text: expect.stringMatching(/^Session\s*probe$/) })
  expect(await ui.find({ key: 'row:scope' })).toMatchObject({ text: expect.stringMatching(/^Scope\s*none · only threads this session holds$/) })
  await ui.unmount()
})

/** The Scope picker (option A, 2026-12-29): the server knows two of the scope's channels; one is no longer the agent's. */
const SCOPED: UiSnapshot = { ...SNAP, session: { ...SNAP.session, scope: { mode: 'channels', channelIds: ['c-gen', 'c-gone'], channelNames: ['general', 'old-room'] } } }
const CHANNELS_ANSWER = text(JSON.stringify({ agent: 'bellman', channels: [
  { id: 'c-gen', name: 'general', role: 'member', following: true },
  { id: 'c-vac', name: 'Space/vacanz web', role: 'member', following: true },
] }))
const TALL = { ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 60 } } }
const scopeRows = async (ui: { findAll(q: object): Promise<{ key?: string; props?: object }[]> }) =>
  (await ui.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('scope-')).map(b => (b.props as { label: string }).label)

// Red: send per tick → a scope call before Save; send names → 'Space/vacanz web' splits in two; drop the unlisted
// channel → c-gone is lost by a Save that never showed it.
test('the Scope picker ticks several channels and sends them once, by id, on Save', async ($, on) => {
  const { calls, toasts, clock } = engine(on, { polled: SCOPED, answer: ({ tool }) => (tool === 'ui_channels' ? CHANNELS_ANSWER : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  expect(await scopeRows(ui)).toEqual([])
  await ui.press({ key: 'scope' })
  await clock.settle()
  expect(await scopeRows(ui)).toEqual(['( ) None · only threads it holds', '( ) Every channel · later ones too', '[x] #general', '[ ] #Space/vacanz web', '[x] #old-room', 'Save', 'Cancel'])
  expect(await findRun(ui, 'no changes')).toBeDefined()
  await ui.press({ key: 'scope-ch:c-vac' })
  await ui.press({ key: 'scope-ch:c-gen' })
  await clock.settle()
  expect(await findRun(ui, 'not saved yet')).toMatchObject({ props: { color: PALETTE.amber } })
  expect(calls.filter(c => c.tool === 'scope')).toEqual([])
  await ui.press({ key: 'scope-save' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'scope')).toEqual([{ tool: 'scope', args: { channels: 'c-gone c-vac' } }])
  expect(toasts.at(-1)).toBe('Scope: #old-room #Space/vacanz web')
  expect(await scopeRows(ui)).toEqual([])
  await ui.unmount()
})

// Red: Cancel sends or keeps the draft; an unchanged Save sends; a tab switch leaves the picker (and its ticks) open.
test('the Scope picker sends nothing on Cancel, on an unchanged Save, or when the tab changes', async ($, on) => {
  const { calls, clock } = engine(on, { polled: SCOPED, answer: ({ tool }) => (tool === 'ui_channels' ? CHANNELS_ANSWER : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  await ui.press({ key: 'scope' })
  await ui.press({ key: 'scope-all' })
  await ui.press({ key: 'scope-cancel' })
  await ui.press({ key: 'scope' })
  await clock.settle()
  expect((await scopeRows(ui))[1]).toBe('( ) Every channel · later ones too')
  await ui.press({ key: 'scope-save' })
  await clock.settle()
  expect(await scopeRows(ui)).toEqual([])
  await ui.press({ key: 'scope' })
  await ui.press({ key: 'scope-none' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'tab:session' })
  await clock.settle()
  expect(await scopeRows(ui)).toEqual([])
  expect(calls.filter(c => c.tool === 'scope')).toEqual([])
  await ui.unmount()
})

// "Save as default" (2026-12-29): what the repo's next conversations start with. Red: post without the scope call →
// this window keeps the old scope; close on a refusal → a default that was not saved looks saved; offer it without a
// server that keeps one → a button that cannot work.
test('Save as default sets this session and saves the repo default; a refusal says which half took and keeps the box', async ($, on) => {
  const posted: { url: string; body: unknown }[] = []
  const scopes: unknown[] = []
  let refuse = false
  on('http.fetch', (_$, e) => {
    if (e.url.endsWith('/tool/scope')) {
      scopes.push(JSON.parse(String(e.init?.body)))
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(text('Scope set.')) } }
    }
    if (!e.url.endsWith('/scope-default')) return { value: { status: 404, ok: false, headers: {}, text: '{"error":"not found"}' } }
    posted.push({ url: e.url, body: JSON.parse(String(e.init?.body)) })
    return { value: refuse ? { status: 409, ok: false, headers: {}, text: '{"error":"from a newer einweave plugin"}' } : { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  const polled = { ...SCOPED, modSocket: '/tmp/ew/m1.sock', scopeDefault: { folder: 'bridge', scope: null } }
  const { toasts, clock } = engine(on, { polled, answer: ({ tool }) => (tool === 'ui_channels' ? CHANNELS_ANSWER : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  await ui.press({ key: 'scope' })
  await clock.settle()
  expect((await scopeRows(ui)).slice(-3)).toEqual(['Save', 'Save as default', 'Cancel'])
  expect(await findRun(ui, 'no default for bridge')).toBeDefined()
  // Unchanged: nothing to set here, the default is still saved.
  await ui.press({ key: 'scope-default' })
  await clock.settle()
  expect(scopes).toEqual([])
  expect(posted).toEqual([{ url: 'http://einweave/scope-default', body: { mode: 'channels', channelIds: ['c-gen', 'c-gone'] } }])
  expect(toasts.at(-1)).toBe('Scope: #general #old-room · default for bridge')
  expect(await scopeRows(ui)).toEqual([])
  refuse = true
  await ui.press({ key: 'scope' })
  await ui.press({ key: 'scope-none' })
  await ui.press({ key: 'scope-default' })
  await clock.settle()
  expect(scopes).toEqual([{ channels: 'none' }])
  expect(posted.at(-1)!.body).toEqual({ mode: 'none', channelIds: [] })
  expect(toasts.at(-1)).toBe('Scope set, but not as the default: from a newer einweave plugin')
  expect((await scopeRows(ui)).length).toBeGreaterThan(0)
  await ui.unmount()
})

// Red: close before the answer is read → the ticks are gone and the person picks them again.
test('a refused scope says why and keeps the ticks', async ($, on) => {
  const { toasts, clock } = engine(on, {
    polled: SCOPED,
    answer: ({ tool }) => (tool === 'ui_channels' ? CHANNELS_ANSWER : tool === 'scope' ? { ...text('einweave API error 503: try again'), isError: true } : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'vscode' })
  await ui.press({ key: 'tab:session' })
  await ui.press({ key: 'scope' })
  await ui.press({ key: 'scope-ch:c-gen' })
  await ui.press({ key: 'scope-ch:c-gone' })
  await clock.settle()
  // The last channel unticked is None.
  expect((await scopeRows(ui))[0]).toBe('(•) None · only threads it holds')
  await ui.press({ key: 'scope-save' })
  await clock.settle()
  expect(toasts.at(-1)).toBe('einweave API error 503: try again')
  expect((await scopeRows(ui))[0]).toBe('(•) None · only threads it holds')
  await ui.unmount()
})

test('a window that does not hold the session shows its name, with no field to rename it from', async ($, on) => {
  const GONE: UiSnapshot = { ...SNAP, connection: { state: 'superseded', detail: null }, holds: [], waiting: null }
  const { clock } = engine(on, { polled: GONE })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  expect(await ui.find({ type: 'Input' })).toBeUndefined()
  expect(await ui.find({ key: 'row:label' })).toMatchObject({ text: expect.stringMatching(/^Session\s*probe$/) })
  // Connect looks like the header's: plain, bold brand brackets.
  expect(await ui.find({ type: 'Button', key: 'connect-s' })).toMatchObject({ props: { plain: true }, children: [{ type: 'Text', props: { color: PALETTE.brand, weight: 'bold' }, children: ['[ Connect ]'] }] })
  await ui.unmount()
})

// RFC-039 D1/D8. Red: the field prefilled with the resolved name, or an unchanged Enter sent → the session would
// stop following its window; the placeholder not the resolved name → the person cannot see what it is called.
test('the Session field holds the manual name only: the resolved name is its placeholder, and an unchanged Enter sends nothing', async ($, on) => {
  const FOLLOWS: UiSnapshot = { ...SNAP, session: { ...SNAP.session, manualName: null, name: 'bridge · main' } }
  const { calls, clock } = engine(on, { polled: FOLLOWS })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  expect(await ui.find({ key: 'label' })).toMatchObject({ type: 'Input', props: { value: '', placeholder: 'bridge · main' } })
  await ui.input({ key: 'label', text: '' })
  await ui.input({ key: 'label', text: '  ' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'rename_session')).toEqual([])
  await ui.input({ key: 'label', text: 'review bot' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'rename_session')).toEqual([{ tool: 'rename_session', args: { name: 'review bot' } }])
  await ui.unmount()
  // Where it cannot be edited (mobile), the row shows the resolved name.
  const m = await $.ui.mount({ ...PANE, surface: 'mobile' })
  await m.press({ key: 'tab:session' })
  expect(await m.find({ key: 'row:label' })).toMatchObject({ text: expect.stringMatching(/^Session\s*bridge · main$/) })
  await m.unmount()
})

test('no plugin answer: the tail says so instead of claiming a state', async ($, on) => {
  const { clock } = engine(on, { polled: null })
  await start($, clock)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · not answering')
  await ui.unmount()
})

test('after /clear (state back at its default) the snapshot is read again', async ($, on) => {
  const { calls, clock } = engine(on)
  // No session.start: /clear does not run it; the state starts at its default, as /clear leaves it.
  await $.classic.SessionStart({ source: 'clear' } as never)
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_state').length).toBe(1)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · holds 1 · 2 for you')
  await ui.unmount()
})

test('after /clear where classic hooks do not run, session.end reads it a second later', async ($, on) => {
  const { calls, clock } = engine(on)
  await $.session.end({ reason: 'clear' } as never)
  expect(calls.filter(c => c.tool === 'ui_state').length).toBe(0)
  await clock.advance(1_000)
  expect(calls.filter(c => c.tool === 'ui_state').length).toBe(1)
})

test('while the relay is live, the minute poll does not run', async ($, on) => {
  const { calls, clock } = engine(on, { pushed: [line(2, SNAP)], stayOpen: true })
  await start($, clock)
  const before = calls.filter(c => c.tool === 'ui_state').length
  await clock.advance(120_000)
  expect(calls.filter(c => c.tool === 'ui_state').length).toBe(before)
})

test('a restarted plugin counts from rev 1 again: its relay is believed over a higher polled rev', async ($, on) => {
  const { clock } = engine(on, { polledRev: 40, pushed: [line(1, { ...SNAP, holds: [] })] })
  await start($, clock)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · holds 0 · 2 for you')
  await ui.unmount()
})

test('at startup the first read waits for the plugin\'s server instead of saying "not answering"', async ($, on) => {
  const { clock } = engine(on, { connectAfterMs: 3_000 })
  await start($, clock)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · starting')
  await ui.unmount()
  await clock.advance(3_000)
  const after = await $.ui.mount(BAND)
  expect(await said(after)).toBe('einweave · holds 1 · 2 for you')
  await after.unmount()
})

test('a relay that found no socket yet (startup) tries again after 2 s, not 10', async ($, on) => {
  const NO_SOCKET = JSON.stringify({ ok: false, error: 'no control socket' }) + '\n'
  const { spawns, clock } = engine(on, { polled: null, pushes: [[NO_SOCKET], [line(1, SNAP)]] })
  await start($, clock)
  expect(spawns.length).toBe(1)
  await clock.advance(2_000)
  expect(spawns.length).toBe(2)
  const ui = await $.ui.mount(BAND)
  expect(await said(ui)).toBe('einweave · holds 1 · 2 for you')
  await ui.unmount()
})

test('the relay is started with CLAUDE_PID blanked: one inherited from an outer Claude names that session\'s socket', async ($, on) => {
  const { spawns, clock } = engine(on)
  await start($, clock)
  expect(spawns[0]?.env).toEqual({ CLAUDE_PID: '' })
})

const T_OLD = '01990000-0000-7000-8000-0000000000a1'
const T_NEW = '01990000-0000-7000-8000-0000000000a2'
const T_CH = '01990000-0000-7000-8000-0000000000a3'
const WAITING: UiSnapshot = {
  ...SNAP,
  waiting: {
    // Exact, all pages: more than the rows the snapshot carries.
    forYou: 25,
    channel: 4,
    more: true,
    // Snapshot order (toWaiting sorted it): For you newest first, then Open quiet longest first.
    top: [
      { threadId: T_NEW, title: 'Newer ask', channel: 'ops', why: 'addressed', hold: 'unheld', quietSince: '2026-10-30T09:50:00.000Z' },
      { threadId: T_OLD, title: 'Older ask', channel: 'ops', why: 'participant', hold: 'parked', quietSince: '2026-10-30T08:00:00.000Z' },
      { threadId: T_CH, title: 'Demo notes', channel: 'general', why: 'channel', hold: 'unheld', quietSince: '2026-10-30T07:00:00.000Z' },
    ],
  },
}

test('the Inbox is the default tab: For you, then Unowned, each with how long it has been quiet; the tab and each heading count all that waits, not the rows drawn', async ($, on) => {
  // 10:00: Older ask quiet 2 h (stale), Newer ask 10 min.
  const { clock } = engine(on, { polled: WAITING, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'tab:inbox' })).toMatchObject({ props: { label: 'Inbox 29' } })
  shownPill(await ui.find({ key: 'tab:inbox' }))
  for (const k of ['tab:held', 'tab:channels', 'tab:session']) expect(await ui.find({ key: k })).toMatchObject({ props: { dimColor: true } })
  // The pane's own name, as the canvas draws it.
  expect(await findRun(ui, 'einweave')).toMatchObject({ props: { color: '#4cc3ad', weight: 'bold' } })
  const keys = (await ui.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('open:'))
  expect(keys).toEqual([`open:${T_NEW}`, `open:${T_OLD}`, `open:${T_CH}`])
  // Each heading says how many wait in it (the server's counts), so they add up to the tab: 25 + 4 = 29.
  expect(await findRun(ui, 'For you 25')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'questions and messages aimed at you')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'Unowned 4')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'nobody holds these · newest first')).toBeDefined()
  // Board Unowned: `#channel` in the brand colour, the title semibold, then why and the hold dim; a stale age amber.
  const row = await ui.find({ key: `open:${T_OLD}` })
  expect(row?.children).toMatchObject([
    { props: { color: '#4cc3ad' }, children: ['#ops'] },
    { children: [' '] },
    { props: { weight: 'semibold' }, children: ['Older ask'] },
  ])
  expect(await findRun(ui, 'you took part · holder offline')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, '2 h')).toMatchObject({ props: { color: '#e8b04a', weight: 'semibold' } })
  expect(await findRun(ui, '10 min')).toMatchObject({ props: { dimColor: true } })
  await ui.unmount()
})

test('board Unowned: the gateway line says whether unheld work is routed (brand) or waits for a take (amber), then the two notes', async ($, on) => {
  const GW_DOWN: UiSnapshot = { ...WAITING, gateway: { online: false, name: null } }
  const { clock } = engine(on, { polled: GW_DOWN, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await findRun(ui, '○ no gateway online · unheld work goes to sessions in scope, or waits for a take')).toMatchObject({ props: { color: '#e8b04a' } })
  expect(await proseOf(ui, 'unowned-notes')).toEqual({
    text: 'Every session of @bellman sees this list. The band stays for things aimed at you. Take brings it here. New session copies a command that starts another window and takes it there.',
    props: expect.objectContaining({ dimColor: true }),
  })
  await ui.unmount()
})

test('board Unowned: an online gateway is named in the brand colour', async ($, on) => {
  const GW_UP: UiSnapshot = { ...WAITING, gateway: { online: true, name: 'bridge-gw' } }
  const { clock } = engine(on, { polled: GW_UP, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await findRun(ui, '● gateway bridge-gw online · routing, usually picked within a minute')).toMatchObject({ props: { color: '#4cc3ad' } })
  await ui.unmount()
})

test('board Unowned: no gateway in the snapshot (an older plugin server), no gateway line', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await findRun(ui, /gateway/)).toBeUndefined()
  await ui.unmount()
})

test('Take on an Inbox row takes it by id; from an online holder it asks the person first, and only a yes confirms', async ($, on) => {
  const asked = `Bellman #cd34 is online and working on this. Take it anyway?\nAsk the person; if they agree, call take again with ref "${T_NEW}" and confirm: true. Nothing was taken.`
  const { calls, toasts, clock } = engine(on, {
    polled: WAITING,
    answer: c => (c.tool === 'take' ? text(c.args.confirm ? `This session now holds Newer ask. Reply with thread_id "${T_NEW}".` : asked) : undefined),
  })
  const questions: string[] = []
  let yes = false
  on('tool.call', ($, e) => {
    const q = (e as { questions: { question: string }[] }).questions[0]!.question
    questions.push(q)
    return { result: { answers: { [q]: yes ? 'Take it' : 'Leave it' } } }
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `take:${T_NEW}` })
  await clock.settle()
  expect(questions).toEqual(['Bellman #cd34 is online and working on this. Take it anyway?'])
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: T_NEW }])
  expect(toasts.at(-1)).toBe('Nothing was taken.')
  yes = true
  await ui.press({ key: `take:${T_NEW}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: T_NEW }, { ref: T_NEW }, { ref: T_NEW, confirm: true }])
  expect(toasts.at(-1)).toContain('now holds')
  await ui.unmount()
})

/** What `$.ui.ask` comes back with on 2.1.358 (measured 2027-01-02): a hook's refusal, and the person's Esc. */
const HOOK_SAID_NO = 'PreToolUse:AskUserQuestion hook error: Question(s) without a recommendation: Plugin. More words.'
const PERSON_LEFT = "The user doesn't want to proceed with this tool use. The tool use was rejected."

test('a question a hook blocked is never told as the person\'s no: Take and bind say it was not asked and why', async ($, on) => {
  const asked = `Bellman #cd34 is online and working on this. Take it anyway?\nAsk the person; if they agree, call take again with ref "${T_NEW}" and confirm: true. Nothing was taken.`
  let deny = HOOK_SAID_NO
  on('tool.call', () => ({ deny }))
  const files = disk(on)
  const { calls, toasts, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'take' ? text(asked) : undefined), env: { TERM_PROGRAM: 'iTerm.app', HOME: '/home/me' } })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `take:${T_NEW}` })
  await clock.settle()
  expect(toasts.at(-1)).toBe('Nothing was taken: the question was blocked here (Question(s) without a recommendation: Plugin). Ask Claude to take it instead.')
  expect((await $.command.run({ command: 'einweave', args: 'bind' })).text).toBe('Nothing changed: the question was blocked here (Question(s) without a recommendation: Plugin).')
  // The person's own Esc stays a plain no.
  deny = PERSON_LEFT
  await ui.press({ key: `take:${T_NEW}` })
  await clock.settle()
  expect(toasts.at(-1)).toBe('Nothing was taken.')
  expect((await $.command.run({ command: 'einweave', args: 'bind' })).text).toBe('Nothing changed.')
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: T_NEW }, { ref: T_NEW }])
  expect(Object.keys(files)).toEqual([])
  await ui.unmount()
})

test('a snapshot with modSocket: the thread tab reads over http.fetch on that socket (whole page), with NO mcp.call for ui_thread; a refusal falls back to MCP; an error body is shown', async ($, on) => {
  const thread = {
    thread: { id: T_OLD, title: 'Older ask', kind: 'question', status: 'open' },
    channel_id: 'c',
    messages: [{ sender: 'Kevin', content: 'Read over the socket', type: 'question', ts: '2026-10-30T08:00:00.000Z', seq: 1, root: true }],
    has_older: false,
    older_count: 0,
  }
  const fetched: { url: string; socketPath?: string }[] = []
  let mode: 'ok' | 'refused' | 'error' = 'ok'
  on('http.fetch', (_$, e) => {
    // The turn's own posts (RFC-038 D3) go on the same socket: this test is about the thread tab's reads.
    if (e.url === 'http://einweave/turn') return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    fetched.push({ url: e.url, socketPath: e.init?.socketPath })
    if (mode === 'refused') throw new Error('refused by policy')
    if (mode === 'error') return { value: { status: 409, ok: false, headers: {}, text: JSON.stringify({ error: 'einweave not connected — run /einweave:connect first.' }) } }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(thread) } }
  })
  const { calls, clock } = engine(on, { polled: { ...WAITING, modSocket: '/tmp/ew/m1.sock' }, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify({ ...thread, messages: [{ ...thread.messages[0], content: 'Read over MCP' }] })) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(fetched).toEqual([{ url: `http://einweave/thread/${T_OLD}`, socketPath: '/tmp/ew/m1.sock' }])
  expect(calls.filter(c => c.tool === 'ui_thread')).toEqual([])
  expect(await ui.find({ key: `ln:${T_OLD}:root:0` })).toMatchObject({ text: 'Read over the socket' })
  // The fetch refused (no socket any more, a policy): this call alone goes over MCP.
  mode = 'refused'
  await ui.press({ key: `refresh:${T_OLD}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: T_OLD }])
  expect(await ui.find({ key: `ln:${T_OLD}:root:0` })).toMatchObject({ text: 'Read over MCP' })
  // An answer from the socket stands even when it is an error: its text, not a silent second read.
  mode = 'error'
  await ui.press({ key: `refresh:${T_OLD}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_thread')).toHaveLength(1)
  expect(await findRun(ui, /einweave not connected/)).toBeDefined()
  await ui.unmount()
})

test('a snapshot with modSocket: a person\'s actions (a /einweave command, a pane button) POST /tool/<name> on that socket, with NO mcp.call for them; a refusal falls back to MCP', async ($, on) => {
  const posted: { url: string; method?: string; body?: string; socketPath?: string }[] = []
  let refused = false
  on('http.fetch', (_$, e) => {
    if (!e.url.includes('/tool/')) return { value: { status: 404, ok: false, headers: {}, text: '{"error":"not found"}' } }
    posted.push({ url: e.url, method: e.init?.method, body: e.init?.body, socketPath: e.init?.socketPath })
    if (refused) throw new Error('refused by policy')
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ content: [{ type: 'text', text: 'released over the socket' }] }) } }
  })
  const { calls, clock } = engine(on, { polled: { ...WAITING, modSocket: '/tmp/ew/m1.sock' }, answer: c => text(`${c.tool} ${JSON.stringify(c.args)}`) })
  await start($, clock)
  expect((await $.command.run({ command: 'einweave', args: 'release 2' })).text).toBe('released over the socket')
  expect(posted).toEqual([{ url: 'http://einweave/tool/release', method: 'POST', body: '{"ref":"2"}', socketPath: '/tmp/ew/m1.sock' }])
  expect(calls.filter(c => c.tool === 'release')).toEqual([])
  refused = true
  expect((await $.command.run({ command: 'einweave', args: 'release 3' })).text).toBe('release {"ref":"3"}')
  expect(calls.filter(c => c.tool === 'release').map(c => c.args)).toEqual([{ ref: '3' }])
})

for (const [name, polled] of [['absent', WAITING], ['null', { ...WAITING, modSocket: null }], ['junk', { ...WAITING, modSocket: 42 as unknown as string }]] as const) {
  test(`a snapshot whose modSocket is ${name}: the thread tab reads through mcp.call, and http.fetch is never touched`, async ($, on) => {
    const thread = { thread: { id: T_OLD, title: 'Older ask', kind: 'question', status: 'open' }, channel_id: 'c', messages: [], has_older: false, older_count: 0 }
    let fetches = 0
    on('http.fetch', () => {
      fetches++
      throw new Error('must not be called')
    })
    const { calls, clock } = engine(on, { polled, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: `open:${T_OLD}` })
    await clock.settle()
    expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: T_OLD }])
    expect(fetches).toBe(0)
    await ui.unmount()
  })
}

test('not connected, the pane shows only the Session tab and says why; a thread tab opened before comes back on connecting', async ($, on) => {
  const thread = { thread: { id: T_OLD, title: 'Older ask', kind: 'question', status: 'open' }, channel_id: 'c', messages: [], has_older: false, older_count: 0 }
  const STANDBY: UiSnapshot = { ...WAITING, connection: { state: 'standby', detail: null }, holds: [], waiting: null }
  let polled: UiSnapshot = WAITING
  let rev = 1
  const { clock } = engine(on, { get polled() { return polled }, get polledRev() { return rev }, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
  await start($, clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  shownPill(await ui.find({ key: `tab:${T_OLD}` }))
  await ui.unmount()
  polled = STANDBY
  rev = 2
  await clock.advance(61_000)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const k of ['tab:inbox', 'tab:held', 'tab:channels', `tab:${T_OLD}`]) expect(await ui.find({ key: k })).toBeUndefined()
  shownPill(await ui.find({ key: 'tab:session' }))
  expect(await findRun(ui, 'Connect to see the Inbox, held threads and channels.')).toMatchObject({ props: { dimColor: true } })
  expect(await ui.find({ type: 'Button', key: 'connect-s' })).toBeDefined()
  await ui.unmount()
  polled = WAITING
  rev = 3
  await clock.advance(61_000)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  shownPill(await ui.find({ key: `tab:${T_OLD}` }))
  expect(await ui.find({ key: 'tab:inbox' })).toBeDefined()
  expect(await findRun(ui, /^Connect to see/)).toBeUndefined()
  await ui.unmount()
})

test('a drop still retrying (reconnecting) keeps every tab: a blip does not blank the pane', async ($, on) => {
  const { clock } = engine(on, { polled: DOWN })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const k of ['tab:inbox', 'tab:held', 'tab:channels', 'tab:session']) expect(await ui.find({ key: k })).toBeDefined()
  expect(await findRun(ui, /^Connect to see/)).toBeUndefined()
  await ui.unmount()
})

test('View opens a thread tab read through ui_thread (never read_thread, which would ack it as the model\'s); × closes it', async ($, on) => {
  const thread = {
    thread: { id: T_OLD, title: 'Older ask', kind: 'question', status: 'open' },
    channel_id: 'c',
    messages: [
      { sender: 'Kevin', content: 'Can I take the NAS at 14:00?', type: 'question', ts: '2026-10-30T08:00:00.000Z', seq: 1, root: true },
      { sender: 'Brian', content: 'yes', type: 'text', ts: '2026-10-30T08:01:00.000Z', seq: 20 },
    ],
    has_older: true,
    older_count: 12,
  }
  const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: T_OLD }])
  expect(calls.some(c => c.tool === 'read_thread')).toBe(false)
  shownPill(await ui.find({ key: `tab:${T_OLD}` }))
  // Its × inside the pill: the pill's fill, not dim.
  const close = await ui.find({ key: `close:${T_OLD}` })
  expect(close).toMatchObject({ children: [{ type: 'Text', props: { backgroundColor: PILL.backgroundColor, color: PILL.color }, children: ['× '] }] })
  expect(close?.props).not.toHaveProperty('dimColor')
  // Unheld: amber, Claude has not seen it; Refresh, since nothing pushes it here.
  expect(await findRun(ui, 'not held here · Claude has not seen it · Take brings it here')).toMatchObject({ props: { color: '#e8b04a' } })
  expect(await ui.find({ key: `refresh:${T_OLD}` })).toMatchObject({ props: { label: '↻ Refresh' } })
  // How fresh, at the title row's right end: nothing pushes an unheld thread here.
  expect(await findRun(ui, /^Updated \d\d:\d\d$/)).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'question')).toMatchObject({ props: { color: '#e8b04a' } })
  expect(await findRun(ui, 'Kevin')).toMatchObject({ props: { weight: 'bold' } })
  expect((await ui.findAll({ type: 'Text', text: 'Older ask' })).some(t => (t.props as { weight?: string }).weight === 'bold')).toBe(true)
  // Post text is the mod's own lines (decision 2026-10-31, option c): the pane knows each post's rows.
  expect(await ui.find({ key: `ln:${T_OLD}:root:0` })).toMatchObject({ text: 'Can I take the NAS at 14:00?' })
  expect(await findRun(ui, '12 older replies')).toBeDefined()
  expect(await ui.find({ key: `take:${T_OLD}` })).toBeDefined()
  await ui.press({ key: `close:${T_OLD}` })
  expect(await ui.find({ key: `tab:${T_OLD}` })).toBeUndefined()
  shownPill(await ui.find({ key: 'tab:inbox' }))
  await ui.unmount()
})

test('a work item\'s tab draws its header (RFC-029 D2): kind · status · assignee under the title, then filed, the fields under their labels, missing; an empty root is no post', async ($, on) => {
  const thread = {
    thread: { id: T_OLD, title: 'Search relevance', kind: 'feature', status: 'triage', work: { kind: 'feature', status: 'in_progress', resolvedReason: null, assignee: null, fields: [{ key: 'problem', label: 'Problem', value: 'Ranking is judgment' }], missing: ['Acceptance criteria'] } },
    channel_id: 'c',
    messages: [
      { sender: 'bellman', content: '', type: 'text', ts: '2026-11-03T17:36:00.000Z', seq: 1, root: true, own: true },
      { sender: 'Brian', content: 'yes', type: 'text', ts: '2026-11-03T18:01:00.000Z', seq: 20 },
    ],
    has_older: false,
    older_count: 0,
  }
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await findRun(ui, 'feature · ')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'in progress')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'no assignee')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'filed this')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'Problem')).toMatchObject({ props: { dimColor: true } })
  expect(await ui.find({ key: `ln:${T_OLD}:f:problem:0` })).toMatchObject({ text: 'Ranking is judgment' })
  expect(await findRun(ui, 'Missing: Acceptance criteria')).toMatchObject({ props: { color: '#e8b04a' } })
  // The empty root is not drawn as a post of its own: bellman shows once, on the filed row.
  expect(await ui.find({ key: `post:${T_OLD}:root` })).toBeUndefined()
  expect(await ui.find({ key: `post:${T_OLD}:s20` })).toBeDefined()
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`an opened tab not shown, ${surface}: its label and its × light as one tab under the pointer (terminal only)`, async ($, on) => {
    const thread = { thread: { id: T_OLD, title: 'Older ask' }, messages: [], has_older: false, older_count: 0 }
    const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface })
    if (surface === 'terminal') await ui.press({ key: `open:${T_OLD}` })
    else await ui.press({ key: `open:${T_OLD}`, link: { href: `https://einweave.invalid/${T_OLD}` } } as never)
    await clock.settle()
    await ui.press({ key: 'tab:inbox' })
    const label = await ui.find({ key: `tab:${T_OLD}` })
    const close = await ui.find({ key: `close:${T_OLD}` })
    expect(label?.props).toMatchObject({ label: ' Older ask ' })
    if (surface === 'terminal') {
      // One group per tab: the pointer on either lights both, as the pointer draws a fixed tab (inverse, full
      // strength). Dim is the Texts' only: a dimColor Button keeps its lit Text grey (live 2026-11-03).
      expect([label?.props, close?.props].map(p => (p as { dimColor?: boolean }).dimColor)).toEqual([undefined, undefined])
      const lit = { scope: `tab:${T_OLD}`, inverse: true, dimColor: false }
      // (The kit reports a Text's hover beside its props; a Button's it does not, so the hover is the Texts'.)
      expect(label).toMatchObject({ children: [{ type: 'Text', props: { dimColor: true }, hover: lit, children: [' Older ask '] }] })
      // At rest a dim `× `: the shown pill's width, so the tab does not grow when it is shown.
      expect(close).toMatchObject({ children: [{ type: 'Text', props: { dimColor: true }, hover: lit, children: ['× '] }] })
      // Exactly that, both.
      expect([label?.children[0]?.hover, close?.children[0]?.hover]).toEqual([lit, lit])
      // The tab's Box joins the group too (it sets it off; a Text inside a Button does not, live 2026-11-03). The
      // kit reports no Box's or Button's hover, so that half is checked live, not here.
      // The fixed tabs keep the engine's own pointer: nothing beside them to light.
      expect((await ui.find({ key: 'tab:held' }))?.children).toEqual([])
    } else {
      // A desktop draws no hover: its native buttons, the × dim as before.
      expect(label?.props).toMatchObject({ dimColor: true })
      expect(label?.children).toEqual([])
      expect(close).toMatchObject({ props: { dimColor: true }, children: [] })
    }
    await ui.unmount()
  })
}

test('× while the thread still loads: the late answer does not bring the closed tab\'s content back', async ($, on) => {
  const thread = { thread: { id: T_OLD, title: 'Older ask' }, messages: [{ sender: 'Kevin', content: 'late', type: 'text', ts: null }], has_older: false, older_count: 0 }
  let clockRef: { sleep: (ms: number) => Promise<void> } | null = null
  let reads = 0
  // The first read answers late; the second (the tab opened again) never does, so all it can show is what was kept.
  const { clock } = engine(on, {
    polled: WAITING,
    answer: c => (c.tool !== 'ui_thread' ? undefined : ++reads === 1 ? clockRef!.sleep(5_000).then(() => text(JSON.stringify(thread))) : new Promise(() => {})),
  })
  clockRef = clock
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await ui.press({ key: `close:${T_OLD}` })
  await clock.advance(6_000)
  await clock.settle()
  void ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await findRun(ui, 'Loading…')).toBeDefined()
  expect(await findRun(ui, 'late')).toBeUndefined()
  await ui.unmount()
})

test('New session copies the command that takes the thread in a new window', async ($, on) => {
  const { toasts, clock } = engine(on, { polled: WAITING })
  const copied: string[] = []
  on('ui.copy', ($, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `new:${T_CH}` })
  await clock.settle()
  expect(copied).toEqual([`claude "/einweave:take ${T_CH}"`])
  expect(toasts.at(-1)).toContain('Copied')
  await ui.unmount()
})

test('/einweave take N and /einweave search: take by ref; search runs RFC-031 search, one line per thread with its id', async ($, on) => {
  const page = { results: [{ thread_id: 't-9', title: 'Review the PR', channel: 'ops', kind: 'task', status: 'open', matching_replies: 0, snippet_parts: [{ text: 'Review', hit: true }, { text: ' the PR', hit: false }] }], total: { count: 1, capped: false } }
  const { calls, clock } = engine(on, { answer: c => (c.tool === 'ui_search' ? text(JSON.stringify(page)) : c.tool === 'take' ? text('This session now holds Fix the build.') : undefined) })
  await start($, clock)
  expect((await $.command.run({ command: 'einweave', args: 'take 1' })).text).toBe('This session now holds Fix the build.')
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: '1' }])
  const found = await $.command.run({ command: 'einweave', args: 'search review in:#ops' })
  expect(calls.filter(c => c.tool === 'ui_search').map(c => c.args)).toEqual([{ query: 'review in:#ops' }])
  expect(found.text).toBe('1 for "review in:#ops":\n#ops · Review the PR\n   t-9\nTake one with /einweave take <id>.')
})

const CH_OPS = 'c0000000-0000-7000-8000-00000000000a'
const CH_FOLLOW = 'c0000000-0000-7000-8000-00000000000b'
const CH_BARE = 'c0000000-0000-7000-8000-00000000000c'
const CHANNELS = {
  agent: 'bellman',
  channels: [
    { id: CH_OPS, name: 'ops', role: 'member', following: false, threads: { open: 4, unheld: 1, parked: 1, oldestWaitingAt: '2026-10-30T07:00:00.000Z' } },
    { id: CH_FOLLOW, name: 'news', role: null, following: true, threads: { open: 2, unheld: 2, parked: 0, oldestWaitingAt: null } },
    // An older server, or a count it could not read: no `threads`.
    { id: CH_BARE, name: 'misc', role: 'owner', following: false },
  ],
}
const holder = (name: string, online: boolean, parked = false) => ({ id: `s-${name}`, name, online, parked })
const OPS_THREADS = {
  channel_id: CH_OPS,
  threads: [
    { id: 'r1', title: 'Shipped', status: 'resolved', kind: 'task', lastActivityAt: null, hold: { state: 'unheld', holder: null } },
    { id: 't1', title: 'Fix the build', status: 'open', kind: 'task', lastActivityAt: null, hold: { state: 'held', holder: holder('probe', true) } },
    { id: 'u1', title: 'Nobody has it', status: 'open', kind: 'question', lastActivityAt: null, hold: { state: 'unheld', holder: null } },
    { id: 'p1', title: 'Gone quiet', status: 'open', kind: null, lastActivityAt: null, hold: { state: 'parked', holder: holder('Kevin #ab12', false, true) } },
    { id: 'h1', title: 'Someone on it', status: 'open', kind: null, lastActivityAt: null, hold: { state: 'held', holder: holder('Kevin #ab12', true) } },
  ],
}
const PERSON_ONLY = ['ui_state', 'ui_channels', 'ui_channel', 'ui_thread', 'take']

// The one fold (shared with the Sessions tab's sections): a thread quiet over a week waits under "Older (n)", which
// opens in place and stays open. Red: a toggle that writes nothing → it never opens.
test('a channel tab: threads quiet over a week wait under "▸ Older (n)"; it opens in place and stays open', async ($, on) => {
  const now = Date.parse('2026-10-30T10:00:00.000Z')
  const OLD = { ...OPS_THREADS, threads: [{ ...OPS_THREADS.threads[1], lastActivityAt: '2026-10-30T09:00:00.000Z' }, { ...OPS_THREADS.threads[2], lastActivityAt: '2026-10-01T09:00:00.000Z' }] }
  const { clock } = engine(on, { now, answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify(OLD)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  const views = async () => (await ui.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k === 'open:t1' || k === 'open:u1')
  expect(await views()).toEqual(['open:t1'])
  expect(await ui.find({ key: `fold:ch:${CH_OPS}` })).toMatchObject({ props: { label: '▸ Older (1)' } })
  await ui.press({ key: `fold:ch:${CH_OPS}` })
  await clock.settle()
  expect(await views()).toEqual(['open:t1', 'open:u1'])
  expect(await ui.find({ key: `fold:ch:${CH_OPS}` })).toMatchObject({ props: { label: '▾ Older (1)' } })
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
  test(`${surface}: the Channels tab reads ui_channels on show: rows with counts, follow-only marked, unknown counts said; its tab counts channels with waiting`, async ($, on) => {
    const { calls, clock } = engine(on, { answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : undefined) })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'tab:channels' })
    await clock.settle()
    expect(calls.filter(c => c.tool === 'ui_channels').map(c => c.args)).toEqual([{}])
    // Board ChannelsTab: the tab has no count; the head counts them and says who shares them; `#name` brand, its counts under it.
    expect(await ui.find({ key: 'tab:channels' })).toMatchObject({ props: { label: 'Channels' } })
    shownPill(await ui.find({ key: 'tab:channels' }))
    expect(await findRun(ui, 'Channels 3')).toMatchObject({ props: { weight: 'bold' } })
    expect(await findRun(ui, '@bellman is in 3 · every session of the agent shares them')).toMatchObject({ props: { dimColor: true } })
    expect(await findRun(ui, /^4 open · 2 unowned · oldest waiting \d+ (s|min|h|d)$/)).toBeDefined()
    expect(await findRun(ui, '2 open · 2 unowned · following, not a member')).toBeDefined()
    // Joining is the web app's (decision Q4, 2026-10-31): no Join anywhere here.
    expect((await ui.findAll({ type: 'Button' })).some(b => String(b.key).startsWith('join'))).toBe(false)
    expect((await proseOf(ui, 'outro'))?.text).toBe('Join, leave and private channels: in the web app.')
    expect(await findRun(ui, 'counts unknown')).toBeDefined()
    // The record standard (as Inbox's `#channel`): regular at rest, so the pointer's bold shows.
    if (surface === 'terminal') {
      const name = await findRun(ui, '#ops')
      expect(name).toMatchObject({ props: { color: '#4cc3ad' } })
      expect((name.props as { weight?: string }).weight, '#name bold at rest: its hover changes nothing').toBeUndefined()
      expect((name.props as { bold?: boolean }).bold).toBeFalsy()
    }
    expect(calls.every(c => PERSON_ONLY.includes(c.tool))).toBe(true)
    await ui.unmount()
  })
}

test('a failed ui_channels shows its error, never "isn\'t in any channels"; an empty answer names the agent and where to set it up', async ($, on) => {
  let answer = { content: [{ type: 'text', text: 'This einweave server is too old for the Channels tab' }], isError: true }
  const { clock } = engine(on, { answer: c => (c.tool === 'ui_channels' ? answer : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  expect(await findRun(ui, 'This einweave server is too old for the Channels tab')).toBeDefined()
  expect(await findRun(ui, /isn't in any channels/)).toBeUndefined()
  answer = text(JSON.stringify({ agent: 'bellman', channels: [] }))
  // Shown again, it reads again: nothing pushes the list, and the canvas has no Refresh.
  await ui.press({ key: 'tab:inbox' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  expect(await findRun(ui, "@bellman isn't in any channels · set up in the web app")).toBeDefined()
  await ui.unmount()
})

test('View on a channel opens its tab via ui_channel: open threads first, resolved dimmed with no Take, badges, no Take where held here; Take reloads it', async ($, on) => {
  const { calls, clock } = engine(on, {
    answer: c =>
      c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify(OPS_THREADS)) : c.tool === 'take' ? text('This session now holds Nobody has it.') : undefined,
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_channel').map(c => c.args)).toEqual([{ channel_id: CH_OPS }])
  expect(await ui.find({ key: `tab:${CH_OPS}` })).toMatchObject({ props: { label: '#ops' } })
  shownPill(await ui.find({ key: `tab:${CH_OPS}` }))
  expect(await findRun(ui, 'Open, then resolved. Latest activity first.')).toBeDefined()
  const views = (await ui.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('open:'))
  expect(views).toEqual(['open:t1', 'open:u1', 'open:p1', 'open:h1', 'open:r1'])
  // SNAP holds t1 in this session.
  expect(await findRun(ui, 'held by you')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect(await findRun(ui, 'unheld')).toMatchObject({ props: { color: '#e8b04a' } })
  expect(await ui.find({ key: 'take:t1' })).toBeUndefined()
  expect(await ui.find({ key: 'take:r1' })).toBeUndefined()
  expect(await ui.find({ key: 'open:r1' })).toMatchObject({ props: { label: 'Shipped', dimColor: true } })
  // `open` is every live thread's status: never said on its row (was `open · task`).
  expect(await findRun(ui, 'task')).toBeDefined()
  expect(await findRun(ui, /^open( ·|$)/)).toBeUndefined()
  expect(await findRun(ui, 'held by Kevin #ab12 · offline')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'held by Kevin #ab12 · online')).toBeDefined()
  // From an online holder Take asks first, and says so; from an offline one it takes.
  expect(await ui.find({ key: 'take:h1' })).toMatchObject({ props: { label: 'Ask to take' } })
  expect(await ui.find({ key: 'take:p1' })).toMatchObject({ props: { label: 'Take' } })
  await ui.press({ key: 'take:u1' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: 'u1' }])
  expect(calls.filter(c => c.tool === 'ui_channel').length).toBe(2)
  await ui.press({ key: 'open:u1' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: 'u1' }])
  expect(calls.every(c => PERSON_ONLY.includes(c.tool))).toBe(true)
  await ui.unmount()
})

// Red: `more` or the head from the rows shown instead of the channel's counts.
test('a channel tab says how many threads it does not show, and its open count, from the channel\'s own counts', async ($, on) => {
  const { clock } = engine(on, {
    answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify({ ...OPS_THREADS, counts: { open: 120, resolved: 30 } })) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  expect(await findRun(ui, '120 open')).toBeDefined()
  expect((await proseOf(ui, 'more'))?.text).toBe('145 more in the web app.')
  await ui.unmount()
})

test('a channel it only follows offers no Take: Take is refused outside membership', async ($, on) => {
  const { clock } = engine(on, {
    answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify({ ...OPS_THREADS, channel_id: CH_FOLLOW })) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_FOLLOW}` })
  await clock.settle()
  expect(await ui.find({ key: 'open:u1' })).toBeDefined()
  expect((await ui.findAll({ type: 'Button' })).some(b => String(b.key).startsWith('take:'))).toBe(false)
  await ui.unmount()
})

test('× on a channel tab while it loads: the late answer does not bring its content back', async ($, on) => {
  let clockRef: { sleep: (ms: number) => Promise<void> } | null = null
  let reads = 0
  const { clock } = engine(on, {
    answer: c =>
      c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool !== 'ui_channel' ? undefined : ++reads === 1 ? clockRef!.sleep(5_000).then(() => text(JSON.stringify(OPS_THREADS))) : new Promise(() => {}),
  })
  clockRef = clock
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await ui.press({ key: `close:${CH_OPS}` })
  await clock.advance(6_000)
  await clock.settle()
  void ui.press({ key: 'tab:channels' })
  await clock.settle()
  void ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  expect(await findRun(ui, 'Loading…')).toBeDefined()
  expect(await ui.find({ key: 'open:t1' })).toBeUndefined()
  await ui.unmount()
})

/** The engine's side of a focus move: what element the ring was finally sent to, after the mod's hook. */
const ring = (on: Parameters<Parameters<typeof test>[1]>[1]) => {
  const landed: (string | undefined)[] = []
  on('ui.focus', ($, e) => {
    landed.push(e.element)
    return {}
  })
  return landed
}
const focus = ($: Parameters<Parameters<typeof test>[1]>[0], element: string) =>
  $.ui.focus({ component: 'Pane', requestId: 'einweave', element, origin: { kind: 'person' } } as never)

test('the keyboard stops on marks only: a move onto a record\'s title or Take goes on to the next mark (down) or back to its own (up)', async ($, on) => {
  const landed = ring(on)
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await focus($, `mark:${T_NEW}`)
  await focus($, `open:${T_NEW}`)
  expect(landed.at(-1)).toBe(`mark:${T_OLD}`)
  // Up from T_OLD's mark the ring meets T_NEW's title: back to T_NEW's mark.
  await focus($, `open:${T_NEW}`)
  expect(landed.at(-1)).toBe(`mark:${T_NEW}`)
  // Past the last record its title stays reachable: the ring goes on beyond the list.
  await focus($, `mark:${T_CH}`)
  await focus($, `open:${T_CH}`)
  expect(landed.at(-1)).toBe(`open:${T_CH}`)
  await ui.unmount()
})

test('a tab change lets go of the keyboard\'s record: back on its tab nothing is drawn as the keyboard\'s', async ($, on) => {
  // Jörgen 2026-11-05: a click on a tab left the record the keyboard was on as the keyboard's (the engine re-homed its
  // ring by position, telling no hook), and the next tab drew a ring where nothing said one was. The tab change itself
  // now drops the record and, while the pane holds the keyboard, puts the ring on the tab chosen (that move: live).
  ring(on)
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await focus($, `mark:${T_NEW}`)
  await clock.settle()
  expect(await ui.find({ key: 'foot:take' })).toBeDefined()
  await ui.press({ key: 'tab:held' })
  await clock.settle()
  await ui.press({ key: 'tab:inbox' })
  await clock.settle()
  expect(await ui.find({ key: 'foot:take' })).toBeUndefined()
  expect((await metaRow(ui, T_NEW))?.children?.[0]?.props).not.toHaveProperty('inverse')
  await ui.unmount()
})

test('the keyboard\'s record: its actions in the footer on hotkeys (t Take, n New), none inline on hotkeys; the pane still draws', async ($, on) => {
  ring(on)
  const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'take' ? text('This session now holds Newer ask.') : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  expect(await ui.find({ key: 'foot:take' })).toBeUndefined()
  await focus($, `mark:${T_NEW}`)
  await clock.settle()
  expect(await ui.find({ key: 'tab:inbox' })).toBeDefined()
  expect(await ui.find({ key: 'foot:take' })).toMatchObject({ props: { hotkey: 't', label: 'Take' } })
  expect(await ui.find({ key: 'foot:new' })).toMatchObject({ props: { hotkey: 'n', label: 'New session' } })
  expect((await ui.find({ key: `take:${T_NEW}` }))?.props).not.toHaveProperty('hotkey')
  // Its meta lit as under the pointer, dim no more; another record's stays dim.
  expect(await findRun(ui, 'addressed to you · unheld')).toMatchObject({ props: { color: '#b8b8b8' } })
  expect((await findRun(ui, 'addressed to you · unheld'))?.props).not.toHaveProperty('dimColor')
  expect(await findRun(ui, 'you took part · holder offline')).toMatchObject({ props: { dimColor: true } })
  // The keyboard's mark runs down the meta row too (the engine inverts only the title row's Button).
  expect((await metaRow(ui, T_NEW))?.children?.[0]).toMatchObject({ type: 'Text', props: { inverse: true } })
  expect((await metaRow(ui, T_OLD))?.children?.[0]?.props).not.toHaveProperty('inverse')
  // The title row's is the engine's own inversion of the mark Button: the cell sets none (two would be one swap too many).
  expect((await ui.find({ key: `mark:${T_NEW}` }))?.children?.[0]?.props).not.toHaveProperty('inverse')
  // Onto the footer, the record it acts on stays the keyboard's.
  await focus($, 'foot:take')
  await clock.settle()
  expect(await ui.find({ key: 'foot:take' })).toBeDefined()
  await ui.press({ key: 'foot:take' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: T_NEW }])
  await ui.unmount()
})

test('the keyboard on a channel, which has no actions: the key bar still says enter: open · esc: back', async ($, on) => {
  ring(on)
  const { clock } = engine(on, { answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  // Focused, nothing selected: the keys that work now.
  expect(await findRun(ui, /^enter: open · esc: back$/)).toBeUndefined()
  expect(await findRun(ui, 'tab: next · enter: open · esc: back')).toMatchObject({ props: { dimColor: true } })
  await focus($, `mark:ch:${CH_OPS}`)
  await clock.settle()
  expect(await findRun(ui, /^enter: open · esc: back$/), 'no key bar actions on a record with no actions').toBeDefined()
  await ui.unmount()
})

test('the pointer anywhere on a record lights all of it: the record\'s Box is its only keyed Box, so the meta row\'s hovers follow it (a keyed row scoped them to that row, 2026-11-04)', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const rec = await ui.find({ key: `rec:${T_NEW}` })
  expect(rec?.children?.length).toBeGreaterThan(1)
  for (const row of rec!.children! as { props?: { key?: unknown } }[]) expect(row.props?.key, 'a row with a key of its own scopes its hovers to that row').toBeUndefined()
  // The meta lights as the title does.
  expect(await findRun(ui, 'addressed to you · unheld')).toMatchObject({ props: { dimColor: true }, hover: { dimColor: false, color: '#b8b8b8' } })
  await ui.unmount()
})

test('Escape hands the keyboard back with no ui.focus: no footer, a grey mark where the keyboard will land again', async ($, on) => {
  ring(on)
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  await focus($, `mark:${T_NEW}`)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'foot:take' })).toBeUndefined()
  expect(await ui.find({ key: `mark:${T_NEW}` })).toMatchObject({ children: [{ type: 'Text', props: { backgroundColor: '#4a4a4a' } }] })
  // The grey mark runs down the whole record, its meta row too (TabStates board).
  expect((await metaRow(ui, T_NEW))?.children?.[0]).toMatchObject({ type: 'Text', props: { backgroundColor: '#4a4a4a' } })
  // Another record: no mark at rest, the pointer's light mark on every row under hover.
  expect((await ui.find({ key: `mark:${T_OLD}` }))?.children?.[0]).toMatchObject({ type: 'Text', hover: { inverse: true } })
  expect((await ui.find({ key: `mark:${T_OLD}` }))?.children?.[0]?.props).not.toHaveProperty('backgroundColor')
  expect((await metaRow(ui, T_OLD))?.children?.[0]).toMatchObject({ type: 'Text', hover: { inverse: true } })
  await ui.unmount()
})

test('the Inbox has no "Older" fold (2026-11-03): a thread quiet for decades is drawn with the rest', async ($, on) => {
  // Before the mock clock's start, whatever it is: quiet for decades.
  const old = '1900-01-01T00:00:00.000Z'
  const top = WAITING.waiting!.top.map(w => (w.threadId === T_OLD ? { ...w, quietSince: old } : w))
  const { clock } = engine(on, { polled: { ...WAITING, waiting: { ...WAITING.waiting!, top } } })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: `open:${T_OLD}` })).toBeDefined()
  expect(await ui.find({ key: `open:${T_NEW}` })).toBeDefined()
  expect(await ui.find({ key: 'fold:forYou' })).toBeUndefined()
  expect(await ui.find({ key: 'fold:open' })).toBeUndefined()
  await ui.unmount()
})

// Red: picker drawn after the key bar (the old place) → the posts still drawn, order differs; no row budget → Cancel cut.
test('a held thread tab, docked: Hand over opens the picker in place of the posts, header and key bar pinned; what does not fit is counted and Cancel stays', async ($, on) => {
  const HELD: UiSnapshot = {
    ...WAITING,
    holds: [{ threadId: T_OLD, title: 'Older ask', channel: 'ops', quietSince: null, unseenByModel: 0, lastBy: null }],
    sessions: [
      { id: 'on1', name: 'live one', online: true },
      { id: 'on2', name: 'live two', online: true },
      ...[1, 2, 3, 4, 5].map(n => ({ id: `off${n}`, name: `closed ${n}`, online: false })),
    ],
  }
  const { clock } = engine(on, { polled: HELD, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  // Pinned rows 9 (see layout A): 14 rows leave the posts' window 5.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 14 } } })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  const postKeys = async () => (await ui.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => k.startsWith(`post:${T_OLD}:`))
  expect((await postKeys()).length).toBeGreaterThan(0)
  await ui.press({ key: `handover:${T_OLD}` })
  // The picker is in the posts' window; the posts are gone while it is open; header and key bar where they were.
  expect(await postKeys()).toEqual([])
  const order = (await ui.findAll({})).map(n => String(n.key)).filter(k => ['rule:head', `body:${T_OLD}`, `picker:${T_OLD}`, 'rule:foot', `keys:${T_OLD}`].includes(k))
  expect(order).toEqual(['rule:head', `body:${T_OLD}`, `picker:${T_OLD}`, 'rule:foot', `keys:${T_OLD}`])
  expect(await ui.find({ key: `body:${T_OLD}` })).toMatchObject({ props: { height: 5 } })
  const picks = async () => (await ui.findAll({ type: 'Button' })).map(b => b.key).filter((k): k is string => !!k && k.startsWith('pick'))
  // Head, two windows of 2 rows, buttons, edge = 7 rows do not fit 5: a count of the windows, and Cancel still there.
  expect(await picks()).toEqual([`pick-new:${T_OLD}`, `pick-cancel:${T_OLD}`])
  expect(await findRun(ui, '2 more · a taller pane shows them')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, '5 offline not shown')).toBeDefined()
  // Cancel: the posts come back.
  await ui.press({ key: `pick-cancel:${T_OLD}` })
  expect((await postKeys()).length).toBeGreaterThan(0)
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeUndefined()
  // The picker belongs to the tab it opened on (live 2026-11-04): opened on Held, the thread tab shows its
  // posts, and its first Hand over opens the picker rather than closing Held's.
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `handover:${T_OLD}` })
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeDefined()
  await ui.press({ key: `tab:${T_OLD}` })
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeUndefined()
  expect((await postKeys()).length).toBeGreaterThan(0)
  // Closed, not hidden: back on Held it does not come back.
  await ui.press({ key: 'tab:held' })
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeUndefined()
  await ui.press({ key: `tab:${T_OLD}` })
  await ui.press({ key: `handover:${T_OLD}` })
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeDefined()
  // And back on Held it is closed there.
  await ui.press({ key: 'tab:held' })
  expect(await ui.find({ key: `picker:${T_OLD}` })).toBeUndefined()
  await ui.unmount()
})

test('a thread tab takes on t and copies the new-session command on n', async ($, on) => {
  const thread = { thread: { id: T_OLD, title: 'Older ask' }, messages: [], has_older: false, older_count: 0 }
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await ui.find({ key: `take:${T_OLD}` })).toMatchObject({ props: { hotkey: 't' } })
  expect(await ui.find({ key: `new:${T_OLD}` })).toMatchObject({ props: { hotkey: 'n' } })
  await ui.unmount()
})

for (const surface of ['desktop', 'vscode'] as const) {
  test(`${surface}: titles are links (a desktop draws every Button as a pill), no row actions; a link press opens the thread tab, which has Take and New`, async ($, on) => {
    const thread = { thread: { id: T_NEW, title: 'Newer ask' }, messages: [], has_older: false, older_count: 0 }
    const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined) })
    await start($, clock)
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: `open:${T_NEW}` })).toMatchObject({ type: 'Markdown', props: { text: `[Newer ask](https://einweave.invalid/${T_NEW})` } })
    expect((await ui.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => /^(open|take|new):/.test(k))).toEqual([])
    await ui.press({ key: `open:${T_NEW}`, link: { href: `https://einweave.invalid/${T_NEW}` } } as never)
    await clock.settle()
    expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: T_NEW }])
    // A desktop takes no hotkeys (its webview drops them), so its buttons name no key: `Take`, not `t Take`.
    expect(await ui.find({ key: `take:${T_NEW}` })).toMatchObject({ props: { label: 'Take' } })
    expect(await ui.find({ key: `new:${T_NEW}` })).toMatchObject({ props: { label: 'New session' } })
    expect(await findRun(ui, /^[rtn]$/)).toBeUndefined()
    await ui.unmount()
  })
}

test('a held thread\'s tab has Release (the desktop\'s only way to it); a followed channel\'s tab sends joining to the web app', async ($, on) => {
  const thread = { thread: { id: 't1', title: 'Fix the build' }, messages: [], has_older: false, older_count: 0 }
  const { calls, clock } = engine(on, {
    answer: c =>
      c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify({ ...OPS_THREADS, channel_id: CH_FOLLOW })) : undefined,
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'open:t1', link: { href: 'https://einweave.invalid/t1' } } as never)
  await clock.settle()
  expect(await ui.find({ key: 'take:t1' })).toBeUndefined()
  await ui.press({ key: 'release:t1' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'release').map(c => c.args)).toEqual([{ ref: 't1' }])
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_FOLLOW}`, link: { href: `https://einweave.invalid/ch%3A${CH_FOLLOW}` } } as never)
  await clock.settle()
  expect(await findRun(ui, 'Following, not a member: join in the web app to take.')).toBeDefined()
  expect((await ui.findAll({ type: 'Button' })).some(b => String(b.key).startsWith('join'))).toBe(false)
  expect(calls.some(c => c.tool === 'join_channel')).toBe(false)
  await ui.unmount()
})

test('the button standard: full strength only for the shown tab and the one thing to do; all else dim (a desktop draws no variant)', async ($, on) => {
  const old = '1900-01-01T00:00:00.000Z'
  const top = WAITING.waiting!.top.map(w => (w.threadId === T_OLD ? { ...w, quietSince: old } : w))
  const thread = (id: string) => ({ thread: { id, title: id }, messages: [], has_older: false, older_count: 0 })
  const { clock } = engine(on, {
    polled: { ...WAITING, holds: [{ threadId: T_NEW, title: 'Newer ask' }], waiting: { ...WAITING.waiting!, top } },
    answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread(String(c.args.thread_id)))) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const full = async () => (await ui.findAll({ type: 'Button' })).filter(b => !(b.props as { dimColor?: boolean }).dimColor).map(b => String(b.key))
  expect(await full()).toEqual(['tab:inbox'])
  // A thread not held: Take is the one thing to do. One held: nothing is (Release gives it up).
  await ui.press({ key: `open:${T_CH}`, link: { href: `https://einweave.invalid/${T_CH}` } } as never)
  await clock.settle()
  expect(await full()).toEqual([`tab:${T_CH}`, `take:${T_CH}`])
  await ui.press({ key: 'tab:inbox' })
  await ui.press({ key: `open:${T_NEW}`, link: { href: `https://einweave.invalid/${T_NEW}` } } as never)
  await clock.settle()
  expect(await full()).toEqual([`tab:${T_NEW}`])
  await ui.unmount()
})

test('the band lists what is aimed at you (board Main): #channel brand, the title, why amber; View opens the pane on its tab, Take takes it', async ($, on) => {
  const thread = { thread: { id: T_NEW, title: 'Newer ask' }, messages: [], has_older: false, older_count: 0 }
  const { calls, pane, clock } = engine(on, {
    polled: WAITING,
    now: Date.parse('2026-10-30T10:00:00.000Z'),
    answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : c.tool === 'take' ? text('This session now holds Older ask.') : undefined),
  })
  await start($, clock)
  const band = await $.ui.mount(BAND)
  // Addressed only: taken part in, and the channel tier, wait in the pane.
  const rows = (await band.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('band-view:'))
  expect(rows).toEqual([`band-view:${T_NEW}`])
  expect(await band.find({ key: `band:${T_NEW}` })).toMatchObject({ text: expect.stringMatching(/^#ops\s*↳\s*Newer ask\s*addressed to you · unheld/) })
  expect(await findRun(band, 'addressed to you · unheld')).toMatchObject({ props: { color: '#e8b04a' } })
  await band.press({ key: `band-view:${T_NEW}` })
  await clock.settle()
  expect(pane).toMatchObject({ up: true, opens: 1 })
  expect(calls.filter(c => c.tool === 'ui_thread').map(c => c.args)).toEqual([{ thread_id: T_NEW }])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  shownPill(await ui.find({ key: `tab:${T_NEW}` }))
  await ui.unmount()
  await band.press({ key: `band-take:${T_NEW}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: T_NEW }])
  await band.unmount()
})

test('an ask quiet a day or more leaves the band (it waits in the pane): the band is for what needs you now', async ($, on) => {
  // Newer ask was last active 2026-10-30 09:50: in the band until 09:50 the next day, not after.
  const { clock } = engine(on, { polled: WAITING, now: Date.parse('2026-10-31T09:49:00.000Z') })
  await start($, clock)
  const band = await $.ui.mount(BAND)
  expect((await band.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('band-view:'))).toEqual([`band-view:${T_NEW}`])
  await band.unmount()
  await clock.advance(60_000)
  const later = await $.ui.mount(BAND)
  expect((await later.findAll({ type: 'Button' })).map(b => String(b.key)).filter(k => k.startsWith('band-view:'))).toEqual([])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: `open:${T_NEW}` })).toBeDefined()
  await ui.unmount()
  await later.unmount()
})

test('a held thread\'s tab is live (board ThreadTab): read again every 15 s while shown, and says so; no Refresh', async ($, on) => {
  const thread = { thread: { id: 't1', title: 'Fix the build' }, messages: [], has_older: false, older_count: 0 }
  // Connected, then a drop still retrying (the tabs stay): the stamp says live only while replies can arrive.
  let dropped = false
  const { calls, clock } = engine(on, {
    get polled() {
      return dropped ? { ...SNAP, connection: { state: 'disconnected' as const, detail: 'disconnected (reconnect attempt 1, in 2s)' } } : SNAP
    },
    answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(thread)) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'open:t1' })
  await clock.settle()
  expect(await findRun(ui, 'held by you · replies come here')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect(await findRun(ui, '● ')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect(await findRun(ui, 'live')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, '○ reconnecting')).toBeUndefined()
  expect(await ui.find({ key: 'refresh:t1' })).toBeUndefined()
  const reads = () => calls.filter(c => c.tool === 'ui_thread').length
  expect(reads()).toBe(1)
  await clock.advance(15_100)
  expect(reads()).toBe(2)
  // The connection drops, still retrying: the tab stays, and its stamp stops saying live.
  // The minute poll (at 60 s) reads the drop; inside the band's grace it is "reconnecting", the tabs kept.
  dropped = true
  await clock.advance(45_500)
  expect(await findRun(ui, '○ reconnecting')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'live')).toBeUndefined()
  // Not shown: not read.
  const before = reads()
  await ui.press({ key: 'tab:inbox' })
  await clock.advance(30_100)
  expect(reads()).toBe(before)
  await ui.unmount()
})

test('the Session tab is the canvas\'s label / value grid, with Disconnect and Sign out', async ($, on) => {
  const { calls, clock } = engine(on)
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:session' })
  expect(await ui.find({ key: 'row:state' })).toMatchObject({ text: expect.stringMatching(/^State\s*● connected$/) })
  expect(await findRun(ui, '● connected')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect(await ui.find({ key: 'row:agent' })).toMatchObject({ text: expect.stringMatching(/^Agent\s*@bellman$/) })
  expect(await ui.find({ key: 'row:plugin' })).toMatchObject({ text: expect.stringMatching(/^Plugin\s*0\.38\.0$/) })
  expect(await findRun(ui, 'State')).toMatchObject({ props: { dimColor: true } })
  await ui.press({ key: 'disconnect' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'disconnect').length).toBe(1)
  expect(await ui.find({ key: 'logout' })).toMatchObject({ props: { label: 'Sign out', dimColor: true } })
  await ui.unmount()
})

// 2026-12-29: one stray Enter on Sign out disconnected every window of a machine and released its 29 threads.
// Red: send on the first press; answer the question with the button that opened it; keep it open across tabs.
test('Sign out asks first: a second press, Cancel and a tab change send nothing, only the answer does', async ($, on) => {
  const { calls, clock } = engine(on)
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'terminal' })
  const sent = () => calls.filter(c => c.tool === 'logout')
  const open = async () => !!(await ui.find({ key: 'logout-yes' }))
  await ui.press({ key: 'tab:session' })
  expect(await open()).toBe(false)
  await ui.press({ key: 'logout' })
  await clock.settle()
  expect(await open()).toBe(true)
  expect(await findRun(ui, 'Every @bellman window here disconnects')).toBeDefined()
  // Cancel comes first: Tab from Sign out lands there.
  expect((await ui.findAll({ type: 'Button' })).map(b => b.key).filter(k => k?.startsWith('logout'))).toEqual(['logout', 'logout-cancel', 'logout-yes'])
  await ui.press({ key: 'logout' })
  await clock.settle()
  expect(await open()).toBe(false)
  await ui.press({ key: 'logout' })
  await ui.press({ key: 'logout-cancel' })
  await clock.settle()
  expect(await open()).toBe(false)
  await ui.press({ key: 'logout' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'tab:session' })
  await clock.settle()
  expect(await open()).toBe(false)
  expect(sent()).toEqual([])
  await ui.press({ key: 'logout' })
  await ui.press({ key: 'logout-yes' })
  await clock.settle()
  expect(sent()).toEqual([{ tool: 'logout', args: {} }])
  expect(await open()).toBe(false)
  await ui.unmount()
})

// Red: no showBox → on a short pane the question opens below the fold and Sign out looks dead.
test('a short pane scrolls the opened question into view, its button still showing', async ($, on) => {
  const { clock } = engine(on)
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 18 } } })
  await ui.press({ key: 'tab:session' })
  await clock.settle()
  await ui.press({ key: 'logout' })
  await clock.settle()
  // Text rows are drawn only inside the window (a button's row always is): the last row of the box says it is there.
  expect(await findRun(ui, '/einweave:login signs in again')).toBeDefined()
  expect(await findRun(ui, 'Sign out this machine?')).toBeDefined()
  await ui.unmount()
})

// Red: no showBox for Scope → the checklist's end stays under the fold once its channels are in.
test('a short pane shows the Scope checklist to its end once the channels have loaded', async ($, on) => {
  const { clock } = engine(on, { polled: SCOPED, answer: ({ tool }) => (tool === 'ui_channels' ? CHANNELS_ANSWER : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } })
  await ui.press({ key: 'tab:session' })
  await ui.press({ key: 'scope' })
  await clock.settle()
  expect(await findRun(ui, 'no changes')).toBeDefined()
  await ui.unmount()
})

// Red: close before the answer is read → a refused sign-out looks done.
test('a refused sign-out says why and keeps the question', async ($, on) => {
  const { toasts, clock } = engine(on, { answer: ({ tool }) => (tool === 'logout' ? { ...text('einweave API error 503: try again'), isError: true } : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...TALL, surface: 'vscode' })
  await ui.press({ key: 'tab:session' })
  await ui.press({ key: 'logout' })
  await ui.press({ key: 'logout-yes' })
  await clock.settle()
  expect(toasts.at(-1)).toBe('einweave API error 503: try again')
  expect(await ui.find({ key: 'logout-yes' })).toBeDefined()
  await ui.unmount()
})

// 1b-2 (board "Session view, local layer", option A): the Sessions tab reads `GET /machine` on the mod server.
const SOCKET = '/tmp/ew/m1.sock'
const machineBody = (hiddenBy: string | null) => ({
  sessions: [
    { id: 'me1', name: 'coordinator', online: true, kind: 'gateway', folder: 'bridge', branch: 'main', activity: { state: 'working', since: '2026-10-30T09:59:00.000Z' }, holds: { title: null, count: 7 }, me: true },
    { id: 's2', name: 'keyboard', online: true, folder: 'turbo', branch: 'kb', activity: { state: 'needs_you', since: '2026-10-30T06:00:00.000Z' }, holds: { title: null, count: 1 } },
    { id: 's3', name: 'far away', online: true, folder: 'bridge', activity: { state: 'idle', since: '2026-10-30T09:00:00.000Z' }, holds: { title: null, count: 0 } },
    { id: 's4', name: 'closed one', online: false, holds: { title: null, count: 2 } },
  ],
  local: [
    { key: 'c1', title: 'coordinator', folder: 'bridge', path: '/w/bridge', branch: null, kind: 'interactive', status: 'busy', einweave: 'session', sessionId: 'me1', detail: null, hiddenBy: null },
    { key: 'c2', title: 'csp review', folder: 'vacanz.web', path: '/w/vacanz.web', branch: '4629-csp', kind: 'interactive', status: 'idle', einweave: 'local', sessionId: null, detail: null, hiddenBy },
    { key: 'c3', title: 'aios', folder: 'aios', path: '/w/aios', branch: null, kind: 'interactive', status: 'idle', einweave: 'older', sessionId: null, detail: '0.57.1', hiddenBy: null },
    { key: 'c5', title: 'Magnio', folder: 'aios', path: '/w/aios', branch: 'main', kind: 'interactive', status: 'idle', einweave: 'offline', sessionId: null, detail: 'disconnected · 0.54.0', hiddenBy: null },
  ],
})

test('1b-2: the Sessions tab reads /machine on the mod server: sessions by what they do (▪ on this machine), then the windows einweave cannot reach; Hide posts /machine-hide and reads again', async ($, on) => {
  let hidden: string | null = null
  const hides: unknown[] = []
  const reads: string[] = []
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/machine') {
      reads.push(String(e.init?.socketPath))
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(machineBody(hidden)) } }
    }
    if (e.url === 'http://einweave/machine-hide') {
      const b = JSON.parse(String(e.init?.body))
      hides.push(b)
      hidden = b.hidden ? b.path : null
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  const { calls, clock, toasts } = engine(on, { polled: { ...WAITING, modSocket: SOCKET, sessions: [{ id: 's2', online: true }, { id: 's3', online: true }, { id: 's4', online: false }] }, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 60 } } })
  // The tab counts every session of the agent before it is read: the snapshot's others and this one.
  expect(await ui.find({ key: 'tab:sessions' })).toMatchObject({ props: { label: ' Sessions 4 ' } })
  await ui.press({ key: 'tab:sessions' })
  await clock.settle()
  expect(reads).toEqual([SOCKET])
  // No MCP tool reads it: what Claude sees of this machine goes through list_sessions and its switch.
  expect(calls.filter(c => c.tool.startsWith('ui_') && c.tool !== 'ui_state')).toEqual([])
  for (const h of ['Needs you 1', 'Working 1', 'Idle 1', 'Offline 1', 'Not on einweave 1', 'On einweave, not matched 2']) expect(await findRun(ui, h), h).toBeDefined()
  const recs = async () => (await ui.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => k.startsWith('rec:'))
  // Board "Sessions tab — sections fold": Needs you and Working open, the rest folded with their counts.
  // Red: every section open by default → all six records here.
  expect(await recs()).toEqual(['rec:s:s2', 'rec:s:me1'])
  expect(await ui.find({ key: 'fold:sessions:idle' })).toMatchObject({ props: { label: 'Open Idle 1' } })
  expect(await ui.find({ key: 'fold:sessions:working' })).toMatchObject({ props: { label: 'Fold Working 1' } })
  for (const k of ['idle', 'offline', 'local', 'unmatched']) {
    await ui.press({ key: `fold:sessions:${k}` })
    await clock.settle()
  }
  // Needs you first, as the Hand over picker orders them; this window marked; ▪ only where a window here runs it.
  expect(await recs()).toEqual(['rec:s:s2', 'rec:s:me1', 'rec:s:s3', 'rec:s:s4', 'rec:l:c2', 'rec:l:c3', 'rec:l:c5'])
  // What you opened stays open: the pane drawn again (a reload) shows the same.
  // Red: keep the fold in the frame, not `unfolded` → folded again.
  await ui.unmount()
  const again = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 60 } } })
  expect((await again.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => k.startsWith('rec:'))).toHaveLength(7)
  await again.press({ key: 'fold:sessions:working' })
  await clock.settle()
  expect((await again.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => k.startsWith('rec:'))).not.toContain('rec:s:me1')
  await again.press({ key: 'fold:sessions:working' })
  await clock.settle()
  await again.unmount()
  const ui2 = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 60 } } })
  // The state leads the second line: a narrow pane cuts the folder, never why (live 2026-12-12: "einw…").
  expect(await ui2.find({ key: 'rec:s:s2' })).toMatchObject({ text: expect.stringContaining('needs you') })
  expect(String((await ui2.find({ key: 'rec:s:s2' }))?.text)).toMatch(/keyboard  needs you/)
  expect(await findRun(ui2, '▪ ')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect((await ui2.findAll({ type: 'Text' })).filter((t: any) => t.text === '▪ ')).toHaveLength(1)
  expect(await findRun(ui2, ' (this window)')).toBeDefined()
  expect(await ui2.find({ key: 'rec:l:c2' })).toMatchObject({ text: expect.stringContaining('csp review  idle · vacanz.web · 4629-csp') })
  expect(await ui2.find({ key: 'rec:l:c3' })).toMatchObject({ text: expect.stringContaining('aios  older plugin 0.57.1 · idle · aios') })
  // "not connected" already says disconnected; another state (standby) would stay. Red: no strip → "· disconnected ·".
  expect(await ui2.find({ key: 'rec:l:c5' })).toMatchObject({ text: expect.stringContaining('Magnio  not connected · 0.54.0 · idle · aios · main') })
  // Hide: the folder, over the mod server (never a tool); read again, the row says so.
  await ui2.press({ key: 'hide:l:c2' })
  await clock.settle()
  expect(hides).toEqual([{ path: '/w/vacanz.web', hidden: true }])
  expect(calls.filter(c => c.tool !== 'ui_state')).toEqual([])
  expect(toasts.at(-1)).toBe('Windows in this folder are hidden from Claude on this machine.')
  expect(reads).toHaveLength(2)
  expect(await findRun(ui2, 'hidden from Claude')).toMatchObject({ props: { color: '#e8b04a' } })
  // Show names the folder that hides the row (here a parent, /w), not the row's own: else it would change nothing.
  // Red: post `l.path` → { path: '/w/vacanz.web' }.
  hidden = '/w'
  await ui2.press({ key: 'tab:sessions' })
  await clock.settle()
  await ui2.press({ key: 'hide:l:c2' })
  await clock.settle()
  expect(hides.at(-1)).toEqual({ path: '/w', hidden: false })
  expect(toasts.at(-1)).toBe('Claude can see windows in /w again.')
  await ui2.unmount()
})

test('1b-2: no mod server: the Sessions tab says it needs one, and the Session tab has no Others switch', async ($, on) => {
  on('http.fetch', () => {
    throw new Error('no fetch without a socket')
  })
  const { clock } = engine(on, { polled: { ...WAITING, seesLocal: { on: false, set: false } } })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:sessions' })
  await clock.settle()
  expect(await findRun(ui, /^This window has no mod server yet/)).toBeDefined()
  await ui.press({ key: 'tab:session' })
  expect(await ui.find({ key: 'row:others' })).toBeUndefined()
  await ui.unmount()
})

// Red: drop the row → no `others`; read `set` the wrong way → the note says "set here"; draw one mark for both → [x] is
// gone; post the value it shows → {on: true} again; say it flipped on a refusal → the message is not the reason.
test('the Session tab\'s Others tick: one press flips it for this window; the mark follows the server; a refusal says why', async ($, on) => {
  const posted: unknown[] = []
  let refuse = false
  const polled = { ...WAITING, modSocket: SOCKET, seesLocal: { on: true, set: false }, session: { ...WAITING.session, kind: 'gateway' } }
  on('http.fetch', (_$, e) => {
    if (e.url.endsWith('/state')) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ rev: 1, ...polled }) } }
    if (!e.url.endsWith('/machine-sees')) return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    const body = JSON.parse(String(e.init?.body)) as { on: boolean }
    posted.push(body)
    if (refuse) return { value: { status: 409, ok: false, headers: {}, text: '{"error":"no Claude Code process"}' } }
    polled.seesLocal = { on: body.on, set: true }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  const { clock, toasts } = engine(on, { polled })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 60 } } })
  await ui.press({ key: 'tab:session' })
  const label = async () => ((await ui.find({ key: 'others' })) as { props: { label: string } } | undefined)?.props.label
  expect(await label()).toBe('[x] Claude sees other windows')
  expect(await findRun(ui, '[x]')).toMatchObject({ props: { color: '#4cc3ad' } })
  expect(await findRun(ui, /^Others: default for a gateway: on\./)).toBeDefined()
  expect(await findRun(ui, /Other windows keep/)).toBeDefined()
  await ui.press({ key: 'others' })
  await clock.settle()
  expect(posted).toEqual([{ on: false }])
  expect(toasts.at(-1)).toBe('In this window, Claude sees only einweave sessions.')
  expect(await label()).toBe('[ ] Claude sees other windows')
  expect(await findRun(ui, '[ ]')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, '[x]')).toBeUndefined()
  expect(await findRun(ui, /^Others: set here\./)).toBeDefined()
  await ui.press({ key: 'others' })
  await clock.settle()
  expect(posted.at(-1)).toEqual({ on: true })
  expect(toasts.at(-1)).toBe("In this window, Claude also sees this machine's other windows.")
  refuse = true
  await ui.press({ key: 'others' })
  await clock.settle()
  expect(posted.at(-1)).toEqual({ on: false })
  expect(toasts.at(-1)).toBe('no Claude Code process')
  expect(await label()).toBe('[x] Claude sees other windows')
  await ui.unmount()
  // The mobile surface shows settings and edits none.
  const m = await $.ui.mount({ ...PANE, surface: 'mobile' })
  await m.press({ key: 'tab:session' })
  expect(await m.find({ key: 'others' })).toBeUndefined()
  await m.unmount()
})

/** Board ThreadTab, layout A: a root, a long post, a reply this agent sent, and two new ones. */
const LONG = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')
const THREAD_A = {
  thread: { id: T_OLD, title: 'Older ask', kind: 'question', status: 'open' },
  channel_id: 'c',
  channel: 'ops',
  messages: [
    // The server's doc, as ui_thread hands it over (RFC-034 D6): the mod draws it and parses nothing.
    { sender: 'Kevin', senderId: 'kevin', content: 'Can I take the NAS at **14:00**?', doc: [['p', 0, 'Can I take the NAS at ', ['strong', 0, '14:00'], '?']], type: 'question', ts: '2026-10-30T08:00:00.000Z', seq: 1, own: false, new: false, root: true },
    { sender: 'Brian', content: LONG, type: 'text', ts: '2026-10-30T08:05:00.000Z', seq: 30, own: false, new: false },
    { sender: 'Bellman', senderId: 'bellman', content: 'On it: see https://example.com/x', doc: [['p', 0, 'On it: see ', ['a', { href: 'https://example.com/x' }, 'https://example.com/x']]], type: 'text', ts: '2026-10-30T08:06:00.000Z', seq: 31, own: true, new: false },
    { sender: 'Kevin', content: 'thanks', type: 'text', ts: '2026-10-30T08:07:00.000Z', seq: 32, own: false, new: true },
    { sender: 'Kevin', content: 'one more', type: 'text', ts: '2026-10-30T08:08:00.000Z', seq: 33, own: false, new: true },
  ],
  has_older: true,
  older_count: 25,
}
/** The body window's inner Box: its negative bottom margin is how far up the window is (any tab). */
const offOf = async (ui: { find(q: object): Promise<{ children: unknown[] } | undefined> }) =>
  -Number(((await ui.find({ key: `body:${T_OLD}` }))?.children[0] as { props: { marginBottom: number } }).props.marginBottom)
// `offset` where the engine would put its window (moved by `by`): the mod holds it one row in instead.
const scrollEv = (by: number) => ({ component: 'Pane', requestId: 'einweave', offset: Math.max(0, 1 + by), by, bodyRows: 30, contentRows: 32, origin: { kind: 'person' } }) as never

test('layout A, docked: posts in chat order under a pinned header and footer, the tree the window plus a spacer row each end', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  // Pinned: name 1, gap 1, tabs 1, rule 1, thread header 3 (title, hold, rule), key bar 2 (rule, keys) = 9; 26 rows leave 17.
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 26 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await ui.find({ key: 'pane' })).toMatchObject({ props: { height: 26 + 2 } })
  // The gap under the name is drawn here too, the row `pinned` counts for it.
  expect(await ui.find({ key: 'gap:tabs' })).toMatchObject({ props: { height: 1 } })
  const keys = async () => (await ui.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => k.startsWith(`post:${T_OLD}:`))
  // Only what meets the window is drawn: 17 rows of 22 leave the root above it (a long thread stays cheap per tick).
  expect(await keys()).toEqual(['s30', 's31', 's32', 's33'].map(k => `post:${T_OLD}:${k}`))
  // Overflowing: bottom-anchored, the newest at the window's foot.
  expect(await ui.find({ key: `body:${T_OLD}` })).toMatchObject({ props: { justifyContent: 'flex-end' } })
  await ui.unmount()
  // Room for all 22 rows: every post, in chat order.
  ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 40 } } })
  await clock.settle()
  expect(await keys()).toEqual(['root', 's30', 's31', 's32', 's33'].map(k => `post:${T_OLD}:${k}`))
  expect(await ui.find({ key: `tail:${T_OLD}` })).toBeUndefined()
  // It fits: the posts start under the header, not pushed to the foot with empty rows above (Jörgen 2026-11-04).
  expect(await ui.find({ key: `body:${T_OLD}` })).toMatchObject({ props: { justifyContent: 'flex-start' } })
  // Own posts blue with (you); new ones say so in the brand, bold.
  expect(await findRun(ui, 'Bellman (you)')).toMatchObject({ props: { color: PALETTE.blue, weight: 'bold' } })
  // Others in their own colour by id; one without an id (an older plugin) stays plain bold.
  expect(await findRun(ui, 'Kevin')).toMatchObject({ props: { color: senderColor('kevin'), weight: 'bold' } })
  expect((await findRun(ui, 'Brian'))?.props.color).toBeUndefined()
  expect(await ui.findAll({ type: 'Text', text: /^new$/ })).toHaveLength(2)
  expect(await findRun(ui, /^new$/)).toMatchObject({ props: { color: PALETTE.brand, weight: 'bold' } })
  // Post text is our own lines: bold run, link run, each line one row.
  expect(await findRun(ui, '14:00')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'https://example.com/x')).toMatchObject({ props: { color: PALETTE.blue, underline: true } })
  // A terminal that draws links needs no Option-click hint.
  expect(await findRun(ui, /click a URL/)).toBeUndefined()
  // A link is the kit's Link on the terminal too (an OSC 8 link), not coloured text alone.
  expect((await ui.findAll({ type: 'Link' })).map(l => (l.props as { href?: string }).href)).toContain('https://example.com/x')
  // The long post capped at 6 lines, a "more" row after them.
  expect((await ui.findAll({ type: 'Box' })).filter(b => String(b.key).startsWith(`ln:${T_OLD}:s30:`))).toHaveLength(6)
  expect(await ui.find({ key: `more:${T_OLD}:s30` })).toMatchObject({ props: { label: '▸ 4 more lines', dimColor: true } })
  // Under the root: how many older replies, and Load older.
  expect(await findRun(ui, '25 older replies')).toMatchObject({ props: { dimColor: true } })
  expect(await ui.find({ key: `older:${T_OLD}` })).toMatchObject({ props: { label: 'Load 20 older ↑' } })
  // Chrome A (Jörgen 2026-11-01): #channel in the brand before the title; a rule under the header and over the
  // key bar, the posts between; the key bar ends read-only. The long sentence lives on the Session tab.
  expect(await findRun(ui, '#ops')).toMatchObject({ props: { color: PALETTE.brand } })
  const order = (await ui.findAll({})).map(n => String(n.key)).filter(k => ['rule:head', `body:${T_OLD}`, 'rule:foot', `keys:${T_OLD}`].includes(k))
  expect(order).toEqual(['rule:head', `body:${T_OLD}`, 'rule:foot', `keys:${T_OLD}`])
  expect(await findRun(ui, 'read-only')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, /Read-only · no tokens/)).toBeUndefined()
  await ui.press({ key: 'tab:session' })
  expect(await proseOf(ui, 'note')).toEqual({ text: 'Thread tabs are read-only and cost no tokens. new stays new until it reaches Claude.', props: expect.objectContaining({ dimColor: true }) })
  await ui.unmount()
})

test('layout A: opens at the first new post (else the newest); the wheel moves its own window and leaves the engine its own; the top edge loads older', async ($, on) => {
  // The engine beneath: reached only when the plugin hands the engine's own window on.
  const offsets: number[] = []
  on('ui.scroll', ($, e) => {
    offsets.push(e.offset)
    return {}
  })
  const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(c.args.before_seq ? { ...THREAD_A, messages: [THREAD_A.messages[0], { sender: 'Kevin', content: 'older one', type: 'text', ts: null, seq: 10 }], has_older: true, older_count: 5 } : THREAD_A)) : undefined) })
  await start($, clock)
  // Pinned: name 1, gap 1, tabs 1, rule 1, thread header 3, key bar 2 = 9; a 13-row body leaves 4.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 13 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  // Rows: root 2, gap 2, s30 9, s31 3, s32 3, s33 3 = 22; s32's sender row is row 17: 22 - 4 - 17 up from the end.
  expect(await offOf(ui)).toBe(1)
  expect(await $.ui.scroll(scrollEv(-2))).toEqual({})
  expect(await offOf(ui)).toBe(3)
  await $.ui.scroll(scrollEv(100))
  expect(await offOf(ui)).toBe(0)
  expect(calls.filter(c => c.tool === 'ui_thread' && c.args.before_seq)).toEqual([])
  await $.ui.scroll(scrollEv(-100))
  await clock.settle()
  expect(await offOf(ui)).toBe(22 - 4)
  expect(offsets).toEqual([])
  expect(calls.filter(c => c.tool === 'ui_thread' && c.args.before_seq).map(c => c.args)).toEqual([{ thread_id: T_OLD, before_seq: 30, limit: 20 }])
  expect(await ui.find({ key: `post:${T_OLD}:s10` })).toBeDefined()
  expect(await findRun(ui, '5 older replies')).toBeDefined()
  // A fresh read (↻, or a held thread's live one) brings the newest page again: the older page stays.
  await ui.press({ key: `refresh:${T_OLD}` })
  await clock.settle()
  expect(await ui.find({ key: `post:${T_OLD}:s10` })).toBeDefined()
  expect(await findRun(ui, '5 older replies')).toBeDefined()
  await ui.unmount()
})

test('layout A: × forgets the place: View opens the tab again where it lands, not where it was left', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 13 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await offOf(ui)).toBe(1)
  await $.ui.scroll(scrollEv(-100))
  expect(await offOf(ui)).toBe(22 - 4)
  await ui.press({ key: `close:${T_OLD}` })
  await clock.settle()
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await offOf(ui)).toBe(1)
  await ui.unmount()
})

test('layout A: "more" opens a capped post in place; inline (or on a desktop) the posts flow and the surface scrolls them', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  await ui.press({ key: `more:${T_OLD}:s30` })
  expect((await ui.findAll({ type: 'Box' })).filter(b => String(b.key).startsWith(`ln:${T_OLD}:s30:`))).toHaveLength(10)
  expect(await ui.find({ key: `more:${T_OLD}:s30` })).toBeUndefined()
  await ui.unmount()
  // Inline the frame fits the tree: while everything fits it flows (no window, no spare rows); once it does not,
  // the same window as docked, the head and key bar pinned (one shell).
  const inline = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, placement: 'inline', scroll: { offset: 0, bodyRows: 40 } } })
  expect((await inline.find({ key: 'pane' }))?.props).not.toHaveProperty('height')
  expect((await inline.find({ key: `body:${T_OLD}` }))?.props).not.toHaveProperty('height')
  expect(await inline.find({ key: `ln:${T_OLD}:root:0` })).toBeDefined()
  await inline.unmount()
  // Inline the tree is exactly the frame: rows past it the engine draws as its own "n more" (live 2026-11-04),
  // so no spare rows there.
  const short = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, placement: 'inline', scroll: { offset: 0, bodyRows: 14 } } })
  expect(await short.find({ key: 'pane' })).toMatchObject({ props: { height: 14 } })
  expect(await short.find({ key: 'spacer:end' })).toBeUndefined()
  expect(await short.find({ key: `body:${T_OLD}` })).toMatchObject({ props: { height: 14 - 9 } })
  expect(await short.find({ key: `keys:${T_OLD}` })).toBeDefined()
  await short.unmount()
  // Shorter than the pinned parts (9) and 3 rows of body: it flows, and the engine scrolls all of it, docked or not.
  for (const placement of ['inline', 'dock'] as const) {
    const tiny = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, placement, scroll: { offset: 0, bodyRows: 11 } } })
    expect((await tiny.find({ key: 'pane' }))?.props, placement).not.toHaveProperty('height')
    expect((await tiny.find({ key: `body:${T_OLD}` }))?.props, placement).not.toHaveProperty('height')
    expect(await tiny.find({ key: `keys:${T_OLD}` }), placement).toBeDefined()
    await tiny.unmount()
  }
  const desk = await $.ui.mount({ ...PANE, surface: 'vscode' })
  // A desktop draws the same lines from the doc, never the kit's Markdown over `content` (RFC-034 D6); links are the kit's Link.
  expect(await desk.find({ key: `md:${T_OLD}:root` })).toBeUndefined()
  expect(await desk.find({ type: 'Markdown', text: /14:00/ })).toBeUndefined()
  expect(await desk.find({ key: `ln:${T_OLD}:root:0` })).toBeDefined()
  expect(await findRun(desk, '14:00')).toMatchObject({ props: { weight: 'bold' } })
  expect((await desk.findAll({ type: 'Link' })).map(l => (l.props as { href?: string }).href)).toContain('https://example.com/x')
  await desk.unmount()
})

test('layout A: the spacers follow the window, so whatever row it opens on it shows exactly the pane (no top spacer before the first scroll); the wheel leaves the engine its own window', async ($, on) => {
  const offsets: number[] = []
  on('ui.scroll', ($, e) => {
    offsets.push(e.offset)
    return {}
  })
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  for (const [offset, top, end] of [[0, undefined, 2], [1, 1, 1], [2, 2, undefined]] as const) {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset, bodyRows: 16 } } })
    if (!offset) await ui.press({ key: `open:${T_OLD}` })
    await clock.settle()
    expect((await ui.find({ key: 'spacer:top' }))?.props.height).toBe(top)
    expect((await ui.find({ key: 'spacer:end' }))?.props.height).toBe(end)
    // Wherever it was, the wheel keeps it there: a commit, even to row 0, let the engine show a row off the tree drawn.
    await $.ui.scroll({ ...(scrollEv(-1) as object), offset: offset + 1 } as never)
    expect(offsets).toEqual([])
    await ui.unmount()
  }
})

// ── The pane's one shell: every tab the same (plan 2026-11-04-mod-pinned-every-tab-plan.md) ──────────────

/** The keys of the shell's parts, top to bottom, as drawn. */
const shellOrder = async (ui: { findAll(q: object): Promise<{ key?: unknown }[]> }, id: string) =>
  (await ui.findAll({})).map(n => String(n.key)).filter(k => ['rule:tabs', 'rule:head', `body:${id}`, 'rule:foot', `keys:${id}`].includes(k))

test('every tab, docked, draws through the one shell: chrome and its head pinned, its body in the window, the key bar the last row', async ($, on) => {
  const HELD: UiSnapshot = { ...WAITING, holds: [{ threadId: T_OLD, title: 'Older ask', channel: 'ops', quietSince: null, unseenByModel: 0, lastBy: null }] }
  const { clock } = engine(on, {
    polled: HELD,
    now: Date.parse('2026-10-30T10:00:00.000Z'),
    answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify(OPS_THREADS)) : c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined),
  })
  await start($, clock)
  const rows = 24
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: rows } } })
  // Pinned: chrome 4 (name, gap, tabs, rule) + the tab's head + its rule 1 + the key bar 2 (rule, keys).
  const tabs: [string, string, number][] = [
    ['tab:inbox', 'inbox', 4],
    ['tab:held', 'held', 2],
    ['tab:channels', 'channels', 2],
    ['tab:sessions', 'sessions', 2],
    ['tab:session', 'session', 2],
  ]
  for (const [press, id, head] of tabs) {
    await ui.press({ key: press })
    await clock.settle()
    expect(await ui.find({ key: 'pane' }), id).toMatchObject({ props: { height: rows + 2 } })
    expect(await shellOrder(ui, id), id).toEqual(['rule:tabs', 'rule:head', `body:${id}`, 'rule:foot', `keys:${id}`])
    expect(await ui.find({ key: `body:${id}` }), id).toMatchObject({ props: { height: rows - (4 + head + 1 + 2), overflow: 'hidden' } })
  }
  // A channel tab and a thread tab: the same parts, in the same places.
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  expect(await shellOrder(ui, CH_OPS)).toEqual(['rule:tabs', 'rule:head', `body:${CH_OPS}`, 'rule:foot', `keys:${CH_OPS}`])
  // One opened tab already wraps the five fixed ones at 58 cells (53 + 1 + #ops 7 = 61): the chrome takes 5.
  expect(await ui.find({ key: `body:${CH_OPS}` })).toMatchObject({ props: { height: rows - (5 + 2 + 1 + 2) } })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await shellOrder(ui, T_OLD)).toEqual(['rule:tabs', 'rule:head', `body:${T_OLD}`, 'rule:foot', `keys:${T_OLD}`])
  // A thread's #channel and its stamp keep their cells; the title gives way (live 2026-11-04: "#einweave-bac").
  expect(await ui.find({ key: 'head:thread:lead:0' })).toMatchObject({ props: { flexShrink: 0 } })
  expect(await ui.find({ key: 'head:thread:right' })).toMatchObject({ props: { flexShrink: 0 } })
  // Two opened tabs: still two rows at 58 cells (Older ask × 13 joins #ops on the second): the chrome takes 5.
  expect(await ui.find({ key: `body:${T_OLD}` })).toMatchObject({ props: { height: rows - (5 + 2 + 1 + 2) } })
  await ui.unmount()
})

test('each tab\'s head: a title row (what it is, how fresh on the right) and a status line, as the thread tab\'s', async ($, on) => {
  const at = Date.parse('2026-10-30T10:00:00.000Z')
  const HELD: UiSnapshot = { ...WAITING, holds: [{ threadId: T_OLD, title: 'Older ask', channel: 'ops', quietSince: null, unseenByModel: 0, lastBy: null }] }
  const { clock } = engine(on, { polled: HELD, now: at, answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : c.tool === 'ui_channel' ? text(JSON.stringify(OPS_THREADS)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  expect(await findRun(ui, 'Held 1')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'live')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'held by you · replies to these come here')).toMatchObject({ props: { color: PALETTE.brand } })
  await ui.press({ key: 'tab:session' })
  expect(await findRun(ui, 'Session')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'connected')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, "@bellman · this window's einweave")).toMatchObject({ props: { dimColor: true } })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  const clock2 = (ms: number) => `${String(new Date(ms).getHours()).padStart(2, '0')}:${String(new Date(ms).getMinutes()).padStart(2, '0')}`
  expect(await findRun(ui, `Updated ${clock2(at)}`)).toMatchObject({ props: { dimColor: true } })
  await ui.press({ key: `open:ch:${CH_OPS}` })
  await clock.settle()
  expect(await findRun(ui, '#ops')).toMatchObject({ props: { color: PALETTE.brand, weight: 'bold' } })
  expect(await findRun(ui, '4 open')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, 'Open, then resolved. Latest activity first.')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, `Updated ${clock2(at)}`)).toBeDefined()
  // Only the title gives way in a short row: the count and the stamp keep their cells (live 2026-11-04).
  expect(await ui.find({ key: 'head:channel:title' })).toMatchObject({ props: { flexShrink: 1 } })
  expect(await ui.find({ key: 'head:channel:tail:0' })).toMatchObject({ props: { flexShrink: 0 } })
  expect(await ui.find({ key: 'head:channel:right' })).toMatchObject({ props: { flexShrink: 0 } })
  await ui.unmount()
})

test('the key bar at rest says the keys that work now: unfocused how to reach them, focused how to move; Session claims no enter', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { label: 'ctrl+x tab: keys', dimColor: true } })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, isFocused: true } })
  expect(await findRun(ui, 'tab: next · enter: open · esc: back')).toMatchObject({ props: { dimColor: true } })
  expect((await ui.find({ key: 'rest' }))?.props.label).toBeUndefined()
  await ui.press({ key: 'tab:session' })
  expect(await findRun(ui, 'tab: next · esc: back')).toMatchObject({ props: { dimColor: true } })
  await ui.unmount()
  // A desktop has no keyboard ring and no hotkeys: no hint there.
  const desk = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await desk.find({ key: 'rest' })).toBeUndefined()
  await desk.unmount()
})

/** Eight threads aimed at the person: the Inbox's body is the heading and 8 records of 3 rows (a blank, title, meta) = 25. */
const EIGHT = Array.from({ length: 8 }, (_, n) => ({ threadId: `t-${n + 1}`, title: `Ask ${n + 1}`, channel: 'ops', why: 'addressed' as const, hold: 'unheld' as const, quietSince: '2026-10-30T09:50:00.000Z' }))
const MANY: UiSnapshot = { ...SNAP, waiting: { forYou: 8, channel: 0, more: false, top: EIGHT } }
/** The Inbox's window: 20 rows less pinned 11 (chrome 4, field 4, rule, key bar 2) = 9 over 25 rows. */
const listOff = async (ui: { find(q: object): Promise<{ children: unknown[] } | undefined> }, id = 'inbox') =>
  -Number(((await ui.find({ key: `body:${id}` }))?.children[0] as { props: { marginBottom: number } }).props.marginBottom)

test('a list lands at its top, says what it hides at the key bar\'s right end, and the wheel moves it as it moves a thread', async ($, on) => {
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } })
  expect(await ui.find({ key: 'body:inbox' })).toMatchObject({ props: { height: 9, justifyContent: 'flex-end' } })
  expect(await listOff(ui)).toBe(25 - 9)
  expect(await findRun(ui, '↓ 16')).toMatchObject({ props: { dimColor: true } })
  // Every record is drawn, in the window or not: the keyboard's stops must all be there for Tab.
  expect(await ui.find({ key: 'open:t-8' })).toBeDefined()
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 4, by: 3, bodyRows: 20, contentRows: 22, origin: { kind: 'person' } } as never)
  expect(await listOff(ui)).toBe(25 - 9 - 3)
  expect(await findRun(ui, '↑ 3 · ↓ 13')).toBeDefined()
  await ui.unmount()
  // Everything fits: no cue, the body under the head.
  const tall = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 40 } } })
  expect(await tall.find({ key: 'body:inbox' })).toMatchObject({ props: { justifyContent: 'flex-start' } })
  expect(await findRun(tall, /^↓|^↑/)).toBeUndefined()
  await tall.unmount()
})

/** The bar as its module drew it, a character a row. */
const barOf = async (ui: { findAll(q: object): Promise<{ children: unknown[] }[]> }) => (await ui.findAll({ type: 'Text', in: 'bar' })).map(t => String(t.children[0])).join('')
const LEFT = { button: 'left', x: 0, in: 'bar' } as const
const FULL = { ...PANE, surface: 'terminal' as const, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } }

test('the scroll bar: the thumb is the window on the body; it drags past the bar\'s ends, a press on the track puts it there, an arrow moves a row and on while held', async ($, on) => {
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount(FULL)
  // 9 rows on 25: 16 hidden under it. The body a column narrower than the pane's parts, the bar in the margin.
  expect(await listOff(ui)).toBe(16)
  expect(await barOf(ui)).toBe('↑┃┃┃││││↓')
  expect(await ui.find({ key: 'body:inbox' })).toMatchObject({ props: { width: 60 - 2 - 1 } })
  expect(await ui.find({ key: 'barcol' })).toMatchObject({ props: { width: 1, marginLeft: 1, marginRight: -1 } })
  // The track: the thumb's middle goes under the pointer, and the press drags on from there.
  await ui.pointer({ ...LEFT, type: 'down', y: 6 })
  expect(await listOff(ui)).toBe(0)
  expect(await barOf(ui)).toBe('↑││││┃┃┃↓')
  await ui.pointer({ ...LEFT, type: 'move', y: 5 })
  expect(await listOff(ui)).toBe(4)
  await ui.pointer({ ...LEFT, type: 'move', y: -30 })
  expect(await listOff(ui)).toBe(16)
  await ui.pointer({ ...LEFT, type: 'up', y: -30 })
  // Let go: the pointer passing over moves nothing.
  await ui.pointer({ type: 'move', x: 0, y: 7, in: 'bar' })
  expect(await listOff(ui)).toBe(16)
  // The thumb itself: pressed it stays, dragged it goes with the pointer.
  await ui.pointer({ ...LEFT, type: 'down', y: 3 })
  expect(await listOff(ui)).toBe(16)
  await ui.pointer({ ...LEFT, type: 'move', y: 4 })
  expect(await listOff(ui)).toBe(12)
  // A release the terminal never told: a move with no button ends the drag.
  await ui.pointer({ type: 'move', x: 0, y: 5, in: 'bar' })
  await ui.pointer({ ...LEFT, type: 'move', y: 7 })
  expect(await listOff(ui)).toBe(12)
  // An arrow: a row at once, then a row a tick while held, none once let go.
  await ui.pointer({ ...LEFT, type: 'down', y: 8 })
  expect(await listOff(ui)).toBe(11)
  await ui.advance(240)
  expect(await listOff(ui)).toBe(11)
  await ui.advance(60)
  await ui.advance(60)
  expect(await listOff(ui)).toBe(9)
  await ui.pointer({ ...LEFT, type: 'up', y: 8 })
  await ui.advance(600)
  expect(await listOff(ui)).toBe(9)
  // Another button is not the bar's.
  await ui.pointer({ ...LEFT, button: 'right', type: 'down', y: 1 })
  expect(await listOff(ui)).toBe(9)
  // Mid-body the thumb is drawn on a whole row while its place is a fraction: pressed, out and back is where it was.
  await ui.pointer({ ...LEFT, type: 'down', y: 3 })
  await ui.pointer({ ...LEFT, type: 'move', y: 5 })
  await ui.pointer({ ...LEFT, type: 'move', y: 3 })
  expect(await listOff(ui)).toBe(9)
  await ui.pointer({ ...LEFT, type: 'up', y: 3 })
  // The wheel and the bar move one window.
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 0, by: -100, bodyRows: 20, contentRows: 22, origin: { kind: 'person' } } as never)
  expect(await barOf(ui)).toBe('↑┃┃┃││││↓')
  await ui.unmount()
})

test('the scroll bar is mounted once for every tab: nothing drawn where the body fits, a drag ends with its tab, a post for another tab moves nothing', async ($, on) => {
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount(FULL)
  const parents = async () => (await ui.findAll({ type: 'Box' })).map(b => String(b.key)).filter(k => ['win', 'barcol'].includes(k))
  expect(await parents()).toEqual(['win', 'barcol'])
  await ui.pointer({ ...LEFT, type: 'down', y: 3 })
  await ui.press({ key: 'tab:held' })
  // Same elements, same keys down to it, or the engine mounts another (which, live, never heard the pointer).
  expect(await parents()).toEqual(['win', 'barcol'])
  expect(await ui.find({ type: 'Client', key: 'bar' })).toBeDefined()
  expect(await barOf(ui)).toBe('')
  // The body keeps its width where no bar shows: nothing wraps anew as one comes or goes.
  expect(await ui.find({ key: 'body:held' })).toMatchObject({ props: { width: 60 - 2 - 1 } })
  await ui.press({ key: 'tab:inbox' })
  await ui.pointer({ ...LEFT, type: 'move', y: 7 })
  expect(await listOff(ui)).toBe(16)
  await ui.post({ tab: 'held', top: 9, seq: 1, held: false }, { in: 'bar' })
  await ui.post({ top: 9 }, { in: 'bar' })
  expect(await listOff(ui)).toBe(16)
  await ui.post({ tab: 'inbox', top: 9, seq: 1, held: false }, { in: 'bar' })
  expect(await listOff(ui)).toBe(16 - 9)
  // An arrow held as the tab changes stops with it, back on its tab too.
  await ui.pointer({ ...LEFT, type: 'down', y: 8 })
  expect(await listOff(ui)).toBe(6)
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'tab:inbox' })
  await ui.advance(600)
  expect(await listOff(ui)).toBe(6)
  await ui.unmount()
  // A desktop scrolls its own surface: no bar, no column kept for one.
  const desk = await $.ui.mount({ ...FULL, surface: 'desktop' })
  expect(await desk.find({ type: 'Client' })).toBeUndefined()
  await desk.unmount()
})

// The pane reads a dozen things to draw, each an await, and every move of the bar makes it draw again: the release
// often comes meanwhile. Lost, its answer never came and the thumb stayed where it was let go for good.
test('the scroll bar let go while the pane is still drawing: the window goes there, and the bar goes on following it', async ($, on) => {
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  // The draw stops at its read of the tabs until the bar's post has written the window's place. A post refused writes
  // none: the test then times out.
  let drawing = () => {}
  let written = () => {}
  let answered = () => {}
  let gate: Promise<void> | null = null
  let posting = false
  on('state.get', { key: 'tabs' }, async (_$, e, next) => {
    if (gate) {
      drawing()
      await gate
    }
    return next(e)
  })
  on('state.set', { key: 'scrolls' }, async (_$, e, next) => {
    const r = await next(e)
    if (posting) answered()
    else written()
    return r
  })
  await start($, clock)
  const ui = await $.ui.mount(FULL)
  const begun = new Promise<void>(r => (drawing = r))
  const wheeled = new Promise<void>(r => (written = r))
  gate = new Promise(r => (answered = r))
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 0, by: 1, bodyRows: 20, contentRows: 22, origin: { kind: 'person' }, pointer: { x: 1, y: 1 } } as never)
  await wheeled
  const redraw = ui.find({ key: 'keys:inbox' })
  await begun
  posting = true
  const posted = ui.post({ tab: 'inbox', top: 9, seq: 1, held: false }, { in: 'bar' })
  await gate
  gate = null
  await Promise.all([redraw, posted])
  expect(await listOff(ui)).toBe(16 - 9)
  await ui.unmount()
})

test('the scroll bar at a thread\'s top: where a load failed, its up arrow asks again, as the wheel does', async ($, on) => {
  const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? (c.args.before_seq ? { content: [], isError: true } : text(JSON.stringify(THREAD_A))) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 16 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  const older = () => calls.filter(c => c.tool === 'ui_thread' && c.args.before_seq).length
  const click = async (y: number) => {
    await ui.pointer({ ...LEFT, type: 'down', y })
    await ui.pointer({ ...LEFT, type: 'up', y })
    await clock.settle()
  }
  await ui.pointer({ ...LEFT, type: 'down', y: 5 })
  await ui.pointer({ ...LEFT, type: 'move', y: -9 })
  await ui.pointer({ ...LEFT, type: 'up', y: -9 })
  await clock.settle()
  expect(older()).toBe(1)
  await click(0)
  expect(older()).toBe(2)
  // A press on the thumb alone asks for nothing.
  await click(1)
  expect(older()).toBe(2)
  await ui.unmount()
})

test('the scroll bar on a thread: held at the top it loads nothing; let go there, the older replies come', async ($, on) => {
  const { calls, clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: WIDE, scroll: { offset: 0, bodyRows: 16 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  const older = () => calls.filter(c => c.tool === 'ui_thread' && c.args.before_seq).length
  await ui.pointer({ ...LEFT, type: 'down', y: 5 })
  await ui.pointer({ ...LEFT, type: 'move', y: -9 })
  await ui.pointer({ ...LEFT, type: 'move', y: 3 })
  await ui.pointer({ ...LEFT, type: 'move', y: -9 })
  await clock.settle()
  expect(await offOf(ui)).toBe(22 - 7)
  expect(older()).toBe(0)
  // Let go anywhere else it loads nothing.
  await ui.pointer({ ...LEFT, type: 'move', y: 3 })
  await ui.pointer({ ...LEFT, type: 'up', y: 3 })
  await clock.settle()
  expect(older()).toBe(0)
  await ui.pointer({ ...LEFT, type: 'down', y: 3 })
  await ui.pointer({ ...LEFT, type: 'move', y: -9 })
  await ui.pointer({ ...LEFT, type: 'up', y: -9 })
  await clock.settle()
  expect(older()).toBe(1)
  await ui.unmount()
})

test('the window follows the keyboard: a record the ring lands on outside it comes into view, the least move that shows it', async ($, on) => {
  ring(on)
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, isFocused: true, scroll: { offset: 0, bodyRows: 20 } } })
  expect(await listOff(ui)).toBe(16)
  // t-8: rows 22-24, the body's last: its foot at the window's foot.
  await focus($, 'mark:t-8')
  await clock.settle()
  expect(await listOff(ui)).toBe(0)
  expect(await findRun(ui, '↑ 16')).toBeDefined()
  // t-1, rows 1-3, opens For you: its heading (row 0) comes with it, so the window's top is the heading's.
  await focus($, 'mark:t-1')
  await clock.settle()
  expect(await listOff(ui)).toBe(25 - 9)
  expect(await findRun(ui, 'For you 8')).toBeDefined()
  expect(await findRun(ui, '↓ 16')).toBeDefined()
  expect(await findRun(ui, '↑ 1 · ↓ 15')).toBeUndefined()
  // t-2 is no section's first: the least move, its top at the window's top (row 4), the heading left above.
  await focus($, 'mark:t-8')
  await clock.settle()
  await focus($, 'mark:t-2')
  await clock.settle()
  expect(await listOff(ui)).toBe(25 - 9 - 4)
  // One already in view does not move it.
  await focus($, 'mark:t-3')
  await clock.settle()
  expect(await listOff(ui)).toBe(25 - 9 - 4)
  await ui.unmount()
})

test('on a list an arrow moves the keyboard a record, not the window; the wheel and page keys still scroll', async ($, on) => {
  ring(on)
  const { clock } = engine(on, { polled: MANY, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, isFocused: true, scroll: { offset: 0, bodyRows: 20 } } })
  await focus($, 'mark:t-1')
  await clock.settle()
  const top = await listOff(ui)
  const arrow = (by: number, more: object = {}) =>
    $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 1, by, bodyRows: 20, contentRows: 22, origin: { kind: 'person' }, ...more } as never)
  expect(await arrow(1)).toEqual({})
  await clock.settle()
  expect(await listOff(ui)).toBe(top)
  // The wheel (a pointer) and a page key scroll as before.
  await arrow(1, { pointer: { row: 3, column: 2 } })
  await clock.settle()
  expect(await listOff(ui)).toBe(top - 1)
  await arrow(9)
  await clock.settle()
  expect(await listOff(ui)).toBe(top - 10)
  await ui.unmount()
})

test('a list at its top stays there as rows arrive above; moved down, it stays on the rows it showed', async ($, on) => {
  let polled: UiSnapshot = MANY
  let rev = 1
  const { clock } = engine(on, { get polled() { return polled }, get polledRev() { return rev }, now: Date.parse('2026-10-30T10:00:00.000Z') })
  await start($, clock)
  const mount = () => $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } })
  let ui = await mount()
  // At its top, moved there by the person: the new row shows.
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 0, by: -1, bodyRows: 20, contentRows: 22, origin: { kind: 'person' } } as never)
  expect(await listOff(ui)).toBe(16)
  await ui.unmount()
  const NEWER = { threadId: 't-0', title: 'Ask 0', channel: 'ops', why: 'addressed' as const, hold: 'unheld' as const, quietSince: '2026-10-30T09:55:00.000Z' }
  polled = { ...MANY, waiting: { forYou: 9, channel: 0, more: false, top: [NEWER, ...EIGHT] } }
  rev = 2
  await clock.advance(61_000)
  ui = await mount()
  expect(await listOff(ui)).toBe(28 - 9)
  // Moved down 6 rows: a row arriving above leaves it on the same records (counted from the end).
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 4, by: 6, bodyRows: 20, contentRows: 22, origin: { kind: 'person' } } as never)
  const before = await listOff(ui)
  expect(before).toBe(28 - 9 - 6)
  await ui.unmount()
  polled = { ...MANY, waiting: { forYou: 10, channel: 0, more: false, top: [{ ...NEWER, threadId: 't-00', title: 'Ask 00' }, NEWER, ...EIGHT] } }
  rev = 3
  await clock.advance(61_000)
  ui = await mount()
  expect(await listOff(ui)).toBe(before)
  await ui.unmount()
})

test('a new search starts its list at the top again; the thread tab\'s cue sits before read-only', async ($, on) => {
  const { clock } = engine(on, {
    polled: WAITING,
    answer: c => (c.tool === 'ui_search' ? searchPageOf(Array.from({ length: 6 }, (_, n) => hitRow(`h-${n}`, `Hit ${n}`))) : c.tool === 'ui_thread' ? text(JSON.stringify(THREAD_A)) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } })
  await ui.input({ key: 'search', text: 'deploy' })
  await clock.settle()
  const top = await listOff(ui, 'inbox:search')
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 4, by: 3, bodyRows: 20, contentRows: 22, origin: { kind: 'person' } } as never)
  expect(await listOff(ui, 'inbox:search')).toBe(top - 3)
  await ui.input({ key: 'search', text: 'deploy again' })
  await clock.settle()
  expect(await listOff(ui, 'inbox:search')).toBe(top)
  await ui.press({ key: 'search-clear' })
  await clock.settle()
  // The thread tab: the cue, a dot, read-only.
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  const bar = await ui.find({ key: `keys:${T_OLD}` })
  const texts = JSON.stringify(bar)
  expect(texts.indexOf('↑')).toBeGreaterThan(-1)
  expect(texts.indexOf('↑')).toBeLessThan(texts.indexOf('read-only'))
  await ui.unmount()
})

test('free text wrapped in a narrow pane counts every row it takes: the window and its cue stay exact', async ($, on) => {
  const { clock } = engine(on, { answer: c => (c.tool === 'ui_channels' ? text(JSON.stringify(CHANNELS)) : undefined) })
  await start($, clock)
  // 30 columns, 28 inside: the five tabs wrap to 3 rows (chrome 6), head 2, rule, key bar 2 = 11 pinned; 14 rows leave 3.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: 30, scroll: { offset: 0, bodyRows: 14 } } })
  await ui.press({ key: 'tab:channels' })
  await clock.settle()
  expect(await ui.find({ key: 'body:channels' })).toMatchObject({ props: { height: 3 } })
  // Records 2 + 3 + 3 (a blank above each after the first), the outro wrapped to 2 rows + its blank = 11: 8 hidden.
  expect(await findRun(ui, '↓ 8')).toBeDefined()
  // At the end the outro shows, in its two rows, and the cue counts all 8 above.
  await $.ui.scroll({ component: 'Pane', requestId: 'einweave', offset: 2, by: 100, bodyRows: 14, contentRows: 16, origin: { kind: 'person' } } as never)
  expect((await ui.findAll({ type: 'Box' })).filter(b => String(b.key).startsWith('prose:outro:'))).toHaveLength(2)
  expect(await findRun(ui, '↑ 8')).toBeDefined()
  await ui.unmount()
})

// A Claude Code that loads the mod but lacks a prop it draws with refuses each tree that names it: an empty pane,
// no band (2.1.296 and Text `weight`, 2026-11-03). There the band and the pane say what to do instead. One that
// lacks an event refuses the mod whole: the SessionStart hook says it (test/session-map.test.ts).
for (const engineVersion of ['2.1.296', null] as const) {
  test(`on Claude Code ${engineVersion ?? 'with no version call'} the band and the pane say to update, with no weight anywhere`, async ($, on) => {
    const { clock } = engine(on, { engineVersion })
    await start($, clock)
    for (const target of [BAND, { ...PANE, surface: 'terminal' as const }] as const) {
      const ui = await $.ui.mount(target)
      const need = await findRun(ui, `einweave needs Claude Code ${MIN_CLAUDE_CODE} or later`)
      expect(need?.text).toBe(`einweave needs Claude Code ${MIN_CLAUDE_CODE} or later (this is ${engineVersion ?? 'an older version'}).`)
      expect((await findRun(ui, 'claude update'))?.text).toBe('Run `claude update`, then restart Claude Code.')
      for (const t of await ui.findAll({ type: 'Text' })) expect(t.props).not.toHaveProperty('weight')
      expect(await ui.findAll({ type: 'Button' })).toHaveLength(0)
      await ui.unmount()
    }
  })
}

// Terminal.app (and any terminal not known to draw OSC 8): the kit's Link would print its URL after the
// text, uncounted, and every row overflowed (seen 2026-11-03). There a link is plain text with its URL
// after it, counted in the width, for the terminal's own URL detection.
test('a terminal without OSC 8 links: no Link; the URL is part of the line, counted in the width', async ($, on) => {
  const named = { ...THREAD_A, messages: THREAD_A.messages.map((m, i) => (i === 2 ? { ...m, doc: [['p', 0, 'On it: see ', ['a', { href: 'https://example.com/x' }, 'the PR']]] } : m)) }
  const { clock } = engine(on, { env: { TERM_PROGRAM: 'Apple_Terminal' }, polled: WAITING, answer: c => (c.tool === 'ui_thread' ? text(JSON.stringify(named)) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 40 } } })
  await ui.press({ key: `open:${T_OLD}` })
  await clock.settle()
  expect(await ui.find({ type: 'Link' })).toBeUndefined()
  // Terminal.app opens a URL on Option+click (Claude Code takes the plain and Cmd clicks): the footer says so.
  expect(await findRun(ui, '⌥-click a URL to open it ·')).toBeDefined()
  const row = (await ui.findAll({ type: 'Box' })).find(b => String(b.key) === `ln:${T_OLD}:s31:0`)
  expect(row).toBeDefined()
  expect(await findRun(ui, 'https://example.com/x')).toMatchObject({ props: { dimColor: true } })
  await ui.unmount()
})

test('on the minimum Claude Code the band and the pane draw as usual', async ($, on) => {
  const { clock } = engine(on, { engineVersion: MIN_CLAUDE_CODE })
  await start($, clock)
  for (const target of [BAND, { ...PANE, surface: 'terminal' as const }] as const) {
    const ui = await $.ui.mount(target)
    expect(await findRun(ui, 'needs Claude Code')).toBeUndefined()
    expect(await findRun(ui, 'einweave')).toBeDefined()
    await ui.unmount()
  }
})

// ── Inbox search (RFC-031, board Search) ─────────────────────────────────────────────────────────

const hitRow = (id: string, title: string, o: Record<string, unknown> = {}) => ({
  thread_id: id, title, channel: 'ops', kind: 'question', status: 'open', matched_in: 'message', matching_replies: 3,
  last_activity_at: '2026-10-30T09:00:00.000Z', similar_title: false,
  snippet_parts: [{ text: 'after the ', hit: false }, { text: 'deploy', hit: true }, { text: ' window', hit: false }],
  ...o,
})
const searchPageOf = (rows: unknown[], o: Record<string, unknown> = {}) => text(JSON.stringify({ query: { text: 'deploy', filters: [], sort: 'relevance' }, type: 'threads', results: rows, next: null, total: { count: rows.length, capped: false }, ...o }))

test('Inbox search: typing waits for a pause, then the results replace the sections; hits bold, where it matched, Take or Release by hold', async ($, on) => {
  const { calls, clock } = engine(on, {
    polled: { ...WAITING, holds: [{ threadId: 't1', title: 'Fix the build' }] },
    now: Date.parse('2026-10-30T10:00:00.000Z'),
    answer: c => (c.tool === 'ui_search' ? searchPageOf([hitRow(T_NEW, 'Deploy window today'), hitRow('t1', 'Fix the build')]) : undefined),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'h:forYou' })).toBeDefined()
  // A field that looks like one (live check 2026-11-03: bare, it read as hint text).
  expect(await ui.find({ key: 'search-box' })).toMatchObject({ props: { borderStyle: 'round' } })
  await ui.input({ key: 'search', text: 'dep', kind: 'change' })
  await ui.input({ key: 'search', text: 'deploy', kind: 'change' })
  await clock.advance(100)
  expect(calls.filter(c => c.tool === 'ui_search')).toEqual([])
  await clock.advance(200)
  await clock.settle()
  // One request, for the text as it stood after the pause.
  expect(calls.filter(c => c.tool === 'ui_search').map(c => c.args)).toEqual([{ query: 'deploy', type: 'threads', sort: 'relevance' }])
  expect(await ui.find({ key: 'h:forYou' })).toBeUndefined()
  expect(await ui.find({ key: `open:${T_NEW}` })).toBeDefined()
  // The hit, inside the result's snippet line (the header names the query too).
  const snippetLine = (await ui.findAll({ type: 'Text' })).find(t => JSON.stringify(t).includes('"after the "')) as any
  expect(snippetLine.children.find((c: any) => c?.type === 'Text' && c.children?.[0] === 'deploy')).toMatchObject({ props: { weight: 'bold' } })
  expect(await findRun(ui, 'after the ')).toMatchObject({ props: { dimColor: true } })
  expect(await findRun(ui, '3 replies match')).toBeDefined()
  expect(await ui.find({ key: `take:${T_NEW}` })).toBeDefined()
  expect(await ui.find({ key: 'release:t1' })).toBeDefined()
  expect(await ui.find({ key: 'take:t1' })).toBeUndefined()
  expect(await ui.find({ key: 'search-threads' })).toMatchObject({ props: { label: 'Threads 2' } })
  // What was searched is said above the results, whatever the field shows.
  expect(await findRun(ui, 'deploy')).toBeDefined()
  expect(await findRun(ui, 'Results')).toBeDefined()
  expect(await findRun(ui, 'for \u201Cdeploy\u201D')).toBeDefined()
  // Cleared: the Inbox again, with no request.
  await ui.input({ key: 'search', text: '', kind: 'change' })
  await clock.advance(300)
  await clock.settle()
  expect(await ui.find({ key: 'h:forYou' })).toBeDefined()
  expect(calls.filter(c => c.tool === 'ui_search')).toHaveLength(1)
  await ui.unmount()
})

test('Inbox search: an answer for an older query never draws over a newer one', async ($, on) => {
  let clockRef: { sleep(ms: number): Promise<void> } | null = null
  const { clock } = engine(on, {
    polled: WAITING,
    answer: async c => {
      if (c.tool !== 'ui_search') return undefined
      if (c.args.query === 'slow') {
        await clockRef!.sleep(1_000)
        return searchPageOf([hitRow('t-slow', 'Slow answer')])
      }
      return searchPageOf([hitRow('t-fast', 'Fast answer')])
    },
  })
  clockRef = clock
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'slow', kind: 'change' })
  await clock.advance(260)
  await ui.input({ key: 'search', text: 'fast', kind: 'change' })
  await clock.advance(260)
  await clock.settle()
  expect(await ui.find({ key: 'open:t-fast' })).toBeDefined()
  await clock.advance(1_000)
  await clock.settle()
  expect(await ui.find({ key: 'open:t-fast' })).toBeDefined()
  expect(await ui.find({ key: 'open:t-slow' })).toBeUndefined()
  await ui.unmount()
})

test('Inbox search: a refusal says why; a suggestion pressed rewrites the query and searches at once', async ($, on) => {
  const { calls, clock } = engine(on, {
    polled: WAITING,
    answer: c =>
      c.tool !== 'ui_search'
        ? undefined
        : c.args.query === 'deploy in:#opz'
          ? text(JSON.stringify({ refused: { code: 'unresolved_filter', token: 'in:#opz', suggestions: ['in:#ops', 'in:#infra'], message: 'Nothing you can read matches in:#opz. Did you mean: in:#ops, in:#infra?' } }))
          : searchPageOf([hitRow(T_NEW, 'Deploy window today')]),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'deploy in:#opz' })
  await clock.settle()
  expect(await proseOf(ui, 'search-refused')).toEqual({ text: 'Nothing you can read matches in:#opz. Did you mean: in:#ops, in:#infra?', props: expect.objectContaining({ color: '#e8b04a' }) })
  await ui.press({ key: 'suggest:in:#ops' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_search').map(c => c.args.query)).toEqual(['deploy in:#opz', 'deploy in:#ops'])
  expect(await ui.find({ key: 'search' })).toMatchObject({ props: { value: 'deploy in:#ops' } })
  expect(await ui.find({ key: `open:${T_NEW}` })).toBeDefined()
  await ui.unmount()
})

test('Inbox search: Messages and Newest search again at once; Similar titles under their heading; More appends the next page', async ($, on) => {
  const { calls, clock } = engine(on, {
    polled: WAITING,
    answer: c => {
      if (c.tool !== 'ui_search') return undefined
      if (c.args.type === 'messages') return searchPageOf([{ message_id: 'm-1', thread_id: T_NEW, thread_title: 'Deploy window today', channel: 'ops', kind: 'question', status: 'open', sender: '@brian', created_at: '2026-10-30T09:00:00.000Z', snippet_parts: [{ text: 'deploy', hit: true }] }])
      if (c.args.cursor === 'p2') return searchPageOf([hitRow('t-p2', 'Second page')])
      return searchPageOf([hitRow(T_NEW, 'Deploy window today'), hitRow('t-sim', 'Deployment checklist', { similar_title: true, matched_in: 'title', matching_replies: 0 })], { next: 'p2', total: { count: 1000, capped: true } })
    },
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'deploy' })
  await clock.settle()
  expect(await ui.find({ key: 'search-threads' })).toMatchObject({ props: { label: 'Threads 1000+' } })
  expect(await ui.find({ key: 'h:similar' })).toBeDefined()
  expect(await ui.find({ key: 'open:t-sim' })).toBeDefined()
  await ui.press({ key: 'search-more' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_search').at(-1)!.args).toEqual({ query: 'deploy', type: 'threads', sort: 'relevance', cursor: 'p2' })
  expect(await ui.find({ key: `open:${T_NEW}` })).toBeDefined()
  expect(await ui.find({ key: 'open:t-p2' })).toBeDefined()
  await ui.press({ key: 'search-messages' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_search').at(-1)!.args).toEqual({ query: 'deploy', type: 'messages', sort: 'relevance' })
  expect(await ui.find({ key: 'open:msg-m-1' })).toBeDefined()
  expect(await findRun(ui, '@brian')).toBeDefined()
  await ui.press({ key: 'search-sort' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'ui_search').at(-1)!.args).toEqual({ query: 'deploy', type: 'messages', sort: 'newest' })
  await ui.unmount()
})

test('Inbox search: nothing found says so, with what to try', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_search' ? searchPageOf([]) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'zzz' })
  await clock.settle()
  expect((await proseOf(ui, 'search-none'))?.text).toBe('Nothing matches zzz.')
  expect(await proseOf(ui, 'search-none-hint')).toEqual({ text: 'Fewer words, or drop a filter. Archived threads: add is:archived.', props: expect.objectContaining({ dimColor: true }) })
  await ui.unmount()
})

test('Inbox search on mobile (no fields): no search field, the Inbox as before, and the way to search said', async ($, on) => {
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await ui.find({ key: 'search' })).toBeUndefined()
  expect(await findRun(ui, 'Search: /einweave search <words>')).toBeDefined()
  expect(await ui.find({ key: 'h:forYou' })).toBeDefined()
  await ui.unmount()
})

test('Inbox search: the field box is all clickable on a terminal (a blank after the field, as wide as the row); a desktop draws no filler', async ($, on) => {
  // The kit's engine has no implementation for a plugin's own $.ui.focus, so the move itself is checked live.
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const fill = await ui.find({ key: 'search-fill' })
  expect(fill).toBeDefined()
  expect(String((fill as { text?: string }).text ?? '').length).toBeGreaterThanOrEqual(PANE.props.bodyColumns)
  await ui.unmount()
  const desk = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await desk.find({ key: 'search-fill' })).toBeUndefined()
  expect(await desk.find({ key: 'search' })).toBeDefined()
  await desk.unmount()
})

test('Inbox search: Tab from the field skips the filler to the first record; Shift-Tab onto it lands in the field', async ($, on) => {
  const landed = ring(on)
  const { clock } = engine(on, { polled: WAITING })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await focus($, 'search')
  await focus($, 'search-fill')
  expect(landed.at(-1)).toBe(`mark:${T_NEW}`)
  await focus($, 'search-fill')
  expect(landed.at(-1)).toBe('search')
  await ui.unmount()
})

test('Inbox search: a snippet with the message\'s newlines draws on one line', async ($, on) => {
  const row = hitRow(T_NEW, 'Deploy window today', { snippet_parts: [{ text: 'first line\n\nsecond   line ', hit: false }, { text: 'answered', hit: true }, { text: '\nmore', hit: false }] })
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_search' ? searchPageOf([row]) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'answered' })
  await clock.settle()
  expect(await findRun(ui, 'first line second line ')).toBeDefined()
  expect(await findRun(ui, ' more')).toBeDefined()
  expect((await ui.findAll({ type: 'Text' })).some(t => String((t as { text?: string }).text ?? '').includes('\n'))).toBe(false)
  await ui.unmount()
})

test('the bar\'s column comes off a terminal\'s lines and no other surface\'s', async ($, on) => {
  // 55 cells: what a pane 60 wide has for a snippet, and one more than it has beside a bar.
  const row = hitRow(T_NEW, 'Deploy window today', { snippet_parts: [{ text: 'deploy', hit: true }, { text: ` ${'word '.repeat(9)}end`, hit: false }] })
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_search' ? searchPageOf([row]) : undefined) })
  await start($, clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.input({ key: 'search', text: 'deploy' })
    await clock.settle()
    expect([surface, JSON.stringify(await ui.findAll({ type: 'Text' })).includes('word end"')]).toEqual([surface, surface === 'desktop'])
    await ui.unmount()
  }
})

test('Inbox search: Clear empties the query and brings the Inbox back, from results and from a refusal', async ($, on) => {
  const { calls, clock } = engine(on, {
    polled: WAITING,
    answer: c =>
      c.tool !== 'ui_search'
        ? undefined
        : c.args.query === 'x in:#opz'
          ? text(JSON.stringify({ refused: { code: 'unresolved_filter', token: 'in:#opz', suggestions: ['in:#ops'], message: 'Nothing you can read matches in:#opz. Did you mean: in:#ops?' } }))
          : searchPageOf([hitRow(T_NEW, 'Deploy window today')]),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'deploy' })
  await clock.settle()
  expect(await ui.find({ key: 'h:forYou' })).toBeUndefined()
  await ui.press({ key: 'search-clear' })
  await clock.settle()
  expect(await ui.find({ key: 'h:forYou' })).toBeDefined()
  expect(await ui.find({ key: 'search' })).toMatchObject({ props: { value: '' } })
  await ui.input({ key: 'search', text: 'x in:#opz' })
  await clock.settle()
  expect(await ui.find({ key: 'search-clear' })).toBeDefined()
  await ui.press({ key: 'search-clear' })
  await clock.settle()
  expect(await ui.find({ key: 'h:forYou' })).toBeDefined()
  expect(calls.filter(c => c.tool === 'ui_search')).toHaveLength(2)
  await ui.unmount()
})

test('a record\'s line is ONE Text that truncates at its end, its runs inline (a long snippet read "is deplo as" when each run was its own Text)', async ($, on) => {
  const long = 'x'.repeat(200)
  const row = hitRow(T_NEW, 'Deploy window today', { snippet_parts: [{ text: `bellman is being ${long} `, hit: false }, { text: 'deployed', hit: true }, { text: ' as we speak', hit: false }] })
  const { clock } = engine(on, { polled: WAITING, answer: c => (c.tool === 'ui_search' ? searchPageOf([row]) : undefined) })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'deploy' })
  await clock.settle()
  const line = (await ui.findAll({ type: 'Text' })).find(t => JSON.stringify(t).includes('"deployed"') && (t as { props?: { wrap?: string } }).props?.wrap === 'truncate-end')
  expect(line).toBeDefined()
  expect(await findRun(ui, 'deployed')).toMatchObject({ props: { weight: 'bold' } })
  await ui.unmount()
})

test('Inbox search: filters alone say "newest first" (what the server did) and offer no Best first; words offer the toggle', async ($, on) => {
  const { clock } = engine(on, {
    polled: WAITING,
    answer: c =>
      c.tool !== 'ui_search'
        ? undefined
        : String(c.args.query).startsWith('in:')
          ? searchPageOf([hitRow(T_NEW, 'Deploy window today', { matched_in: null, snippet_parts: [] })], { query: { text: '', filters: ['in:#ops'], sort: 'newest' } })
          : searchPageOf([hitRow(T_NEW, 'Deploy window today')]),
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'search', text: 'in:#ops' })
  await clock.settle()
  expect(await findRun(ui, 'newest first')).toBeDefined()
  expect(await ui.find({ key: 'search-sort' })).toBeUndefined()
  await ui.input({ key: 'search', text: 'deploy' })
  await clock.settle()
  expect(await ui.find({ key: 'search-sort' })).toMatchObject({ props: { label: 'Newest' } })
  await ui.unmount()
})


/**
 * Hand over picker, option B (Jörgen 2026-11-05). The windows are read anew as the picker opens (`GET /sessions`
 * on the mod server): the snapshot's are up to a minute old. The picker draws from the list it opened with (the
 * `handover` atom, written as it opens and once by that read), so a later snapshot cannot reorder it.
 * MUTATIONS (seen red): skip the fresh read → the snapshot's stale order; draw from the snapshot instead of the
 * picker's own list → the same.
 */
test('the Hand over picker reads the windows anew as it opens and draws from that list, needs you first', async ($, on) => {
  const NOW = Date.parse('2026-11-05T12:00:00.000Z')
  const at = (ms: number) => new Date(NOW - ms).toISOString()
  const win = (id: string, over: Record<string, unknown>) => ({ id, tag: `#${id}`, online: true, name: null, folder: null, branch: null, activity: null, holds: { title: null, count: 0 }, ...over })
  const HELD: UiSnapshot = {
    ...SNAP,
    modSocket: '/tmp/ew/m1.sock',
    holds: [{ threadId: 't1', title: 'Fix the build', channel: 'dev', quietSince: null, unseenByModel: 0, lastBy: null }],
    // Stale: the snapshot says s1 is working.
    sessions: [win('s1', { activity: { state: 'working', since: at(60_000) } }), win('s2', {})],
  }
  const fresh = [
    win('s1', { folder: 'bridge', branch: 'main', activity: { state: 'idle', since: at(720_000) }, holds: { title: 'Search relevance', count: 1 } }),
    win('s2', { folder: 'bridge', branch: 'bridge', activity: { state: 'needs_you', since: at(5_000) } }),
    win('s3', { online: false }),
  ]
  const fetched: string[] = []
  on('http.fetch', (_$, e) => {
    fetched.push(e.url)
    if (e.url === 'http://einweave/sessions') return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ sessions: fresh }) } }
    return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
  })
  const { clock } = engine(on, { polled: HELD, now: NOW })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: 'handover:t1' })
  await clock.settle()
  expect(fetched.filter(u => u.endsWith('/sessions'))).toEqual(['http://einweave/sessions'])
  const picks = async () => (await ui.findAll({ type: 'Button' })).map(b => b.key).filter((k): k is string => !!k && k.startsWith('pick:'))
  expect(await picks()).toEqual(['pick:t1:s2', 'pick:t1:s1'])
  // Place (a branch equal to its folder dropped), what it is doing, what it holds.
  expect(await ui.find({ key: 'pick:t1:s2' })).toMatchObject({ props: { label: 'Hand over to bridge' } })
  expect(await findRun(ui, 'needs you')).toMatchObject({ props: { color: PALETTE.amber } })
  expect(await findRun(ui, 'idle 12 min')).toBeDefined()
  expect(await findRun(ui, '  holds Search relevance')).toBeDefined()
  expect(await findRun(ui, /#s2 · holds nothing/)).toBeDefined()
  expect(await findRun(ui, '1 offline not shown')).toBeDefined()
  await ui.unmount()
})

/**
 * Undo after a hand-over (Jörgen 2026-11-05: an Undo, not a confirm; 10 s; option A, the row stays where it was).
 * The handed thread keeps its Held place as a dim `↪` record with Undo drawn at rest; the keyboard on it gets
 * `u Undo` in the footer; Undo takes it back, answering the online holder's question with that press (take,
 * then take by id with confirm); after 10 s the row is gone. A failed hand-over offers no Undo.
 * MUTATIONS (seen red): no ghost row → `undo:` missing; ghost at the end, not its place → order; drop the
 * confirm step → one take; no expiry → the row after 10 s; set the Undo state on a failed hand-over → `undo:` shown.
 */
const HO_A = '01990000-0000-7000-8000-0000000000b1'
const HO_B = '01990000-0000-7000-8000-0000000000b2'
const HO_C = '01990000-0000-7000-8000-0000000000b3'
const heldOf = (id: string, title: string) => ({ threadId: id, title, channel: 'dev', quietSince: null, unseenByModel: 0, lastBy: null })
const handSnap = (): UiSnapshot => ({
  ...SNAP,
  holds: [heldOf(HO_A, 'First'), heldOf(HO_B, 'Bugs'), heldOf(HO_C, 'Third')],
  sessions: [{ id: 's2', tag: '#ab12', online: true, name: null, folder: 'bridge', branch: 'main', activity: null, holds: { title: null, count: 0 } }],
})
const recKeys = async (ui: { findAll: (q: { type: 'Button' }) => Promise<{ key?: string }[]> }) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.key).filter((k): k is string => !!k && k.startsWith('mark:'))

test('Hand over then Undo: the row keeps its place with Undo for 10 s; Undo takes it back, confirming the online holder', async ($, on) => {
  ring(on)
  const snap = handSnap()
  const asked = `Bellman #ab12 is online and working on this. Take it anyway?\nAsk the person; if they agree, call take again with ref "${HO_B}" and confirm: true. Nothing was taken.`
  const { calls, toasts, clock } = engine(on, {
    polled: snap,
    answer: c => {
      if (c.tool === 'handover') {
        snap.holds = snap.holds.filter(h => h.threadId !== HO_B)
        return text('Handed Bugs to Bellman #ab12.')
      }
      if (c.tool === 'take') {
        if (!c.args.confirm) return text(asked)
        snap.holds = [heldOf(HO_A, 'First'), heldOf(HO_B, 'Bugs'), heldOf(HO_C, 'Third')]
        return text(`This session now holds Bugs. Reply with thread_id "${HO_B}".`)
      }
      return undefined
    },
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `handover:${HO_B}` })
  await ui.press({ key: `pick:${HO_B}:s2` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'handover').map(c => c.args)).toEqual([{ ref: HO_B, to: 's2' }])
  expect(toasts.at(-1)).toBe('Handed Bugs to Bellman #ab12.')
  // Its place kept, between the two still held; Undo drawn at rest; where it went said.
  expect(await recKeys(ui)).toEqual([`mark:${HO_A}`, `mark:${HO_B}`, `mark:${HO_C}`])
  expect(await ui.find({ key: `undo:${HO_B}` })).toMatchObject({ props: { label: 'Undo' } })
  expect(await findRun(ui, /handed to bridge · main/)).toBeDefined()
  expect(await ui.find({ key: `release:${HO_B}` })).toBeUndefined()
  // The keyboard on it: `u Undo` in the footer.
  await focus($, `mark:${HO_B}`)
  await clock.settle()
  expect(await ui.find({ key: 'foot:undo' })).toMatchObject({ props: { hotkey: 'u', label: 'Undo' } })
  expect(await ui.find({ key: 'footact:undo' })).toMatchObject({ text: 'Undo 10s' })
  await ui.press({ key: 'foot:undo' })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: HO_B }, { ref: HO_B, confirm: true }])
  expect(toasts.at(-1)).toContain('now holds Bugs')
  // Back as a held row, Release and Hand over again, no Undo.
  expect(await ui.find({ key: `undo:${HO_B}` })).toBeUndefined()
  expect(await ui.find({ key: `release:${HO_B}` })).toBeDefined()
  expect(await recKeys(ui)).toEqual([`mark:${HO_A}`, `mark:${HO_B}`, `mark:${HO_C}`])
  await ui.unmount()
})

test('Hand over: Undo runs out after 10 s (the row goes); a failed hand-over offers no Undo', async ($, on) => {
  const snap = handSnap()
  let fail = false
  const { clock } = engine(on, {
    polled: snap,
    answer: c => {
      if (c.tool !== 'handover') return undefined
      if (fail) return { content: [{ type: 'text', text: 'einweave API error 409: not held here' }], isError: true }
      snap.holds = snap.holds.filter(h => h.threadId !== HO_B)
      return text('Handed Bugs to Bellman #ab12.')
    },
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `handover:${HO_B}` })
  await ui.press({ key: `pick:${HO_B}:s2` })
  await clock.settle()
  expect(await ui.find({ key: `undo:${HO_B}` })).toBeDefined()
  // A dim count of the seconds left, right AFTER the Undo button (Jörgen 2026-11-06: by the button, `[ Undo ] 8s`
  // as mock A), ticking down on its own; the meta says only where it went.
  expect(await findRun(ui, 'handed to bridge · main')).toBeDefined()
  expect(await ui.find({ key: `act:undo:${HO_B}` })).toMatchObject({ text: ' Undo 10s' })
  await clock.advance(3_000)
  expect(await ui.find({ key: `act:undo:${HO_B}` })).toMatchObject({ text: ' Undo 7s' })
  await clock.advance(6_000)
  expect(await ui.find({ key: `undo:${HO_B}` })).toBeDefined()
  expect(await ui.find({ key: `act:undo:${HO_B}` })).toMatchObject({ text: ' Undo 1s' })
  await clock.advance(1_100)
  expect(await ui.find({ key: `undo:${HO_B}` })).toBeUndefined()
  expect(await recKeys(ui)).toEqual([`mark:${HO_A}`, `mark:${HO_C}`])
  fail = true
  await ui.press({ key: `handover:${HO_C}` })
  await ui.press({ key: `pick:${HO_C}:s2` })
  await clock.settle()
  expect(await ui.find({ key: `undo:${HO_C}` })).toBeUndefined()
  expect(await ui.find({ key: `release:${HO_C}` })).toBeDefined()
  await ui.unmount()
})

test('Hand over from the thread tab: its key bar offers Undo on u (in place of Take), its head says where it went', async ($, on) => {
  const snap = handSnap()
  const { calls, clock } = engine(on, {
    polled: snap,
    answer: c => {
      if (c.tool === 'handover') {
        snap.holds = snap.holds.filter(h => h.threadId !== HO_B)
        return text('Handed Bugs to Bellman #ab12.')
      }
      if (c.tool === 'take') {
        snap.holds = [heldOf(HO_A, 'First'), heldOf(HO_B, 'Bugs'), heldOf(HO_C, 'Third')]
        return text('This session now holds Bugs.')
      }
      return undefined
    },
  })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `open:${HO_B}` })
  await clock.settle()
  await ui.press({ key: `handover:${HO_B}` })
  await ui.press({ key: `pick:${HO_B}:s2` })
  await clock.settle()
  expect(await ui.find({ key: `undo:${HO_B}` })).toMatchObject({ props: { hotkey: 'u', label: 'Undo' } })
  expect(await ui.find({ key: `take:${HO_B}` })).toBeUndefined()
  expect(await findRun(ui, 'handed to bridge · main · Undo puts it back here')).toBeDefined()
  expect(await ui.find({ key: `undo-acts:${HO_B}` })).toMatchObject({ text: 'Undo 10s' })
  await clock.advance(4_000)
  expect(await ui.find({ key: `undo-acts:${HO_B}` })).toMatchObject({ text: 'Undo 6s' })
  await ui.press({ key: `undo:${HO_B}` })
  await clock.settle()
  expect(calls.filter(c => c.tool === 'take').map(c => c.args)).toEqual([{ ref: HO_B }])
  expect(await ui.find({ key: `release:${HO_B}` })).toBeDefined()
  await ui.unmount()
})

test('a thread tab keeps the pane\'s one key bar: at rest the key that puts the keyboard here, its actions over it under the pointer, on their letters only with the keyboard', async ($, on) => {
  // Jörgen 2026-11-06: the thread tab drew its own actions in place of `ctrl+x p: keys`, so the chord had no Button to
  // press there and typed `p` into the prompt (live). Its actions are the mouse's under the pointer (no letters: they
  // do not work without the keyboard) and the keyboard's with it (`t: Take`), as a record's are on the other tabs.
  const snap = handSnap()
  const { clock } = engine(on, { polled: snap })
  await start($, clock)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `open:${HO_B}` })
  await clock.settle()
  // Without the keyboard: the resting key, pressed by the chord; the actions hidden until the pointer comes, no letters.
  expect(await ui.find({ key: 'rest' })).toMatchObject({ props: { action: 'pane:next' } })
  expect(await ui.find({ key: 'keys-reveal' })).toMatchObject({ props: { display: 'none', position: 'absolute', left: 0 } })
  expect((await ui.find({ key: `release:${HO_B}` }))?.props).not.toHaveProperty('hotkey')
  // Drawn over the resting key, so every cell is painted: a columnGap's cells let it show through (live: `Take+·`).
  for (const k of [`acts:${HO_B}`, `held-acts:${HO_B}`]) expect((await ui.find({ key: k }))?.props, k).not.toHaveProperty('columnGap')
  await ui.unmount()
  // With the keyboard: the actions on their letters, no resting key.
  ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await clock.settle()
  expect(await ui.find({ key: `release:${HO_B}` })).toMatchObject({ props: { hotkey: 'r', label: 'Release' } })
  expect(await ui.find({ key: 'rest' })).toBeUndefined()
  expect(await ui.find({ key: 'keys-reveal' })).toBeUndefined()
  await ui.unmount()
})

test('the keyboard reaches the Hand over picker: its windows are stops after the record\'s mark, before the next record', async ($, on) => {
  const landed = ring(on)
  const snap = handSnap()
  const { clock } = engine(on, { polled: snap })
  await start($, clock)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: true }, surface: 'terminal' })
  await ui.press({ key: 'tab:held' })
  await ui.press({ key: `handover:${HO_A}` })
  await clock.settle()
  await focus($, `mark:${HO_A}`)
  // Tab from the mark goes over its title: on to the picker's first window, not the next record (live 2026-11-05).
  await focus($, `open:${HO_A}`)
  await clock.settle()
  expect(landed.at(-1)).toBe(`pick:${HO_A}:s2`)
  await ui.unmount()
})

/**
 * RFC-038 D3: the loops' turns, told to the plugin's server IN ORDER (`POST /turn`, one JSON post each, the UI
 * socket) from Claude Code's own lifecycle. The rule itself is tested in test/mod-turn-loops.test.ts; this pins
 * the wiring: the seed before the first snapshot, an entry joining only once it ENTERED, the step moving it into
 * the turn, this plugin's tool calls posted with their loop and turn, a dialog's wait, one epoch, rising seq.
 */
test('turn: seeded loops first, an entered entry pending then read at the step, our tool calls posted, a dialog needs_you, a blocked prompt joins nothing', async ($, on) => {
  const posts: any[] = []
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/turn') {
      posts.push({ ...JSON.parse(String(e.init?.body)), socket: e.init?.socketPath })
      return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
  })
  // The list answers only once the socket is known: a snapshot sent before the seed would show.
  let listed!: () => void
  const listGate = new Promise<void>(r => (listed = r))
  on('agent.list', async () => {
    await listGate
    return { value: [{ id: 'sub-1', status: 'running', model: 'haiku' }, { id: 'mate', status: 'running' }] as never }
  })
  // The engine beneath the plugin: each event's own result.
  on('prompt.submit', (_$, e) => (e.text.includes('BLOCK') ? { drop: 'blocked by a hook' } : { text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as never
  })
  on('turn.complete', () => ({ text: '' }))
  on('classic.Notification', () => ({}) as never)
  on('tool.call', async (_$, e) => {
    if (e.tool === 'Bash') await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' })
    return { result: 'ran' } as never
  })
  const { clock } = engine(on, { polled: { ...SNAP, modSocket: '/tmp/ew/m1.sock' } })
  await start($, clock)
  await clock.settle()
  await clock.advance(60_000) // a poll tick: it would retry a snapshot that found no socket
  listed()
  await clock.settle()
  const tag = (id: string) => `<channel source="plugin:einweave:einweave" channel_id="c1" message_id="${id}" user="x">\nhi\n</channel>`
  await $.prompt.submit({ text: tag('BLOCK1') + ' BLOCK', wait: false, origin: { kind: 'channel', server: 'plugin:einweave:einweave' } } as never)
  await $.prompt.submit({ text: tag('e1'), wait: false, origin: { kind: 'channel', server: 'plugin:einweave:einweave' } } as never)
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 'm1' })
  for await (const _ of $.turn.step({ turnId: 'm1', index: 0, model: 'm', messageCount: 1 } as never)) void _
  await $.tool.call({ tool: 'mcp__plugin_einweave_einweave__reply', tool_use_id: 'tu1', text: 'x' } as never).catch(() => {})
  await $.tool.call({ tool: 'Bash', tool_use_id: 'tu2', command: 'ls' } as never).catch(() => {})
  await clock.settle()
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 'm1', reason: 'aborted' })
  await clock.settle()

  expect(new Set(posts.map(p => p.epoch)).size, 'one epoch').toBe(1)
  // Each attempt takes the next seq (one that found no socket yet was never received): strictly rising.
  expect(posts.every((p, i) => i === 0 || p.seq > posts[i - 1].seq), 'seq rises').toBe(true)
  expect(posts.every(p => p.socket === '/tmp/ew/m1.sock')).toBe(true)
  const snaps = posts.filter(p => p.kind === 'snapshot')
  expect(snaps[0].loops, 'the seed: a running agent with a model; a pane teammate (no model) runs no loop').toEqual([{ agent: 'sub-1', turn: null, inTurn: [], pending: [] }])
  expect(snaps[0].agents).toEqual(['sub-1', 'mate'])
  const all = JSON.stringify(posts)
  expect(all.includes('BLOCK1'), 'a blocked prompt joins nothing').toBe(false)
  expect(snaps.some(p => JSON.stringify(p.waiting) === JSON.stringify([{ agent: 'main', pending: [{ id: 'e1' }] }])), 'entered while idle: waiting').toBe(true)
  const main = (p: any) => p.loops.find((l: any) => l.agent === 'main')
  expect(snaps.some(p => main(p)?.turn === 'm1' && main(p).pending.length === 1 && main(p).inTurn.length === 0), 'turn started: still pending').toBe(true)
  expect(snaps.some(p => JSON.stringify(main(p)?.inTurn) === JSON.stringify([{ id: 'e1' }])), 'the step: read').toBe(true)
  expect(posts.filter(p => p.kind === 'tool'), 'only our tools').toEqual([{ kind: 'tool', toolUseId: 'tu1', agent: 'main', turn: 'm1', epoch: posts[0].epoch, seq: expect.any(Number), socket: '/tmp/ew/m1.sock' }])
  expect(snaps.some(p => p.state === 'needs_you'), 'the dialog').toBe(true)
  const last = snaps.at(-1)
  expect(last.state, 'main aborted; the seeded subagent works on').toBe('working')
  expect(last.loops.map((l: any) => l.agent)).toEqual(['sub-1'])
})

/** RFC-038 D3: a restarted plugin server has the same socket path (keyed by Claude Code's pid) and none of the turn. */
test('turn: a snapshot naming another server boot sends the turn again; the same boot sends nothing', async ($, on) => {
  const posts: any[] = []
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/turn') {
      posts.push(JSON.parse(String(e.init?.body)))
      return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
  })
  on('agent.list', () => ({ value: [] as never }))
  const at = (boot: string) => ({ ...SNAP, modSocket: '/tmp/ew/m1.sock', boot })
  // Each relay ends after its snapshot (the server went): the same server, then a restarted one.
  const { spawns, clock } = engine(on, { polled: at('boot-1'), pushes: [[line(1, at('boot-1'))], [line(1, at('boot-1'))], [line(1, at('boot-2'))]] })
  await start($, clock)
  await clock.settle()
  const first = posts.length
  expect(first, 'the first snapshot went').toBeGreaterThan(0)
  expect(spawns.length).toBe(1)
  for (let i = 0; i < 40 && spawns.length < 2; i++) await clock.advance(1_000)
  await clock.settle()
  const before = posts.length
  expect(spawns.length).toBe(2)
  expect(before, 'the same server again: nothing').toBe(first)
  for (let i = 0; i < 40 && spawns.length < 3; i++) await clock.advance(1_000)
  await clock.settle()
  expect(spawns.length).toBeGreaterThanOrEqual(3)
  expect(posts.slice(before).filter(p => p.kind === 'snapshot').length, 'the restarted server gets the turn, once').toBe(1)
})

/**
 * RFC-039 D7: the window's root (`$.session.root()`) told to the plugin's server (`POST /root`), so it names the
 * window after that checkout; `/rename` tells it a person named the window (`POST /rename-seen`).
 */
test('D7 root: posted at start, before a prompt when it moved, after /cd and a main-loop worktree move; never for a subagent; unchanged sends nothing', async ($, on) => {
  const roots: string[] = []
  let root = '/work'
  on('session.root', () => ({ value: root }))
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/root') {
      roots.push(JSON.parse(String(e.init?.body)).path)
      return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('agent.list', () => ({ value: [] as never }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('command.run', () => ({ text: 'ran' }))
  on('tool.call', () => ({ result: 'ran' }) as never)
  const { clock } = engine(on, { polled: { ...SNAP, modSocket: '/tmp/ew/m1.sock', boot: 'b1' } })
  await start($, clock)
  await clock.settle()
  expect(roots).toEqual(['/work'])
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } } as never)
  await clock.settle()
  expect(roots, 'unchanged: nothing').toEqual(['/work'])
  root = '/work/../wt-a'
  await $.command.run({ command: 'cd', args: '../wt-a' })
  await clock.settle()
  expect(roots.at(-1)).toBe('/work/../wt-a')
  root = '/wt-b'
  await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'w1', agentId: 'sub-1' } as never).catch(() => {})
  await clock.settle()
  expect(roots.at(-1), "a subagent's worktree is not the window's").toBe('/work/../wt-a')
  await $.tool.call({ tool: 'EnterWorktree', tool_use_id: 'w2' } as never).catch(() => {})
  await clock.settle()
  expect(roots.at(-1)).toBe('/wt-b')
  root = '/wt-c' // moved with no event the mod hears: the next prompt carries it
  await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'composer' } } as never)
  await clock.settle()
  expect(roots).toEqual(['/work', '/work/../wt-a', '/wt-b', '/wt-c'])
})

test('D7 root: a prompt waits at most 300 ms for a server that never answers, then runs', async ($, on) => {
  let roots = 0
  on('session.root', () => ({ value: '/work' }))
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/root') {
      roots++
      return new Promise<never>(() => {})
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('agent.list', () => ({ value: [] as never }))
  const entered: string[] = []
  on('prompt.submit', (_$, e) => (entered.push(e.text), { text: e.text }))
  const { clock } = engine(on, { polled: { ...SNAP, modSocket: '/tmp/ew/m1.sock', boot: 'b1' } })
  await start($, clock)
  const p = $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } } as never)
  await clock.advance(299)
  expect(entered, 'still waiting').toEqual([])
  await clock.advance(2)
  await p
  expect(entered).toEqual(['go'])
  expect(roots, 'one post in flight: the prompt did not start a second').toBe(1)
})

test('D7 /rename: rename-seen goes after the command ran, with no body; the command result is untouched', async ($, on) => {
  const order: string[] = []
  on('session.root', () => ({ value: '/work' }))
  on('http.fetch', (_$, e) => {
    if (e.url === 'http://einweave/rename-seen') order.push(`seen body=${e.init?.body === undefined ? 'none' : 'some'}`)
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('agent.list', () => ({ value: [] as never }))
  on('command.run', (_$, e) => (order.push(`ran ${e.command} ${e.args}`), { text: 'Session renamed to: fix login' }))
  const { clock } = engine(on, { polled: { ...SNAP, modSocket: '/tmp/ew/m1.sock', boot: 'b1' } })
  await start($, clock)
  const r = await $.command.run({ command: 'rename', args: 'fix login' })
  await clock.settle()
  expect(r).toEqual({ text: 'Session renamed to: fix login' })
  expect(order).toEqual(['ran rename fix login', 'seen body=none'])
})
