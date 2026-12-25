/**
 * A `GET /api/agents/:id/sessions` row as the server sends it (the protocol's `AgentSession`, SDK 0.53): every
 * field present, so a test cannot lean on a field the server always sends being absent. Override what the test is
 * about.
 */
import type { AgentSession } from "../vendor/einweave-agent-sdk/index.js";

type HeldThread = AgentSession["heldThreads"][number];
/** A held thread as the server names it; started by a post, never moved, unless overridden. */
export function heldThread(id: string, title: string | null = "A thread", over: Partial<HeldThread> = {}): HeldThread {
  return { id, key: null, title, channelId: "02000000-0000-7000-8000-00000000000a", channelName: "general", heldSince: "2026-11-05T09:00:00.000Z", via: "start", movedVia: null, movedAt: null, ...over };
}

export function sessionRow(over: Partial<Omit<AgentSession, "holds">> & { id: string }): AgentSession {
  const heldThreads = over.heldThreads ?? [];
  return {
    name: "",
    nameSource: "derived",
    details: { folder: null, branch: null, client: null, host: null },
    runtimeTitle: null,
    capabilities: [],
    kind: "session",
    gateway: false,
    scope: { mode: "all", channelIds: [] },
    state: "live",
    online: true,
    parked: false,
    lastSeenAt: null,
    activity: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    hiddenHolds: 0,
    turnThreads: [],
    hiddenTurnThreads: 0,
    ...over,
    // The server's `holds` IS the held threads' ids: a fixture cannot set one without the other.
    heldThreads,
    holds: heldThreads.map((t) => t.id),
  };
}
