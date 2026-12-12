/**
 * The push gate (design 2026-12-10 §7b m2). A reply committed between a brief take's commit and the brief's build
 * reaches this socket live AND appears in the brief's `folded`. While a brief take of thread T is in flight, a
 * push of T waits here; the take opens the gate (in its `finally`, after the render and the ack) with the ids it
 * ACKED. Only those are dropped — `Session.ack` already settled them; anything else is pushed as usual.
 *
 * A failed render or take opens with the empty set: everything is pushed (and the caller's reconcile brings the
 * folded rows that were never pushed). The take never awaits anything the gate blocks, so it cannot deadlock.
 * Head-of-line: the SDK drains pushes one at a time, so a waiting push of T holds every thread's pushes for the
 * take's duration (≤ its HTTP timeout + render) — accepted.
 */
export interface BriefGate {
  /** A brief take of `threadId` is in flight: returns the opener (call exactly once, in a `finally`). */
  begin(threadId: string): (acked: ReadonlySet<string>) => void;
  /** Whether to push an entry of `threadId` (waits while a brief take of it is in flight). */
  admit(threadId: string | null, entryId: string): Promise<boolean>;
}

export function briefGate(): BriefGate {
  /** threadId → the acked ids of every brief take in flight, once each opens. */
  const inFlight = new Map<string, Promise<ReadonlySet<string>>>();
  return {
    begin(threadId) {
      let open!: (acked: ReadonlySet<string>) => void;
      const mine = new Promise<ReadonlySet<string>>((resolve) => (open = resolve));
      const before = inFlight.get(threadId);
      // Two takes of one thread at once: a push waits for both, and is dropped if either acked it.
      const combined = before ? Promise.all([before, mine]).then(([a, b]) => new Set([...a, ...b])) : mine;
      inFlight.set(threadId, combined);
      let opened = false;
      return (acked) => {
        if (opened) return;
        opened = true;
        open(acked);
        void combined.then(() => {
          if (inFlight.get(threadId) === combined) inFlight.delete(threadId);
        });
      };
    },
    async admit(threadId, entryId) {
      const waiting = threadId ? inFlight.get(threadId) : undefined;
      if (!waiting) return true;
      return !(await waiting).has(entryId);
    },
  };
}
