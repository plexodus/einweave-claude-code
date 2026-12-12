/**
 * The thread brief as the model reads it (design 2026-12-10, step 2b): what a `take` hands the session, rendered in
 * `read_thread`'s shape (the same row `shape`, JSON) so one reader reads both the same way. Pure: the caller acks
 * `folded` and marks `readTo` AFTER this returns (nothing fallible after the ack).
 *
 * - Folded rows (owed, shown in full) are acked by the caller once rendered; a folded row this process already
 *   PUSHED (`alreadyShown`) is a one-line reference, not repeated and not acked — the host's receipt owns it.
 * - Size: the text stays within `maxChars`. Over it, context replies go first (oldest first), then unread from the
 *   end; a folded reply never goes. What is not rendered is neither acked nor marked: `readTo` is the read run
 *   clipped to the last reply rendered in full.
 */
import type { ThreadBrief } from "./vendor/einweave-agent-sdk/index.js";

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

export interface BriefView {
  text: string;
  /** Folded ids rendered in full: ack these. */
  ackIds: string[];
  /** Mark read up to here (`readRun.fromSeq` → this), or null: nothing to mark. */
  readTo: number | null;
  /** Replies the size guard left out. */
  dropped: number;
}

/** "3 min ago" — coarse on purpose: the model needs freshness, not a clock. */
export function ago(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "at an unknown time";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** "from \"main\" on Mac (claude-code), last reported idle 3 min ago". Null: nobody held it before. */
export function arrivalLine(a: ThreadBrief["arrival"], now: number): string | null {
  if (!a) return null;
  const how = a.via === "handover" ? "handed over" : a.via === "take" ? "taken" : a.via === "carry" ? "carried over" : `held (${a.via})`;
  const f = a.from;
  if (!f) return `${how} ${ago(a.at, now)}`;
  const name = f.name ? `"${f.name}"` : "a session";
  const where = [f.host ? `on ${f.host}` : null, f.client ? `(${f.client})` : null].filter(Boolean).join(" ");
  const turn = a.lastTurn ? `, last reported ${a.lastTurn.state} ${ago(a.lastTurn.at, now)}` : "";
  return `${how} ${ago(a.at, now)} from ${name}${where ? ` ${where}` : ""}${turn}`;
}

export function renderBrief(b: ThreadBrief, o: BriefViewOptions): BriefView {
  const folded = new Set(b.folded.map((f) => f.id));
  const readSeq = b.thread.readSeq;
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

  // Drop order: context (seq <= readSeq) oldest first, then unread newest first. Never a folded one.
  const order = [
    ...b.replies.filter((r) => r.seq <= readSeq && !folded.has(r.id)),
    ...b.replies.filter((r) => r.seq > readSeq && !folded.has(r.id)).reverse(),
  ];
  const kept = new Set(b.replies.map((r) => r.id));

  // Where the replies left out to fit can be read: from the first UNREAD one left out (the server's continuation
  // lies beyond them), or nothing to chase when only replies already read were left out.
  const droppedNote = (shown: number): string | null => {
    const dropped = b.replies.length - shown;
    if (dropped === 0) return null;
    const unread = b.replies.filter((r) => !kept.has(r.id) && r.seq > readSeq).map((r) => r.seq);
    const n = `${dropped} repl${dropped === 1 ? "y" : "ies"} left out to fit`;
    return unread.length > 0 ? `${n}; read the unread ones with read_thread(thread_id: "${threadId}", since_seq: ${Math.min(...unread) - 1}).` : `${n} (already read).`;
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

  // The server's run covers replies shown in full; it stops at the first one this render did not show in full.
  let readTo: number | null = null;
  if (b.readRun) {
    readTo = b.readRun.fromSeq;
    for (const r of b.replies.filter((x) => x.seq > b.readRun!.fromSeq && x.seq <= b.readRun!.toSeq).sort((x, y) => x.seq - y.seq)) {
      if (!fullyShown(r)) break;
      readTo = r.seq;
    }
    if (readTo === b.readRun.fromSeq) readTo = null;
  }

  return { text: out.text, ackIds, readTo, dropped: out.dropped };
}
