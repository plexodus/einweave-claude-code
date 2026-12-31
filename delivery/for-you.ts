/**
 * `for_you` (bridge #323): addressed work the server could not push to this session -- no holder online, no
 * gateway, and this window's scope (e.g. `none`) refused it. A status, not the entry: the work stays owed and
 * waits in the takeable list. Kept here until the next prompt, then told to the model as ONE line in the
 * UserPromptSubmit hook's context (the same answer that carries the missed-entry notice) -- no turn of its own.
 */
import { stripControlChars } from "../control-chars";
import type { ForYouPayload } from "../vendor/einweave-agent-sdk/core/index.js";
import { renderForYou } from "../vendor/einweave-agent-sdk/index.js";

/** Ids already told (a resume replays frames): bounded, oldest forgotten first. */
const SEEN_MAX = 500;

/** One line for any number of items: the newest named, the rest counted. */
export function forYouNote(items: readonly ForYouPayload[]): string | null {
  if (items.length === 0) return null;
  // In the SDK's words (BD-115); cleaned here, since this line reaches the model as hook context, not through the tag.
  const latest = stripControlChars(renderForYou(items[items.length - 1]!));
  return items.length === 1
    ? `einweave: 1 new for you — ${latest}. This window's scope did not take it; /einweave:take picks it up.`
    : `einweave: ${items.length} new for you (latest: ${latest}). This window's scope did not take them; /einweave:take lists them.`;
}

export function forYouBox() {
  const seen = new Set<string>();
  let queue: ForYouPayload[] = [];
  return {
    add(item: ForYouPayload): void {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!);
      queue.push(item);
    },
    /** The line for the next prompt, once: taking it empties the box. */
    take(): string | null {
      const note = forYouNote(queue);
      queue = [];
      return note;
    },
  };
}
