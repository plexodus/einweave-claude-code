/**
 * The thread brief as the model reads it (design 2026-12-10, step 2b): what a `take` hands the session, rendered in
 * `read_thread`'s shape (the same row `shape`, JSON) so one reader reads both the same way. Pure: the caller acks
 * `folded` and marks `readRuns` AFTER this returns (nothing fallible after the ack).
 *
 * - Folded rows (owed, shown in full) are acked by the caller once rendered; a folded row this process already
 *   PUSHED (`alreadyShown`) is a one-line reference, not repeated and not acked — the host's receipt owns it.
 * - Size: the text stays within `maxChars`. Over it, context replies go first (oldest first), then unread from the
 *   end; a folded reply never goes. What is not rendered is neither acked nor marked: `readRuns` hold only
 *   replies rendered in full.
 */
import { isUnread } from "./read-state";
import type { ThreadBrief } from "./vendor/einweave-agent-sdk/index.js";
import { quoteName } from "./session-name";

type Row = ThreadBrief["replies"][number];

export interface BriefViewOptions {
  /** `read_thread`'s row shape (sender, content, url, what it answers…). */
  shape(row: Row): Record<string, unknown>;
  /** Has this process already pushed this entry to the model? */
  alreadyShown(id: string): boolean;
  /** The channel's name, for the header. */
  channelName: string | null;
  now: number;
  maxChars: number;
  /** False when this session already held the thread (the take changed nothing). */
  taken?: boolean;
}

/** Most runs the server takes in one mark (its `MAX_RUNS_PER_READ`); replies past it stay unread. */
const MAX_READ_RUNS = 50;

export interface BriefView {
  text: string;
  /** Folded ids rendered in full: ack these. */
  ackIds: string[];
  /** What to mark read, `[from, to]` = above `from`, up to `to`: the unread replies rendered in full. Empty: nothing. */
  readRuns: [from: number, to: number][];
  /** Replies the size guard left out. */
  dropped: number;
}

/** How long since `iso`, coarse on purpose ("3 min", "2 h"): the model needs freshness, not a clock. Null: unknown. */
function span(iso: string | null | undefined, now: number): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} d`;
}

/** "3 min ago". */
export function ago(iso: string | null | undefined, now: number): string {
  const d = span(iso, now);
  return d === null ? "at an unknown time" : d === "" ? "just now" : `${d} ago`;
}

/** "for 3 min" -- how long a state has lasted. */
export function lasting(iso: string | null | undefined, now: number): string {
  const d = span(iso, now);
  return d === null ? "for an unknown time" : d === "" ? "just now" : `for ${d}`;
}

/**
 * How a hold came to a session, in words: the ONE phrasing of a hold event's `via` (the brief's arrival line and the
 * session view). An unknown via prints as itself.
 */
export function holdHow(via: string): string {
  switch (via) {
    case "start": return "started the thread";
    case "reply": return "first reply";
    case "take": return "taken";
    case "handover": return "handed over";
    case "carry": return "carried over by /clear";
    case "lease": return "moved with the gateway seat";
    default: return via;
  }
}

/** A session's turn state in words (`needs_you` → "needs you"). */
export function turnWords(state: string): string {
  return state === "needs_you" ? "needs you" : state;
}

/** "from \"main\" on Mac (claude-code), last reported idle 3 min ago". Null: nobody held it before. */
export function arrivalLine(a: ThreadBrief["arrival"], now: number): string | null {
  if (!a) return null;
  const at = ago(a.at, now);
  const f = a.from;
  const where = f ? [f.host ? `on ${f.host}` : null, f.client ? `(${f.client})` : null].filter(Boolean).join(" ") : "";
  const who = f ? `${quoteName(f.name, "a session")}${where ? ` ${where}` : ""}` : null;
  const turn = a.lastTurn ? `, last reported ${turnWords(a.lastTurn.state)} ${ago(a.lastTurn.at, now)}` : "";
  // A move brings the thread FROM a session; a post or new thread of this session's own took it after the other let go.
  const moved = a.via === "handover" || a.via === "take" || a.via === "carry" || a.via === "lease";
  if (moved) return `${holdHow(a.via)} ${at}${who ? ` from ${who}${turn}` : ""}`;
  return `held by this session (${holdHow(a.via)}) ${at}${who ? `, after ${who} let go${turn}` : ""}`;
}

export function renderBrief(b: ThreadBrief, o: BriefViewOptions): BriefView {
  const folded = new Set(b.folded.map((f) => f.id));
  const unread = (r: { seq: number }) => isUnread(b.thread, r.seq);
  const threadId = b.thread.id;

  const rowOf = (r: Row) => {
    if (folded.has(r.id) && o.alreadyShown(r.id)) {
      return { id: r.id, seq: r.seq, already_shown: `${r.senderName ?? r.agentName ?? "someone"} at ${r.createdAt} — already in this conversation` };
    }
    return {
      ...o.shape(r),
      ...(r.excerpt ? { excerpt: `…${r.excerpt.shown}/${r.excerpt.total} chars — read_thread(thread_id: "${threadId}", since_seq: ${r.seq - 1}, limit: 1) for all of it` } : {}),
      ...(folded.has(r.id) ? { new: true } : {}),
    };
  };

  // Drop order: context (already read) oldest first, then unread newest first. Never a folded one.
  const order = [
    ...b.replies.filter((r) => !unread(r) && !folded.has(r.id)),
    ...b.replies.filter((r) => unread(r) && !folded.has(r.id)).reverse(),
  ];
  const kept = new Set(b.replies.map((r) => r.id));

  // Where the replies left out to fit can be read: from the first UNREAD one left out (the server's continuation
  // lies beyond them), or nothing to chase when only replies already read were left out.
  const droppedNote = (shown: number): string | null => {
    const dropped = b.replies.length - shown;
    if (dropped === 0) return null;
    const left = b.replies.filter((r) => !kept.has(r.id) && unread(r)).map((r) => r.seq);
    const n = `${dropped} repl${dropped === 1 ? "y" : "ies"} left out to fit`;
    return left.length > 0 ? `${n}; read the unread ones with read_thread(thread_id: "${threadId}", since_seq: ${Math.min(...left) - 1}).` : `${n} (already read).`;
  };

  const build = () => {
    const replies = b.replies.filter((r) => kept.has(r.id));
    const arrival = arrivalLine(b.arrival, o.now);
    const dropped = b.replies.length - replies.length;
    const continuation = `read_thread(thread_id: "${threadId}", since_seq: ${b.more.nextSinceSeq})`;
    const hint = [
      b.more.olderCount > 0 ? `${b.more.olderCount} older repl${b.more.olderCount === 1 ? "y" : "ies"} not shown (read_thread(thread_id: "${threadId}") from the start).` : null,
      droppedNote(replies.length),
      b.more.unreadBeyond > 0 ? `${b.more.unreadBeyond} unread repl${b.more.unreadBeyond === 1 ? "y" : "ies"} after these: ${continuation}.` : null,
      b.owedLeft > 0 ? `${b.owedLeft} more open entr${b.owedLeft === 1 ? "y" : "ies"} of this thread arrive as messages.` : null,
      `Reply with reply(channel_id: "${b.thread.channelId}", thread_id: "${threadId}", text: ...).`,
    ]
      .filter(Boolean)
      .join(" ");
    const body = {
      thread: {
        id: threadId,
        ...(typeof b.thread.key === "string" ? { key: b.thread.key } : {}),
        title: b.thread.title,
        kind: b.thread.kind,
        status: b.thread.status,
        ...(o.channelName ? { channel: `#${o.channelName}` } : {}),
        reply_count: b.thread.replyCount,
        // BD-115: a work item's header, as the server rendered (and, for size, cut) it for this reader.
        ...(b.work
          ? { work: { text: b.work.text, ...(b.work.excerpt ? { excerpt: `…${b.work.excerpt.shown}/${b.work.excerpt.total} chars — read_thread(thread_id: "${threadId}") for all of it` } : {}) } }
          : {}),
      },
      ...(arrival ? { arrival } : {}),
      ...(b.root ? { root: rowOf(b.root) } : {}),
      replies: replies.map(rowOf),
      hint,
    };
    const head = o.taken === false ? "This session already held the thread. Its brief:" : "This session now holds the thread. Its brief:";
    return { text: `${head}\n${JSON.stringify(body, null, 1)}`, dropped };
  };

  let out = build();
  for (const r of order) {
    if (out.text.length <= o.maxChars) break;
    kept.delete(r.id);
    out = build();
  }

  const fullyShown = (r: Row) => kept.has(r.id) && !r.excerpt;
  const ackIds = [...(b.root && folded.has(b.root.id) && !b.root.excerpt ? [b.root] : []), ...b.replies.filter((r) => folded.has(r.id) && fullyShown(r))]
    .filter((r) => !o.alreadyShown(r.id))
    .map((r) => r.id);

  // The server's run, from the position: every unread reply in it is in the brief. It stops at the first UNREAD one this
  // render did not show in full (one read before, dropped for size, is no hole).
  const bySeq = [...b.replies].sort((x, y) => x.seq - y.seq);
  const readRuns: [number, number][] = [];
  if (b.readRun) {
    const { fromSeq, toSeq } = b.readRun;
    let to = fromSeq;
    for (const r of bySeq.filter((x) => x.seq > fromSeq && x.seq <= toSeq)) {
      if (!fullyShown(r) && unread(r)) break;
      to = r.seq;
    }
    if (to > fromSeq) readRuns.push([fromSeq, to]);
  }
  // Past it (after an excerpt, or an owed reply shown on its own) each reply shown in full counts for itself alone: the
  // brief may have left out unread ones between two of them.
  const past = readRuns[0]?.[1] ?? 0;
  for (const r of bySeq) if (r.seq > past && unread(r) && fullyShown(r) && readRuns.length < MAX_READ_RUNS) readRuns.push([r.seq - 1, r.seq]);

  return { text: out.text, ackIds, readRuns, dropped: out.dropped };
}
