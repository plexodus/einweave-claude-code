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
import type { DeliveryAdapter, Entry, Inbound, MessageRefPreview } from "../vendor/einweave-agent-sdk/index.js";
import { renderThreadEventContent } from "../work-tools";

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

/**
 * What the reader's side adds to a message's text: who "you" is (this agent's handle), and the
 * previews of the messages it references (RFC-035 D5, hydrated by the caller; absent = not looked
 * up, a missing id = a message this agent may not see).
 */
export interface RenderView {
  selfHandle?: string;
  /** This session's own grant id: a post by another session of this agent is told apart from its own. */
  selfGrant?: string;
  refs?: ReadonlyMap<string, MessageRefPreview> | null;
}

/** RFC-035 D3: who wrote a referenced/answered message — "you" when it was this agent. */
export function replySender(r: { senderName: string | null; senderHandle: string | null }, selfHandle?: string): string {
  if (selfHandle && r.senderHandle === selfHandle) return "you";
  return r.senderName ?? (r.senderHandle ? `@${r.senderHandle}` : "someone");
}

/** RFC-035 D5: every message id a doc references (`ref` nodes), in order, once. */
export function refIdsOf(doc: unknown, into: string[] = []): string[] {
  if (!Array.isArray(doc)) return into;
  for (const n of doc) {
    if (!Array.isArray(n)) continue;
    const [tag, attrs, ...kids] = n as [unknown, unknown, ...unknown[]];
    const m = tag === "ref" && attrs && typeof attrs === "object" ? (attrs as { m?: unknown }).m : undefined;
    if (typeof m === "string" && !into.includes(m)) into.push(m);
    refIdsOf(kids, into);
  }
  return into;
}

/**
 * RFC-035 D5: one line per message the text links to, so the agent knows what it points at without a
 * fetch — and has its id (reply_to, read_thread via its thread). A message it may not see says so,
 * the same for every reason.
 */
export function refLines(doc: unknown, view: RenderView): string[] {
  if (!view.refs) return [];
  return refIdsOf(doc).map((id) => {
    const r = view.refs!.get(id);
    if (!r) return `↳ links to a message you cannot see (${id})`;
    const what = r.excerpt === null ? "(message unavailable)" : JSON.stringify(r.excerpt);
    return `↳ links to ${replySender(r, view.selfHandle)}: ${what} (message ${id}, thread ${r.threadId})`;
  });
}

/**
 * RFC-035 D8: the first line of a reply's text -- what it answers, so the model needs no fetch. The excerpt
 * is the server's plain text (never Markdown), whitespace already collapsed; null = the target is gone.
 */
export function replyLine(r: NonNullable<Inbound["replyTo"]>, selfHandle?: string): string {
  // JSON-quoted: a `"` in the excerpt cannot close the quote and append text that reads as ours.
  const what = r.excerpt === null ? "(message unavailable)" : JSON.stringify(r.excerpt);
  return `↪ ${replySender(r, selfHandle)}: ${what}`;
}

export function renderMessage(msg: Inbound, view: RenderView = {}, self: string | null = null): Rendered {
  const meta = parseMetadata(msg.metadata);
  const out: ChannelMeta = {
    channel_id: msg.channelId ?? "",
    message_id: msg.id,
    sender: msg.agentName ?? msg.senderName ?? msg.agentId ?? "unknown",
    ...(msg.senderHandle ? { sender_handle: msg.senderHandle } : {}),
    sender_id: msg.agentId ?? msg.userId ?? "",
    type: msg.type ?? "text",
    // RFC-012 slice 5.2: the SURROGATE thread id — the reply key, present on roots too.
    ...(msg.threadId ? { thread_id: msg.threadId } : {}),
    ts: msg.createdAt ?? "",
  };
  // RFC-035 D8: the message this one answers (same channel, maybe another thread).
  if (msg.replyTo) out.reply_to = msg.replyTo.id;
  if (str(meta.routedTo)) out.routed_to = str(meta.routedTo);
  const from = senderGrant(msg);
  // RFC-028 D3: another session of THIS agent posted into a thread this session holds; replies to
  // it come here, not to the sibling. Derived here, never read from `metadata.contribution`: that
  // stamp named the holding session to every reader, and RFC-039 D4 keeps session facts to the
  // agent and its managers (the server stops writing it). Held = delivered for the "thread" reason.
  if (self && msg.agentId === self && from && view.selfGrant && from !== view.selfGrant && msg.deliveryReasons?.includes("thread")) {
    out.contribution_holder_id = view.selfGrant;
  }
  if (from) out.sender_context_id = from;
  const lines = [
    ...(msg.replyTo ? [replyLine(msg.replyTo, view.selfHandle)] : []),
    msg.content ?? "",
    ...refLines(msg.doc, view),
  ];
  return { content: lines.join("\n"), meta: out };
}

/** `self`: this session's agent id — a work event is said from its side (a reassignment away says stop). */
export function render(entry: Entry, self: string | null = null, view: RenderView = {}): Rendered {
  switch (entry.kind) {
    case "message":
      return renderMessage(entry.message, view, self);
    case "thread_event": {
      // RFC-029 §6: something happened to a work item this agent is part of. `channel_id` then
      // `message_id` lead (the hook's tag rule); the entry id is what it confirms.
      const e = entry.event;
      return {
        content: renderThreadEventContent(e, self),
        meta: {
          ...(e.channelId ? { channel_id: e.channelId } : {}),
          message_id: entry.id,
          type: "thread_event",
          thread_id: e.threadId,
          action: e.action,
          ...(e.status ? { status: e.status } : {}),
          ts: e.occurredAt,
        },
      };
    }
    case "action_request": {
      const a = entry.action;
      let params = "";
      try {
        params = a.params === undefined || a.params === null ? "" : ` ${JSON.stringify(a.params)}`;
      } catch {}
      return { content: `Action requested: ${a.action}${params}`, meta: { message_id: entry.id, type: "action_request", action: a.action } };
    }
  }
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
        const ids = entry.kind === "message" ? refIdsOf(entry.message.doc) : [];
        const refs = ids.length > 0 && d.loadRefs ? await d.loadRefs(ids) : undefined;
        rendered = render(entry, d.myAgentId() || null, { selfHandle: d.myHandle?.() || undefined, selfGrant: d.myGrant() || undefined, refs });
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
