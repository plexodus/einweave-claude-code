/**
 * Someone else's text in MODEL-visible prose is quoted data, never structure (RFC-039 D8; plan 2026-12-12 [m3]).
 * A session name has `quoteName` (session-name.ts); a channel name and a thread title have these. A JSON field needs
 * neither: JSON already quotes it.
 */

/**
 * A channel name the way people write it, `#general` or `#Micronomy/marketing` (RFC-043 D16: a channel in a space is
 * named with it); one that could read as words or punctuation is JSON-quoted.
 */
const PLAIN_CHANNEL = /^[\p{L}\p{N}._-]+(?:\/[\p{L}\p{N}._-]+)?$/u;
export function channelRef(name: string): string {
  return `#${PLAIN_CHANNEL.test(name) ? name : JSON.stringify(name)}`;
}

/**
 * A thread title: always one JSON-quoted string (its quotes and newlines escaped). The /clear and released notes
 * (`clear-note.ts` `safeTitle`) clean harder first, since they reach SessionStart context: bidi and zero-width
 * characters dropped, `<`/`>` neutralised so no tag opens, capped at 80. Same rule (quoted data), a stricter channel.
 */
export function titleRef(title: string): string {
  return JSON.stringify(title);
}
