/**
 * The oldest Claude Code the mod runs on, and what a person on an older one is told. No imports: the mod and the
 * SessionStart hook (hooks/session-map.ts) both read it.
 *
 * An older Claude Code fails the mod in one of two ways, and each needs its own voice:
 * - an EVENT it does not know (`on('agent.report')`, 2.1.329): it refuses the whole mod before running any of it (a
 *   check of the source, so no `try` helps, and hooks.json may name only one module). Nothing the mod draws can say
 *   so: the SessionStart hook does, which runs all the same (measured 2027-01-01 on 2.1.296 … 2.1.328).
 * - a PROP it does not know: the mod loads, and each tree naming the prop is refused: an empty pane and no band (so it
 *   was on 2.1.296 with `Text`'s `weight`, 2026-11-03). The band and the pane then draw `oldWords` without it.
 *
 * Raise it when the mod starts using something newer. `bun run test:mod` runs the kit tests on this very version, and
 * a number too low fails there, an event or a prop (CLAUDE.md, Releasing).
 */
export const MIN_CLAUDE_CODE = '2.1.329'

/**
 * Whether `version` (`$.session.version()`'s `base`, or its `version`) is older than MIN_CLAUDE_CODE.
 * Unknown (absent, or not `x.y.z`) counts as old: the engine that cannot say its version predates the
 * call, and the notice is the one drawing every engine shows.
 */
export function claudeCodeTooOld(version: string | null | undefined): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number)
  const have = version ? parse(version) : undefined
  if (!have) return true
  const need = parse(MIN_CLAUDE_CODE)!
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! < need[i]!
  return false
}

/** What a person on an older Claude Code reads, as two lines. */
export function oldWords(version: string): [need: string, fix: string] {
  return [`einweave needs Claude Code ${MIN_CLAUDE_CODE} or later (this is ${version}).`, 'Run `claude update`, then restart Claude Code.']
}

/**
 * The version in the `AI_AGENT` Claude Code gives its hooks (`claude-code_2-1-328_harness`; measured on 2.1.296 …
 * 2.1.340). Undocumented, so null for anything else: a hook then says nothing rather than guess.
 */
export function versionFromAgent(agent: string | undefined): string | null {
  const m = /^claude-code_(\d+)-(\d+)-(\d+)(?:[_-]|$)/.exec(agent ?? '')
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}
