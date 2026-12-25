/**
 * What this agent has read of a thread (SDK 0.60). `readSeq`: everything up to here. `seen`: runs above it that already
 * reached the agent, `[from, to]` = above `from`, up to and including `to` -- a page read from the middle of a thread
 * leaves the replies before it unread.
 */
export interface ReadState {
  readSeq: number;
  seen?: readonly (readonly number[])[];
}

/** The one rule for "unread" (the server's own): above the position, and in no run already given. */
export function isUnread(read: ReadState, seq: number): boolean {
  return seq > read.readSeq && !(read.seen ?? []).some(([from, to]) => from! < seq && seq <= to!);
}
