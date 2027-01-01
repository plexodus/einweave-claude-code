/**
 * The pane's scroll bar (terminal only: a desktop scrolls its own surface). Behaves as Claude Code's own list
 * bars do (measured 2027-01-01, 2.1.358): the thumb drags, a press on the track puts the thumb's middle there
 * and drags on, an arrow moves a row and repeats while held, the thumb lights under the pointer. Unlike those
 * it is always drawn while rows are hidden, not only under the pointer.
 *
 * A `Client`, as only it holds the pointer from press to release, past its own edges. It never decides the
 * place: it posts where the person put it (`BarMove`), the hooks module moves the tab's window, and the answer
 * to that post says it has. Until then the bar shows what was asked, so the thumb never lags the pointer.
 */
import type { ClientModule, ClientPointerEvent, ClientSurface } from 'claude-code'

import type { BarGeo, BarMove, BarView } from './bar'
import { barGeo, barHit, thumbRow, thumbStart, topAt } from './bar'
import { PALETTE, RULE } from './model'

/** A held arrow: a row every REPEAT_MS, from the HOLD_TICKS-th tick on. */
const REPEAT_MS = 60
const HOLD_TICKS = 5

interface Live {
  view: BarView
  over: boolean
  /** Where the person put it, until the post's own answer comes back. */
  ask: { top: number; seq: number } | null
  seq: number
  /** Dragging: the pointer's place within the thumb. */
  grab: number | null
  /** Stops a held arrow's repeat. */
  hold: (() => void) | null
  /** This press moved the window, or pulled at its top: its release says where it is, with the button up. */
  moved: boolean
}
type Surface = ClientSurface<{ live: Live }>

const topOf = (live: Live) => live.ask?.top ?? live.view.top

function ask(live: Live, surface: Surface, top: number, held: boolean): void {
  live.ask = { top, seq: ++live.seq }
  live.moved = held
  surface.post({ tab: live.view.tab, ...live.ask, held } satisfies BarMove)
}

/** Pulled further up at the top: nothing moves, but the release says so, as a wheel tick there does (older replies). */
function atEnd(live: Live, by: number): void {
  if (by < 0) live.moved = true
}

function step(live: Live, surface: Surface, by: number): void {
  const g = barGeo(live.view)
  if (!g) return
  const top = Math.min(g.max, Math.max(0, topOf(live) + by))
  if (top === topOf(live)) return atEnd(live, by)
  ask(live, surface, top, true)
  surface.setState({ live })
}

function drag(live: Live, surface: Surface, g: BarGeo, row: number): void {
  const start = row - live.grab!
  const top = topAt(start, g)
  if (top !== topOf(live)) ask(live, surface, top, true)
  else if (top === 0) atEnd(live, start)
}

function release(live: Live, surface: Surface): void {
  live.hold?.()
  live.hold = null
  live.grab = null
  if (live.moved) ask(live, surface, topOf(live), false)
}

function pointer(live: Live, surface: Surface, e: ClientPointerEvent): void {
  const g = barGeo(live.view)
  // The row on the track, to the fraction where the terminal reports pixels (a cell's middle is its row).
  const row = (e.fine ? e.fine.y - 0.5 : e.y) - (g?.arrow ?? 0)
  const pressed = live.grab !== null || live.hold !== null
  if (e.type === 'enter' || e.type === 'leave') live.over = e.type === 'enter'
  else if (e.type === 'up') release(live, surface)
  else if (e.type === 'move') {
    // A release the terminal never reported: the button is up now.
    if (pressed && !e.button) release(live, surface)
    else if (g && live.grab !== null) drag(live, surface, g, row)
    else return
  } else if (g && e.button === 'left' && !pressed) {
    const hit = barHit(e.y, topOf(live), g)
    if (hit === 'thumb') live.grab = row - thumbStart(topOf(live), g)
    else if (hit === 'track') {
      live.grab = Math.floor(g.thumb / 2)
      drag(live, surface, g, row)
    } else {
      const by = hit === 'up' ? -1 : 1
      let ticks = 0
      live.hold = surface.every(REPEAT_MS, () => {
        if (++ticks >= HOLD_TICKS) step(live, surface, by)
      })
      step(live, surface, by)
    }
  } else return
  surface.setState({ live })
}

const ScrollBar: ClientModule<BarView, { live: Live }> = (view, surface) => {
  const { Box, Text } = surface.elements
  const live: Live = surface.state?.live ?? { view, over: false, ask: null, seq: 0, grab: null, hold: null, moved: false }
  if (view.tab !== live.view.tab) {
    // One instance for every tab (a new one would draw a frame late): a press on the last tab's bar ends with it.
    live.hold?.()
    Object.assign(live, { ask: null, grab: null, hold: null, moved: false })
  }
  live.view = view
  if (live.ask && view.seq === live.ask.seq) live.ask = null
  surface.onPointer(e => pointer(live, surface, e))
  const g = barGeo(view)
  if (!g) return <Box />
  const from = thumbRow(topOf(live), g)
  const lit = live.over || live.grab !== null
  const track = Array.from({ length: g.thumb + g.free }, (_, n) =>
    n >= from && n < from + g.thumb ? <Text key={`t${n}`} {...(lit ? { color: PALETTE.brand } : { dimColor: true })}>┃</Text> : <Text key={`t${n}`} color={RULE}>│</Text>,
  )
  return (
    <Box flexDirection="column" width={1} height={view.room}>
      {g.arrow ? <Text key="up" dimColor>↑</Text> : null}
      {track}
      {g.arrow ? <Text key="down" dimColor>↓</Text> : null}
    </Box>
  )
}
export default ScrollBar
