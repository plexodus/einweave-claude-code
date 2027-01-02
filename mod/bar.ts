/**
 * The pane's scroll bar, its arithmetic alone: where the thumb is for a place in the body, and which place a
 * row of the bar means. Drawn by mod/scrollbar.tsx, beside the pane's one window (model.ts windowOff).
 *
 * WHY NOT THE KIT'S OWN (`overflowY="scroll"`, Claude Code 2.1.337): the engine keeps the place as rows from
 * the top and commits it apart from the tree, so rows arriving above (an Inbox ask, older replies) or a change
 * of tab drew one or more frames on the wrong rows, and near the end never came back (frame by frame,
 * 2.1.358, plan 2027-01-01-mod-scroll-bar.md). Our window's place and its rows are one state.
 */

/** What the bar shows: whose body (the tab), rows above the window, the window's rows, the body's. `seq`: the move this answers. */
export type BarView = { tab: string; top: number; room: number; total: number; seq?: number }

/** A move the person made on a tab's bar: the rows to have above its window. `held`: the button is still down. */
export type BarMove = { tab: string; top: number; seq: number; held: boolean }

export interface BarGeo {
  /** Rows an arrow takes at each end; 0 where the bar is too short for them. */
  arrow: number
  thumb: number
  /** Rows the thumb can move, never 0. */
  free: number
  /** The most rows above the window. */
  max: number
}

/** The shortest bar that still has a track worth the name between two arrows. */
const ARROWS_FROM = 5

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

/** The bar for a body that overflows its window; null when all of it shows (no bar). */
export function barGeo(v: Pick<BarView, 'room' | 'total'>): BarGeo | null {
  const max = v.total - v.room
  if (max <= 0 || v.room < 2) return null
  const arrow = v.room >= ARROWS_FROM ? 1 : 0
  const track = v.room - 2 * arrow
  const thumb = clamp(Math.round((track * v.room) / v.total), 1, track - 1)
  return { arrow, thumb, free: track - thumb, max }
}

/** Where the thumb starts on the track, to the fraction: what a drag measures from. */
export const thumbStart = (top: number, g: BarGeo): number => (clamp(top, 0, g.max) / g.max) * g.free

/**
 * The track row the thumb is drawn from. It touches an end only when the window does (a row hidden is a row shown
 * hidden), save on a track with two places for it, which are the ends.
 */
export function thumbRow(top: number, g: BarGeo): number {
  if (top <= 0) return 0
  if (top >= g.max) return g.free
  return g.free < 2 ? Math.round(thumbStart(top, g)) : clamp(Math.round(thumbStart(top, g)), 1, g.free - 1)
}

/** The rows above the window that put the thumb's start at `start` on the track. */
export const topAt = (start: number, g: BarGeo): number => clamp(Math.round((start / g.free) * g.max), 0, g.max)

/** What is under row `y` of the bar. */
export function barHit(y: number, top: number, g: BarGeo): 'up' | 'down' | 'thumb' | 'track' {
  const row = y - g.arrow
  if (row < 0) return 'up'
  if (row >= g.thumb + g.free) return 'down'
  const at = thumbRow(top, g)
  return row >= at && row < at + g.thumb ? 'thumb' : 'track'
}

/** A bar's post, or null for anything else: `ui.message` hands on whatever a module sent. */
export function barMove(data: unknown): BarMove | null {
  const d = data as Partial<BarMove> | null
  return d && typeof d === 'object' && typeof d.tab === 'string' && Number.isFinite(d.top) && Number.isFinite(d.seq) && typeof d.held === 'boolean'
    ? { tab: d.tab!, top: d.top!, seq: d.seq!, held: d.held }
    : null
}
