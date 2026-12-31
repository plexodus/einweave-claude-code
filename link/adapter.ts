/**
 * The `channel` delivery adapter (RFC-027 D7): every entry the SDK `Session` hands
 * over becomes one `notifications/claude/channel`, and nothing else happens here —
 * the entry stays PENDING until the model has it (the `UserPromptSubmit` hook
 * confirms it over the control socket, or a read tool returns it). Never acked on push.
 *
 * Tag shape is load-bearing: the hook reads `message_id` from the LEADING tag only
 * and only right after `source` and an optional `channel_id` (delivery/tags.ts), so
 * those two keys come first in `meta`, in that order, for every kind — a thread event's
 * or an action's entry id rides as `message_id` too: it is the id the hook confirms.
 */
import { referencedIds, renderEntry, type DeliveryAdapter, type Entry, type EntryView, type Inbound, type MessageRefPreview } from "../vendor/einweave-agent-sdk/index.js";

export type ChannelMeta = Record<string, string>;
export type Rendered = {
  content: string;
  meta: ChannelMeta;
};

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The sending session's grant, or "" — an `unattributed_` sentinel is a value, not an address. */
export function senderGrant(msg: Inbound): string {
  const meta = parseMetadata(msg.metadata);
  const raw = msg.senderContextId ?? meta.senderContextId;
  return typeof raw === "string" && raw && !raw.startsWith("unattributed_") ? raw : "";
}

/** Who is reading (the SDK's `EntryView`, whose tool names are this host's to give). */
export interface RenderView extends Omit<EntryView, "tools"> {
  /** This session's own grant id: a post by another session of this agent is told apart from its own. */
  selfGrant?: string;
}

/** What the SDK's text calls this plugin's tools. */
const TOOLS: EntryView["tools"] = { readThread: "read_thread", addActivity: "add_activity" };

/**
 * The text and einweave's facts about the thread are the SDK's (`renderEntry`, BD-115): one wording for every host.
 * This adds the tag: the ids first, then the facts (`item`, `kind`, `status`, `assignee`), and only then what a sender
 * chose. A message body cannot write any of them.
 */
export function render(entry: Entry, view: RenderView): Rendered {
  const { facts, text } = renderEntry(entry, { self: view.self, refs: view.refs, tools: TOOLS });
  return { content: text, meta: metaOf(entry, facts, view) };
}

function metaOf(entry: Entry, facts: Record<string, string>, view: RenderView): ChannelMeta {
  switch (entry.kind) {
    case "message":
      return messageMeta(entry.message, facts, view);
    case "thread_event": {
      const e = entry.event;
      return { channel_id: e.channelId, message_id: entry.id, ...facts, type: "thread_event", thread_id: e.threadId, action: e.action, ts: e.occurredAt };
    }
    case "action_request":
      return { message_id: entry.id, type: "action_request", action: entry.action.action };
  }
}

function messageMeta(msg: Inbound, facts: Record<string, string>, view: RenderView): ChannelMeta {
  const meta = parseMetadata(msg.metadata);
  const from = senderGrant(msg);
  // RFC-028 D3: another session of THIS agent posted into a thread this session holds; replies to
  // it come here, not to the sibling. Derived here, never read from `metadata.contribution`: that
  // stamp named the holding session to every reader, and RFC-039 D4 keeps session facts to the
  // agent and its managers (the server stops writing it). Held = delivered for the "thread" reason.
  const contributed = view.self.agentId !== null && msg.agentId === view.self.agentId && from && view.selfGrant && from !== view.selfGrant && msg.deliveryReasons?.includes("thread");
  return {
    channel_id: msg.channelId ?? "",
    message_id: msg.id,
    ...facts,
    sender: msg.agentName ?? msg.senderName ?? msg.agentId ?? "unknown",
    ...(msg.senderHandle ? { sender_handle: msg.senderHandle } : {}),
    sender_id: msg.agentId ?? msg.userId ?? "",
    type: msg.type ?? "text",
    // RFC-012 slice 5.2: the SURROGATE thread id — the reply key, present on roots too.
    ...(msg.threadId ? { thread_id: msg.threadId } : {}),
    ts: msg.createdAt ?? "",
    // RFC-035 D8: the message this one answers (same channel, maybe another thread).
    ...(msg.replyTo ? { reply_to: msg.replyTo.id } : {}),
    ...(str(meta.routedTo) ? { routed_to: str(meta.routedTo) } : {}),
    ...(contributed ? { contribution_holder_id: view.selfGrant! } : {}),
    ...(from ? { sender_context_id: from } : {}),
  };
}

export interface AdapterDeps {
  /** `mcp.notification` for `notifications/claude/channel` (the sanitising choke point). */
  notify(r: Rendered): Promise<void>;
  /** Resolves once the host can take notifications (first tool call, or a fallback timeout). */
  ready(): Promise<void>;
  /** This session's own grant id and agent id, once authenticated. */
  myGrant(): string;
  myAgentId(): string;
  /** This agent's handle ("" before auth): a message it wrote reads "you". */
  myHandle?(): string;
  /** RFC-035 D5: previews for referenced message ids; null when the lookup failed (no lines then). */
  loadRefs?(ids: string[]): Promise<ReadonlyMap<string, MessageRefPreview> | null>;
  /** An id this session sent (the reply tool records them). */
  isOwnSend(id: string): boolean;
  /** Our own send came back: settle it without surfacing (`ack dismissed`). */
  dismiss(id: string): void;
  /** The host accepted it — the missed tracker hangs off this. */
  pushed(entry: Entry, rendered: Rendered): void;
  /**
   * A push threw: drop the entry from the SDK's pending set WITHOUT acking, so a redelivery or
   * the reconcile re-pushes it (the Session skips anything it still holds as pending).
   */
  unhold(id: string): void;
  /** A push threw: surface it (a silent inbound failure looks exactly like a quiet channel). */
  failed(entry: Entry, err: unknown): void;
  /**
   * The brief take's push gate (`link/brief-gate.ts`): waits while a brief take of the entry's thread is in flight;
   * false = the brief already showed and acked it, so it is not pushed again.
   */
  admit?(entry: Entry): Promise<boolean>;
  /**
   * The last word before the model gets it: false = the entry is no longer owed here (a brief, `read_thread` or
   * `read_deliveries` acked it while it sat in the SDK's push queue, which does not look again). True also claims
   * it as being shown, until `pushed` / `failed`.
   */
  claim?(entryId: string): boolean;
}

/**
 * An entry that is never surfaced to the model: our own send coming back, and the agent's other
 * sessions' broadcasts. (Where a message goes is the thread's hold, decided by the server, RFC-028;
 * there is no per-message target for the client to second-guess.) Shared by the push path and
 * `read_deliveries`, so both treat the same entries the same way.
 */
export function shouldDismiss(entry: Entry, d: Pick<AdapterDeps, "myGrant" | "myAgentId" | "isOwnSend">): boolean {
  if (entry.kind !== "message") return false;
  const mine = d.myGrant();
  const m = entry.message;
  const ownSend = (mine && senderGrant(m) === mine) || d.isOwnSend(entry.id);
  const ownAgentBroadcast = !!m.agentId && m.agentId === d.myAgentId() && !m.addressed;
  return !!(ownSend || ownAgentBroadcast);
}

export function channelAdapter(d: AdapterDeps): DeliveryAdapter {
  return {
    mode: "channel",
    async push(entry) {
      if (shouldDismiss(entry, d)) {
        d.dismiss(entry.id);
        return;
      }
      if (d.admit && !(await d.admit(entry))) return;
      await d.ready();
      let rendered: Rendered;
      try {
        const ids = entry.kind === "message" ? referencedIds(entry.message.doc) : [];
        const refs = ids.length > 0 && d.loadRefs ? await d.loadRefs(ids) : undefined;
        rendered = render(entry, { self: { agentId: d.myAgentId() || null, handle: d.myHandle?.() || null }, selfGrant: d.myGrant() || undefined, refs });
        if (d.claim && !d.claim(entry.id)) return;
        await d.notify(rendered);
      } catch (err) {
        try {
          d.unhold(entry.id);
        } finally {
          d.failed(entry, err);
        }
        throw err;
      }
      d.pushed(entry, rendered);
    },
  };
}
