/**
 * `list_threads` for one channel (query bar PR 5b): its arguments → one SDK call, and that answer → what the model reads.
 * `query` is the search language; `similar` is the title check before a new thread (RFC-015 D5). Pure.
 */
import type { ChannelThreadList, ThreadSummary } from "./vendor/einweave-agent-sdk/index.js";
import { stripControlChars } from "./control-chars";
import { queryEchoView } from "./query-refusal";

export const SIMILAR_MIN = 3;
/** The server's title length. */
export const SIMILAR_MAX = 200;
export const THREADS_PAGE_MAX = 50;

export type ThreadListAsk = { mode: "similar"; title: string } | { mode: "list"; q: string; asked: boolean; unreadOnly: boolean; cursor?: string; limit?: number };

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** `takeable: true` is another list, with none of these: refused, so a duplicate check is never answered by it. */
export function refuseWithTakeable(args: Record<string, unknown>): void {
  const given = ["similar", "query"].filter((k) => str(args[k])).concat(args.unread_only === true ? ["unread_only"] : []);
  if (given.length) throw new Error(`takeable lists what this session could take: it takes no ${given.join(" or ")}. Call again without takeable.`);
}

/** Throws what the model should change; nothing is sent then. */
export function threadListAsk(args: Record<string, unknown>): ThreadListAsk {
  const query = str(args.query);
  const title = str(args.similar);
  const cursor = str(args.cursor);
  const limit = Number(args.limit);
  // Asked for and empty: the whole channel would be the answer to a check that never ran.
  if (!title && args.similar !== undefined && args.similar !== null) throw new Error("`similar` is the title of the thread you would start: nothing was searched.");
  if (title) {
    if (query) throw new Error("Pass one: `similar` finds threads with a similar title, `query` searches and filters.");
    if (cursor || args.limit !== undefined || args.unread_only === true) throw new Error("`similar` answers its few best matches: it takes no cursor, limit or unread_only.");
    // The server answers a shorter one with an empty list, which would read as "no such thread".
    if ([...title].length < SIMILAR_MIN) throw new Error(`\`similar\` needs at least ${SIMILAR_MIN} characters: nothing was searched.`);
    if ([...title].length > SIMILAR_MAX) throw new Error(`\`similar\` takes a title, at most ${SIMILAR_MAX} characters: shorten it.`);
    return { mode: "similar", title };
  }
  return {
    mode: "list",
    // `is:unread` first: an unclosed quote in the caller's words runs to the end, and would swallow a filter after it.
    q: [args.unread_only === true ? "is:unread" : "", query].filter(Boolean).join(" "),
    asked: query !== "",
    unreadOnly: args.unread_only === true,
    ...(cursor ? { cursor } : {}),
    ...(Number.isInteger(limit) && limit > 0 ? { limit: Math.min(limit, THREADS_PAGE_MAX) } : {}),
  };
}

function row(t: Pick<ThreadSummary, "id" | "key" | "title" | "kind" | "status" | "replyCount" | "unreadCount" | "lastActivityAt">) {
  return {
    thread_id: t.id,
    ...(typeof t.key === "string" ? { key: t.key } : {}),
    title: stripControlChars(t.title),
    // RFC-015 D3 / RFC-029 D2 — discussion | question | task | bug | feature | request.
    ...(typeof t.kind === "string" ? { kind: t.kind } : {}),
    status: t.status,
    replies: t.replyCount ?? 0,
    // ⚠️ `unread` absent, never defaulted to 0, when the server did not say: a made-up 0 claims everything is read.
    ...(typeof t.unreadCount === "number" ? { unread: t.unreadCount } : {}),
    last_activity: t.lastActivityAt,
  };
}

export function similarAnswer(data: { channelId: string; threads: ThreadSummary[] }) {
  const n = data.threads.length;
  return {
    channel_id: data.channelId,
    shown: n,
    hint: n
      ? `${n} similar thread(s) — if one is the same topic, continue it with reply(thread_id) instead of starting a new thread.`
      : "No similar threads — starting a new thread is fine (give it a title).",
    threads: data.threads.map(row),
  };
}

/**
 * ⚠️ Every sentence comes from what the server said, never from the page's rows: a page of read threads is not "all
 * read". `counts` are the whole channel's, on the first page only; absent, nothing is claimed.
 */
export function listAnswer(data: ChannelThreadList, ask: { asked: boolean; unreadOnly: boolean; cursor?: string }) {
  const { counts, nextCursor } = data;
  const shown = data.threads.length;
  const hints: string[] = [];
  if (shown === 0 && !ask.cursor && ask.asked) hints.push(ask.unreadOnly ? "No UNREAD thread in this channel matches; without unread_only, read ones are searched too." : "No thread in this channel matches.");
  if (counts && counts.unread > 0) hints.push(`${counts.unread} thread(s) in this channel have unread messages — read_thread(thread_id) reads one and marks it read.`);
  else if (counts && !ask.asked) hints.push("No unread threads in this channel.");
  if (nextCursor) hints.push(`${shown} shown, more match: call again with the same arguments and cursor = next_cursor.`);
  // Newest activity first, and live: a thread someone wrote in since page 1 is above every later page.
  else if (ask.cursor) hints.push("End of the list. A thread with new activity since the first page has moved to the top: list again without cursor to see it.");
  // A title sent as `query` by habit matches words, all of them: finding nothing says nothing about a duplicate.
  if (data.query.text.trim()) hints.push("The words were searched in titles and messages. To check for a thread like the one you would start, pass its title as `similar` instead.");
  return {
    channel_id: data.channelId,
    query: queryEchoView(data.query),
    ...(counts ? { counts: { open: counts.open, resolved: counts.resolved, unread: counts.unread } } : {}),
    shown,
    next_cursor: nextCursor,
    ...(hints.length ? { hint: hints.join(" ") } : {}),
    threads: data.threads.map(row),
  };
}
