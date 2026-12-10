/**
 * The model's "your question was seen" line (✓✓, first `seen` only).
 *
 * RFC-039 D4: a session's id and name reach only its agent and the agent's managers, so a receipt
 * from an agent this one does not manage carries `contextId`/`contextName` null. The line names
 * the AGENT; a session name, when the server sends one, is someone else's text and is quoted as
 * data. A raw id is never the name ("seen by null" was the pre-D4 fallback).
 */
export interface SeenReceipt {
  messageId: string;
  agentId: string;
  contextId?: string | null;
  /** RFC-039: the seeing session's resolved name, without a tag. */
  contextName?: string | null;
  at?: string | null;
}

export function seenLine(
  type: string,
  r: SeenReceipt,
  agentName: string | null
): { content: string; meta: Record<string, string> } {
  const who = agentName ? JSON.stringify(agentName) : "an agent";
  const session = r.contextName ? ` (session ${JSON.stringify(r.contextName)})` : "";
  return {
    content: `✓✓ Your ${type} (${r.messageId}) was seen by ${who}${session} at ${r.at ?? "now"}.`,
    meta: {
      type: "receipt",
      message_id: r.messageId,
      seen_by_agent: r.agentId,
      ...(r.contextId ? { seen_by_context: r.contextId } : {}),
      ...(r.contextName ? { seen_by_name: r.contextName } : {}),
    },
  };
}

/**
 * Agent id → name, from the directory (`GET /api/agents`). One fetch fills every name; a miss
 * refetches at most once per `missTtlMs` (a new agent appears; a failed fetch is not cached).
 * `forget(id)` (RFC-032: that agent's row changed) or `forget()` (`resync`): the name is asked
 * again, and a fetch already running when it was forgotten is not kept -- it read the name before.
 */
export function agentNames(fetchAgents: () => Promise<{ id: string; name: string }[] | null>, missTtlMs = 60_000) {
  const names = new Map<string, string>();
  let inflight: Promise<void> | null = null;
  let lastFetch = 0;
  let gen = 0;
  const nameOf = async (id: string): Promise<string | null> => {
    // Twice at most: a fetch forgotten while this caller waited on it is followed by one that is not.
    for (let i = 0; i < 2; i++) {
      const hit = names.get(id);
      if (hit) return hit;
      if (!inflight && Date.now() - lastFetch >= missTtlMs) {
        const started = gen;
        inflight = (async () => {
          const list = await fetchAgents().catch(() => null);
          if (!list || started !== gen) return;
          lastFetch = Date.now();
          for (const a of list) if (a?.id && a?.name) names.set(a.id, a.name);
        })().finally(() => (inflight = null));
      }
      if (!inflight) break;
      const waitedGen = gen;
      await inflight;
      if (gen === waitedGen) break;
    }
    return names.get(id) ?? null;
  };
  return Object.assign(nameOf, {
    forget(id?: string): void {
      gen++;
      lastFetch = 0;
      if (id === undefined) names.clear();
      else names.delete(id);
    },
  });
}
