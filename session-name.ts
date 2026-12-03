/**
 * RFC-039 D8 — every reader shows a session's RESOLVED name (manual, the runtime's title, or derived: the server's
 * one derivation), and none parses or composes a label. The server sends it as a field: a hold's `holder.name`, a
 * sessions row's `sessionName`, `authenticated.name`. An older server sends only `label` (`Name · #id`): shown whole.
 *
 * A name is free text another session chose, so in MODEL-visible text it is quoted data (`quoteName`), never a bare
 * line, and a missing one is "another session", never a raw id (RFC-039 D4 fallbacks).
 */

/**
 * RFC-039 R2-M7: the agent's naming settings as a profile last read them (`<profile>/naming.json`, written from 0.55).
 * Logout deletes it from 0.54 on, so an older window's logout never leaves a newer window's cache behind.
 */
export const NAMING_CACHE_FILE = "naming.json";

/** The name to show: the server's resolved name, else (an older server) its label; null = none. */
export function sessionNameOf(resolved: string | null | undefined, label?: string | null): string | null {
  return resolved?.trim() || label?.trim() || null;
}

/** A session name in model-visible text: JSON-quoted (one line, its quotes escaped); none → `none`. */
export function quoteName(name: string | null | undefined, none = "another session"): string {
  return name ? JSON.stringify(name) : none;
}
