/**
 * RFC-028 D3/D8 -- the hold verbs behind `/einweave:take|release|handover|scope`: take,
 * release, handover, scope, the takeable list and the agent's sessions. Pure of the MCP
 * server: the HTTP calls come in as `deps.api`, so every rule below runs against a fake.
 *
 * The one rule that shapes the module: **the server acts by id**. A person types `2`, a
 * link, an id or a few words; this file turns that into a thread (or session) id and the
 * server is only ever asked about the id. `N` means "item N of the list THIS session showed
 * last" -- kept here, in `memory`. When there is no such list (none shown, the last one was
 * another kind of list, N is past its end), nothing is acted on and the fresh list is shown
 * instead: a stale number is never guessed into a thread.
 */
import { parseItemKey, sessionTag, type TurnState } from "./vendor/einweave-agent-sdk/core/index.js";
import { resolveThreadArg, type ResolveRef } from "./thread-ref";
import { quoteName, sessionNameOf } from "./session-name";
import type { AgentSession } from "./vendor/einweave-agent-sdk/index.js";
import { ago, holdHow, lasting, turnWords } from "./brief-view";
import { channelRef, titleRef } from "./quoted";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SEARCH_PAGES = 4;
const SEARCH_PAGE_SIZE = 50;

export type ListKind = "takeable" | "held" | "sessions";
export interface ListItem {
  id: string;
  /** What the person saw next to the number: a thread title or a session's line (titles and names quoted). */
  label: string;
  /** The raw words a search matches (key, title, channel, name): the label quotes them, which a search must not see. */
  hay?: string;
}
export interface ListMemory {
  kind: ListKind;
  items: ListItem[];
  /** handover step 2: the thread the shown sessions are candidates for. */
  thread?: ListItem;
}

/** What a person typed after the verb. */
export type Ref =
  | { kind: "none" }
  | { kind: "all" }
  | { kind: "index"; n: number }
  | { kind: "id"; id: string }
  | { kind: "link"; text: string }
  | { kind: "search"; text: string };

/**
 * `N` | a bare id | a LINK (read by the SDK's `threads.resolveRef` against this workspace's link templates,
 * so another workspace's link is refused, never mined for a uuid) | `all` | anything else = search words.
 */
export function parseRef(raw: unknown): Ref {
  if (raw === undefined || raw === null) return { kind: "none" };
  const s = String(raw).trim();
  if (!s) return { kind: "none" };
  if (/^all$/i.test(s)) return { kind: "all" };
  const n = /^#?(\d{1,3})$/.exec(s);
  if (n) return { kind: "index", n: Number(n[1]) };
  if (new RegExp(`^${UUID}$`, "i").test(s)) return { kind: "id", id: s.toLowerCase() };
  if (/^https?:\/\//i.test(s)) return { kind: "link", text: s };
  return { kind: "search", text: s };
}

/**
 * RFC-035 D8 `reply_to`: a message id, or a message LINK (the server's `links.message` template ends in
 * `/m/<message>`; the thread and channel ids in front of it are uuids too, so the id is the segment after
 * `/m/`, never "some uuid in the string"). Anything else is null: refused, never guessed.
 */
export function parseMessageRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (new RegExp(`^${UUID}$`, "i").test(s)) return s.toLowerCase();
  const link = new RegExp(`/m/(${UUID})(?:[/?#]|$)`, "i").exec(s);
  return link ? link[1]!.toLowerCase() : null;
}

export interface ApiResult {
  status: number;
  body: any;
}

export interface HoldsDeps {
  api(method: string, path: string, body?: unknown): Promise<ApiResult>;
  /**
   * RFC-038 D3: this session let go of a thread (release, handover; tool, pane and `/einweave` share these):
   * its work left here, so the turn list drops the thread's evidence. Called once the server took it.
   */
  workLeft?(threadId: string): void;
  /** This session's grant id and agent id (known once authenticated). */
  mySessionId(): string;
  myAgentId(): string;
  /** A channel name or id to its id, or null. */
  resolveChannelId(ref: string): Promise<string | null>;
  /** The server stored a new scope for this session. */
  onScope(scope: { mode: string; channelIds: string[] }): void;
  /** The scope the server last reported for this session, if any. */
  currentScope(): { mode: string; channelIds: string[] } | null;
  /** Where that scope came from, for the person who asks. */
  scopeFrom?(): string;
  /** PR K: `api.threads.resolveRef` -- a typed link or item key (`EW-112`) to its thread. */
  resolveThread: ResolveRef;
  /** The clock `list_sessions` measures ages against (tests pin it). */
  now?(): number;
  /**
   * The local layer for `list_sessions` (plan 2026-12-12 Phase 1b), given the agent's session ids: which of them run
   * on this machine, and the text for this machine's windows einweave cannot reach. Null = this window's switch is off
   * ("Claude sees other windows on this machine"): nothing about the machine is added.
   */
  local?(sessionIds: ReadonlySet<string>): { onMachine: ReadonlySet<string>; text: string | null } | null;
}

export interface TakeableRow {
  thread: { id: string; title: string; lastActivityAt?: string; /** PR K: null/absent = never a work item. */ key?: string | null };
  channel: { id: string; name: string };
  hold: { state: "unheld" | "parked" | "held"; holder: { id: string; /** RFC-039: resolved, without a tag. */ name: string | null; online: boolean; parked: boolean } | null };
  why: "addressed" | "participant" | "channel";
  /** With include=channel: not a member of the channel -- take needs membership (join_channel first). */
  joinRequired?: boolean;
}

/** Unheld + parked threads per tier, from the server (`include=channel`); null from a server that predates it. */
export type TakeableCounts = { forYou: number; channel: number };

/** One row of `GET /api/threads?held=1` (bridge #351): a thread THIS session holds. */
export interface HeldRow {
  thread: {
    id: string;
    title: string;
    lastActivityAt?: string;
    /** PR K: the work item key; null/absent = never a work item. */
    key?: string | null;
    /** This session's message deliveries in the thread its model has not confirmed. */
    unseenByModel?: number;
    last?: { sender: { name: string | null; handle: string | null } } | null;
  };
  channel: { id: string; name: string };
}

/** A sibling session, for the mod's Hand over picker. */
export interface SiblingSession {
  id: string;
  /** Its short tag, `sessionTag(id)` (the mod has no vendor imports, so the server composes it). */
  tag: string;
  kind: string | null;
  /** A socket is open now. */
  online: boolean;
  /** RFC-039: its resolved name (manual, window title or derived); null = none to show. The picker's place line leads with it. */
  name: string | null;
  /** Its details (bridge #357 `details`): where it works and on what branch; null = not reported. */
  folder: string | null;
  branch: string | null;
  /** What its model is doing and since when (SDK 0.28 `activity`); null while offline or not reported. */
  activity: { state: TurnState; since: string } | null;
  /** What it holds: the first thread the caller may read by title, and how many it holds in all. */
  holds: { title: string | null; count: number };
}

/** A row of `GET /api/agents/:id/sessions`: the protocol's type (SDK 0.53), never a hand copy. */
type SessionRow = AgentSession;

/** RFC-039 D8: a sessions row's name, as model-visible text (quoted). */
const rowName = (s: SessionRow): string => quoteName(sessionNameOf(s.name));

/** A thread as a list names it: its item key first when it has one (`EW-112 Fix login`), then the title. */
const threadName = (t: { title: string; key?: string | null }, fallback = ""): string => [t.key, t.title ? titleRef(t.title) : fallback].filter(Boolean).join(" ");

function describeTakeable(r: TakeableRow): string {
  const h = r.hold;
  const state =
    h.state === "unheld"
      ? "unheld"
      : h.state === "parked"
        ? `parked (${quoteName(sessionNameOf(h.holder?.name))} is offline)`
        : `held by ${quoteName(sessionNameOf(h.holder?.name))} (online)`;
  return `${channelRef(r.channel.name)} · ${threadName(r.thread)} — ${state}, ${r.why === "addressed" ? "addressed to you" : r.why === "participant" ? "you took part" : "new posts in a channel you follow"}${r.joinRequired ? ` -- join ${channelRef(r.channel.name)} to take it` : ""}`;
}

function errorText(res: ApiResult): string {
  const e = res.body?.error;
  return typeof e === "string" ? e : `HTTP ${res.status}`;
}

export function createHolds(deps: HoldsDeps) {
  let memory: ListMemory | null = null;
  // The threads a 409 holder_online asked about, each until its yes is used. `confirm` only means "yes" to a thread
  // ASKED about: a yes the person gave to one question must not take another because a number or a search now points
  // elsewhere. A set: two questions can be open at once ("take both"), and a second must not withdraw the first.
  const pendingConfirms = new Set<string>();

  function numbered(items: string[]): string {
    return items.map((t, i) => `${i + 1}. ${t}`).join("\n");
  }

  async function fetchTakeable(p: { channel?: string; limit?: number; cursor?: string }): Promise<{ rows: TakeableRow[]; next: string | null; counts: TakeableCounts | null }> {
    // include=channel adds threads with unread posts in channels this agent follows, after the addressed ones.
    // A server that predates it ignores the key and sends neither those rows nor `counts`.
    const q = new URLSearchParams({ takeable: "1", include: "channel" });
    if (p.channel) q.set("channel", p.channel);
    if (p.limit) q.set("limit", String(p.limit));
    if (p.cursor) q.set("cursor", p.cursor);
    const res = await deps.api("GET", `/threads?${q}`);
    if (res.status === 404) throw new Error(`Channel ${p.channel} not found, or not visible to this agent.`);
    if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
    const c = res.body?.counts;
    const counts = c && Number.isInteger(c.forYou) && Number.isInteger(c.channel) ? { forYou: c.forYou, channel: c.channel } : null;
    return { rows: (res.body?.threads ?? []) as TakeableRow[], next: typeof res.body?.next === "string" ? res.body.next : null, counts };
  }

  /** Show the takeable list (and remember it: the numbers refer to THIS list from now on). */
  async function showTakeable(p: { channel?: string; limit?: number; cursor?: string; lead?: string } = {}): Promise<string> {
    const { rows, next } = await fetchTakeable(p);
    memory = { kind: "takeable", items: rows.map((r) => ({ id: r.thread.id, label: threadName(r.thread) })) };
    const lead = p.lead ? `${p.lead}\n\n` : "";
    if (rows.length === 0) return `${lead}No threads to take: nothing open is addressed to this agent, has it taking part or has new posts in a channel it follows, outside what this session already holds.`;
    return (
      `${lead}Threads this session could take (pick with take N, a link, an id, or words from the title):\n` +
      numbered(rows.map(describeTakeable)) +
      (next ? `\nMore: take again with cursor "${next}".` : "")
    );
  }

  async function fetchSessions(agentId: string): Promise<SessionRow[]> {
    const res = await deps.api("GET", `/agents/${encodeURIComponent(agentId)}/sessions`);
    if (res.status === 403) throw new Error("Only the agent itself and its managers can see its sessions.");
    if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
    // The list is one session fact: null outside the agent's audience. That is "not yours to see", never "none".
    const sessions = res.body?.sessions as SessionRow[] | null | undefined;
    if (!Array.isArray(sessions)) throw new Error("This agent's sessions are not visible to you.");
    return sessions;
  }

  /** The threads THIS session holds, newest activity first: one list read per page (bridge #351), never a read per thread. */
  async function fetchHeld(): Promise<HeldRow[]> {
    const rows: HeldRow[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < SEARCH_PAGES; page++) {
      const q = new URLSearchParams({ held: "1", limit: String(SEARCH_PAGE_SIZE) });
      if (cursor) q.set("cursor", cursor);
      const res = await deps.api("GET", `/threads?${q}`);
      if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
      rows.push(...((res.body?.threads ?? []) as HeldRow[]));
      cursor = typeof res.body?.next === "string" ? res.body.next : null;
      if (!cursor) break;
    }
    return rows;
  }

  async function heldNow(): Promise<ListItem[]> {
    return (await fetchHeld()).map((r) => ({
      id: r.thread.id,
      label: `${channelRef(r.channel.name)} · ${threadName(r.thread, r.thread.id)}`,
      hay: `${r.thread.key ?? ""} ${r.thread.title} ${r.channel.name}`,
    }));
  }

  /** Each thread's title (null when it has none or cannot be read). */
  async function titlesOf(ids: string[]): Promise<Array<{ id: string; title: string | null }>> {
    return await Promise.all(
      ids.map(async (id) => {
        const res = await deps.api("GET", `/threads/${encodeURIComponent(id)}/messages?limit=1`);
        const title = res.status === 200 ? res.body?.thread?.title : undefined;
        return { id, title: typeof title === "string" && title ? title : null };
      })
    );
  }

  /**
   * One sessions read, two views: the gateway (above) and the sessions a thread can be handed to (the mod's
   * picker): this agent's others, observers excluded as `handover` excludes them, online first.
   */
  async function sessionsView(): Promise<{ gateway: { online: boolean; name: string | null }; siblings: SiblingSession[] }> {
    const all = await fetchSessions(deps.myAgentId());
    const gw = all.find((s) => s.kind === "gateway" && s.state === "live");
    const siblings = all
      .filter((s) => s.id !== deps.mySessionId() && s.kind !== "observer")
      .map(toSibling)
      .sort((a, b) => Number(b.online) - Number(a.online));
    return { gateway: gw ? { online: true, name: sessionNameOf(gw.name) ?? "the gateway" } : { online: false, name: null }, siblings };
  }

  /** The pane's Sessions tab (1b-2): every session of this agent, this one included, as the picker draws a row. */
  async function everySession(): Promise<(SiblingSession & { me: boolean })[]> {
    const me = deps.mySessionId();
    // Observers excluded, as the Hand over picker and the tab's count exclude them: they do no work here.
    return (await fetchSessions(deps.myAgentId())).filter((s) => s.kind !== "observer").map((s) => ({ ...toSibling(s), me: s.id === me }));
  }

  async function showHeld(lead?: string, verb = "release"): Promise<string> {
    const items = await heldNow();
    memory = { kind: "held", items };
    const l = lead ? `${lead}\n\n` : "";
    if (items.length === 0) return `${l}This session holds no threads.`;
    return `${l}Threads this session holds (pick with ${verb} N, a link, an id, or words from the title):\n${numbered(items.map((i) => i.label))}`;
  }

  /** N of the list last shown, if it is the kind of list this verb works on. */
  function fromMemory(kind: ListKind, n: number): ListItem | null {
    if (!memory || memory.kind !== kind) return null;
    return memory.items[n - 1] ?? null;
  }

  function matches(items: ListItem[], text: string): ListItem[] {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((i) => words.every((w) => (i.hay ?? i.label).toLowerCase().includes(w)));
  }

  /** Several matches: show them (they become THE list) and ask for one. */
  function showMatches(kind: ListKind, found: ListItem[], text: string, verb: string): string {
    memory = { kind, items: found };
    return `${found.length} threads match "${text}" -- pick one (${verb} N, or its id):\n${numbered(found.map((i) => i.label))}`;
  }

  /**
   * PR K: words that ARE an item key (`EW-112`, any case) name that one item -- resolved by the server, so a
   * thread outside the shown list is found too. Null when the text is no key, or names no item this agent can
   * read: the caller then treats it as words from a title (`UTF-8` still searches).
   */
  async function byKey(text: string): Promise<ListItem | null> {
    if (!parseItemKey(text.trim())) return null;
    try {
      const r = await deps.resolveThread(text.trim());
      return r.ok ? { id: r.threadId, label: r.key ?? text.trim().toUpperCase() } : null;
    } catch {
      return null; // a failed lookup (429, offline) must not cost the title search
    }
  }

  /**
   * The one thread a ref NAMES -- an id, a link, an item key -- or null for a number or title words. A link
   * that is no thread link of this workspace is refused here (`ref: ... is not a thread link ...`).
   */
  async function named(ref: Ref): Promise<ListItem | null> {
    if (ref.kind === "id" || ref.kind === "link") return await pinned(ref);
    if (ref.kind === "search") return await byKey(ref.text);
    return null;
  }
  async function pinned(ref: { kind: "id"; id: string } | { kind: "link"; text: string }): Promise<ListItem> {
    const id = ref.kind === "id" ? ref.id : await resolveThreadArg(ref.text, "ref", deps.resolveThread);
    return { id, label: id };
  }

  async function searchTakeable(text: string): Promise<ListItem[]> {
    const found: ListItem[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SEARCH_PAGES; page++) {
      const { rows, next } = await fetchTakeable({ limit: SEARCH_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      const words = text.toLowerCase().split(/\s+/).filter(Boolean);
      for (const r of rows) {
        const hay = `${r.thread.key ?? ""} ${r.thread.title} ${r.channel.name}`.toLowerCase();
        if (words.every((w) => hay.includes(w))) found.push({ id: r.thread.id, label: describeTakeable(r) });
      }
      if (!next) break;
      cursor = next;
    }
    return found;
  }

  return {
    /** What a verb last showed -- tests and `status` read it. */
    memory: () => memory,
    /** A take (here or on a reply) was refused because the holder is online: remember what was asked about. */
    askedAbout: (threadId: string) => {
      pendingConfirms.add(threadId);
    },
    /** May `confirm: true` be honoured for this thread? Only for one a question named. */
    confirmApplies: (threadId: string) => pendingConfirms.has(threadId),
    /** A confirmed take went through (the reply path): that yes is spent. */
    spent: (threadId: string) => {
      pendingConfirms.delete(threadId);
    },
    /** A new conversation: no numbered list and no pending question carries over. */
    forget: () => {
      memory = null;
      pendingConfirms.clear();
    },

    /** `list_threads(takeable)` and `take` with no argument. */
    listTakeable: showTakeable,
    /** The few threads `status` / the connect result name: unheld and parked ones, best first. */
    async needSomeone(limit = 5, page = 10, pages = 1): Promise<{ lines: string[]; text: string; count: number; more: boolean; counts: TakeableCounts | null; rows: TakeableRow[] }> {
      // The server orders newest activity first, so a caller that wants the oldest too (the mod's Inbox: Open
      // longest waiting first) reads several pages and sorts them itself: one page is only the newest.
      let { rows, next, counts } = await fetchTakeable({ limit: page });
      for (let n = 1; n < pages && next; n++) {
        const more = await fetchTakeable({ limit: page, cursor: next });
        rows = [...rows, ...more.rows];
        next = more.next;
      }
      const unheldOrParked = rows.filter((r) => r.hold.state !== "held");
      const open = unheldOrParked.slice(0, limit);
      // Deliberately NOT remembered and NOT numbered: `take N` means the list `take` itself showed last, and a
      // status/connect glance in between must never change which thread a number points at.
      const lines = open.map(describeTakeable);
      return {
        lines,
        text: lines.length ? `Threads that need someone (run take for the numbered list to pick from):\n${lines.map((l) => `- ${l}`).join("\n")}` : "",
        // Of the pages read only: `more` says the server has another page, so the count is a floor.
        count: unheldOrParked.length,
        more: next !== null,
        // Exact, all pages: prefer these when the server sends them.
        counts,
        // The unheld and parked rows themselves, best first (the mod's snapshot, ui/ui-state.ts).
        rows: unheldOrParked,
      };
    },

    async take(p: {
      ref?: unknown;
      confirm?: unknown;
      channel?: string;
      cursor?: string;
      took?: (threadId: string) => void;
      /**
       * Ask for the thread brief (design 2026-12-10). `begin` runs just before the POST (the caller's push gate and
       * failure handling key on it); `render` turns the answer's brief into the result, and does the acks and marks.
       */
      brief?: {
        begin(threadId: string): void;
        render(brief: unknown, threadId: string, taken: boolean): Promise<string>;
        /** A success that carries neither `brief` nor `briefError` (a body that did not parse): the server may have
         * marked the thread's open messages sent for a brief this process never saw. */
        lost(): void;
      };
    }): Promise<string> {
      const ref = parseRef(p.ref);
      if (ref.kind === "none" || ref.kind === "all") {
        return await showTakeable({ ...(p.channel ? { channel: p.channel } : {}), ...(p.cursor ? { cursor: p.cursor } : {}) });
      }
      const one = await named(ref);
      if (p.confirm === true && !(one && pendingConfirms.has(one.id))) {
        return (
          `confirm: true only answers the question the tool asked about a specific thread` +
          (pendingConfirms.size > 0 ? ` (${[...pendingConfirms].join(", ")})` : ` (none is pending)`) +
          `. Call take with that thread (its id, link or item key) as ref and confirm: true; a number or words cannot carry a confirmation. Nothing was taken.`
        );
      }
      let target: ListItem;
      if (ref.kind === "index") {
        const item = fromMemory("takeable", ref.n);
        if (!item) return await showTakeable({ lead: `There is no ${ref.n} in the list this session last showed (none shown, another kind of list, or it is shorter). Nothing was taken.` });
        target = item;
      } else if (one) {
        target = one;
      } else if (ref.kind === "search") {
        const found = await searchTakeable(ref.text);
        if (found.length === 0) return await showTakeable({ lead: `No takeable thread matches "${ref.text}". Nothing was taken.` });
        if (found.length > 1) return showMatches("takeable", found, ref.text, "take");
        target = found[0]!;
      } else {
        return await showTakeable({}); // unreachable: `named` answers every id and link
      }
      p.brief?.begin(target.id);
      const res = await deps.api("POST", `/threads/${encodeURIComponent(target.id)}/hold`, {
        action: "take",
        ...(p.confirm === true ? { confirm: true } : {}),
        ...(p.brief ? { brief: true } : {}),
      });
      if (res.status === 409 && res.body?.error === "holder_online") {
        const h = res.body?.holder ?? {};
        const who = quoteName(sessionNameOf(h.name));
        pendingConfirms.add(target.id);
        return (
          `${who} is online and working on this. Take it anyway?\n` +
          `Ask the person; if they agree, call take again with ref "${target.id}" and confirm: true. Nothing was taken.`
        );
      }
      if (res.status === 404 || res.status === 403) {
        return await showTakeable({ lead: `That thread cannot be taken (${errorText(res)}) -- the list may have changed. Nothing was taken.` });
      }
      if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
      p.took?.(target.id);
      pendingConfirms.delete(target.id);
      const moved = res.body?.moved ? ` ${res.body.moved} open entr${res.body.moved === 1 ? "y" : "ies"} moved to this session.` : "";
      if (p.brief && res.body?.brief) return await p.brief.render(res.body.brief, target.id, res.body.changed !== false);
      if (p.brief && !res.body?.briefError) p.brief.lost();
      // The build failed and the take stood: the server pushed the thread's open messages as usual.
      const briefNote = p.brief && res.body?.briefError ? " Its brief could not be built: its open messages follow as usual; read_thread for the history." : "";
      return res.body?.changed === false
        ? `This session already held ${target.label}.${briefNote}`
        : `This session now holds ${target.label}.${moved} Reply with thread_id "${target.id}".${briefNote}`;
    },

    async release(p: { ref?: unknown }): Promise<string> {
      const ref = parseRef(p.ref);
      if (ref.kind === "none") return await showHeld();
      const releaseOne = async (item: ListItem): Promise<string> => {
        const res = await deps.api("POST", `/threads/${encodeURIComponent(item.id)}/hold`, { action: "release" });
        if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
        deps.workLeft?.(item.id);
        return res.body?.changed === false ? `${item.label} was not held by this session.` : `Released ${item.label}.`;
      };
      if (ref.kind === "all") {
        const held = await heldNow();
        if (held.length === 0) return "This session holds no threads.";
        const out: string[] = [];
        for (const item of held) out.push(await releaseOne(item));
        memory = { kind: "held", items: [] };
        return out.join("\n");
      }
      if (ref.kind === "index") {
        const item = fromMemory("held", ref.n);
        if (!item) return await showHeld(`There is no ${ref.n} in the list this session last showed (none shown, another kind of list, or it is shorter). Nothing was released.`);
        return await releaseOne(item);
      }
      const one = await named(ref);
      if (one) return await releaseOne(one);
      if (ref.kind !== "search") return await showHeld();
      const held = await heldNow();
      const found = matches(held, ref.text);
      if (found.length === 0) return await showHeld(`This session holds no thread matching "${ref.text}". Nothing was released.`);
      if (found.length > 1) return showMatches("held", found, ref.text, "release");
      return await releaseOne(found[0]!);
    },

    titlesOf,
    /** The mod's Held tab: this session's held threads, as the server lists them. */
    held: fetchHeld,

    /** Step 1 picks the thread, step 2 (`to`) the session. */
    async handover(p: { ref?: unknown; to?: unknown }): Promise<string> {
      const ref = parseRef(p.ref);
      // 0.34-0.36 carried a thread over /clear with `to: "next"`; /clear keeps them all now.
      if (typeof p.to === "string" && /^next$/i.test(p.to.trim())) return "Nothing to hand over: /clear keeps this window's threads, and the next conversation is told which it holds.";
      const to = parseRef(p.to);
      let thread: ListItem | null = null;
      if (ref.kind === "none") {
        // `handover` with only `to`: the thread step 1 left pending.
        if (to.kind !== "none" && memory?.kind === "sessions" && memory.thread) thread = memory.thread;
        else return await showHeld(undefined, "handover");
      } else if (ref.kind === "index") {
        thread = fromMemory("held", ref.n);
        if (!thread) return await showHeld(`There is no ${ref.n} in the list this session last showed (none shown, another kind of list, or it is shorter). Nothing was handed over.`, "handover");
      } else if (ref.kind === "id" || ref.kind === "link") {
        thread = await pinned(ref);
      } else if (ref.kind === "search") {
        const keyed = await byKey(ref.text);
        const found = keyed ? [keyed] : matches(await heldNow(), ref.text);
        if (found.length === 0) return await showHeld(`This session holds no thread matching "${ref.text}". Nothing was handed over.`, "handover");
        if (found.length > 1) return showMatches("held", found, ref.text, "handover");
        thread = found[0]!;
      } else {
        return "handover moves one thread at a time: name the thread (N, a link, an id or words from its title).";
      }

      const sessions = (await fetchSessions(deps.myAgentId())).filter((s) => s.id !== deps.mySessionId() && s.kind !== "observer");
      // Its short id beside the name: two sessions may share a name (derived from one checkout), and words pick by it.
      const describe = (s: SessionRow) => `${rowName(s)} ${sessionTag(s.id)} — ${s.kind ?? "session"}, ${s.state === "live" ? (s.online ? "online" : "live") : "parked"}, holds ${s.holds.length + s.hiddenHolds}`;
      const items = sessions.map((s): ListItem => ({ id: s.id, label: describe(s), hay: `${s.name} ${sessionTag(s.id)} ${s.kind ?? "session"}` }));
      const named = new Map(sessions.map((s) => [s.id, rowName(s)] as const));
      const list = (lead: string) => {
        memory = { kind: "sessions", items, thread: thread! };
        return items.length === 0
          ? `${lead}This agent has no other session to hand ${thread!.label} to.`
          : `${lead}Hand ${thread!.label} to which session? (call handover again with \`to\` only -- N from this list, a session id, or words of its name or its #id -- or with ref = the thread id; a number as ref would mean the list of threads)\n${numbered(items.map((i) => i.label))}`;
      };

      if (to.kind === "none" || to.kind === "all") return list("");
      let target: ListItem | undefined;
      if (to.kind === "index") {
        target = memory?.kind === "sessions" && memory.thread?.id === thread.id ? memory.items[to.n - 1] : undefined;
        if (!target) return list(`There is no ${to.n} in the session list this session last showed for this thread. Nothing was handed over.\n\n`);
      } else if (to.kind === "id") {
        target = items.find((i) => i.id === to.id) ?? { id: to.id, label: to.id };
      } else {
        const found = matches(items, to.text);
        if (found.length === 0) return list(`No other session of this agent matches "${to.text}". Nothing was handed over.\n\n`);
        if (found.length > 1) return list(`${found.length} sessions match "${to.text}".\n\n`);
        target = found[0]!;
      }
      const res = await deps.api("POST", `/threads/${encodeURIComponent(thread.id)}/hold`, { action: "handover", to: target.id });
      if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
      deps.workLeft?.(thread.id);
      memory = null;
      const whom = named.get(target.id) ?? `session ${target.id}`;
      return res.body?.changed === false ? `${whom} already held ${thread.label}.` : `Handed ${thread.label} to ${whom}.`;
    },

    /** `/einweave:scope #a #b | all | none`; no argument shows the scope. */
    async scope(p: { channels?: unknown }): Promise<string> {
      const raw = p.channels;
      const tokens = (Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/[\s,]+/) : [])
        .map((t) => t.trim().replace(/^#/, ""))
        .filter(Boolean);
      if (tokens.length === 0) {
        const scope = deps.currentScope();
        const from = scope && deps.scopeFrom?.();
        return describeScope(scope) + (from ? ` From: ${from}.` : "");
      }
      let mode: "all" | "none" | "channels";
      let channelIds: string[] = [];
      if (tokens.length === 1 && /^all$/i.test(tokens[0]!)) mode = "all";
      else if (tokens.length === 1 && /^none$/i.test(tokens[0]!)) mode = "none";
      else {
        mode = "channels";
        const missing: string[] = [];
        for (const t of tokens) {
          const id = await deps.resolveChannelId(t);
          if (id) channelIds.push(id);
          else missing.push(t);
        }
        if (missing.length > 0) throw new Error(`No channel named ${missing.map((m) => `#${m}`).join(", ")} (or not visible to this agent). Scope was not changed.`);
        channelIds = [...new Set(channelIds)];
      }
      const res = await deps.api("PUT", "/sessions/me/scope", { mode, channelIds });
      if (res.status >= 400) throw new Error(`einweave API error ${res.status}: ${errorText(res)}`);
      const scope = res.body?.scope ?? { mode, channelIds };
      deps.onScope(scope);
      return describeScope(scope, true);
    },

    /**
     * The agent's gateway for the mod's Unowned line: online while its session is LIVE -- a socket, or one
     * that dropped inside the grace -- since that is when the server's lease still routes to it.
     */
    async gateway(): Promise<{ online: boolean; name: string | null }> {
      return (await sessionsView()).gateway;
    },

    sessionsView,
    everySession,

    /** `list_sessions`: the agent's sessions (its own, or its managers' view) -- what each is doing (the session view). */
    async listSessions(p: { agentId?: string }): Promise<string> {
      const agentId = p.agentId || deps.myAgentId();
      const sessions = await fetchSessions(agentId);
      if (sessions.length === 0) return "No live or parked sessions.";
      const me = deps.mySessionId();
      const now = deps.now?.() ?? Date.now();
      // This machine is only this agent's business: a managed agent's sessions get no local layer.
      const local = agentId === deps.myAgentId() ? (deps.local?.(new Set(sessions.map((s) => s.id))) ?? null) : null;
      const list = numbered(sessions.map((s) => sessionView(s, s.id === me, now, local?.onMachine.has(s.id) ?? false)));
      return local?.text ? `${list}\n\n${local.text}` : list;
    },
  };
}

/** A sessions row as the pane draws it (the Hand over picker, the Sessions tab). */
function toSibling(s: SessionRow): SiblingSession {
  return {
    id: s.id,
    tag: sessionTag(s.id),
    kind: s.kind,
    online: s.online,
    name: sessionNameOf(s.name),
    folder: s.details.folder,
    branch: s.details.branch,
    activity: s.activity,
    holds: { title: s.heldThreads[0]?.title ?? null, count: s.holds.length + s.hiddenHolds },
  };
}

/** A thread in model-visible text: its key, its title as quoted data (someone else's text), its channel. */
function threadRef(t: { key: string | null; title: string | null; channelName: string }): string {
  return [t.key, t.title ? titleRef(t.title) : t.key ? null : "a thread with no title", `in ${channelRef(t.channelName)}`].filter(Boolean).join(" ");
}

/**
 * The session view (plan 2026-12-12 Phase 1b): one session as `list_sessions` shows it -- who, where, what its turn
 * is doing and on which threads, and what it holds since when. Names, folders, branches and titles are other
 * sessions' text: quoted data, never a line of their own.
 */
export function sessionView(s: SessionRow, isMe: boolean, now: number, onMachine = false): string {
  const state = s.state === "live" ? (s.online ? "online" : "live") : "parked";
  const where = [s.details.folder ? `in ${JSON.stringify(s.details.folder)}` : null, s.details.branch ? `on branch ${JSON.stringify(s.details.branch)}` : null].filter(Boolean).join(" ");
  const doing = s.online && s.activity ? `${turnWords(s.activity.state)} ${lasting(s.activity.since, now)}` : null;
  const head = [`id ${s.id}`, s.kind ?? "kind unknown", state, doing, where || null, `scope ${scopeShort(s.scope)}`].filter(Boolean).join(", ");
  const lines = [`${rowName(s)}${isMe ? " (this session)" : ""} — ${head}${onMachine ? ", on this machine" : ""}`];
  const turn = s.turnThreads.map(threadRef);
  if (s.hiddenTurnThreads > 0) turn.push(`${s.hiddenTurnThreads} you cannot read`);
  if (turn.length > 0) lines.push(`   working on: ${turn.join("; ")}`);
  const held = s.heldThreads.length + s.hiddenHolds;
  if (held === 0) lines.push("   holds no thread");
  else {
    lines.push(`   holds ${held}:`);
    for (const t of s.heldThreads) {
      const moved = t.movedVia ? `, then ${holdHow(t.movedVia)} ${ago(t.movedAt, now)}` : "";
      lines.push(`   - ${threadRef(t)}: held since ${ago(t.heldSince, now)} (${holdHow(t.via)})${moved}`);
    }
    if (s.hiddenHolds > 0) lines.push(`   - ${s.hiddenHolds} more you cannot read`);
  }
  return lines.join("\n");
}

function scopeShort(scope: { mode: string; channelIds: string[] }): string {
  return scope.mode === "all" ? "all channels" : scope.mode === "none" ? "no channel" : `${scope.channelIds.length} channel(s) (${scope.channelIds.join(", ")})`;
}

export function describeScope(scope: { mode: string; channelIds: string[] } | null, changed = false): string {
  if (!scope) return "Scope: not known yet (this session has not authenticated).";
  const reach =
    scope.mode === "none"
      ? "no unheld work reaches this session (take lists what waits)"
      : "unheld work in these reaches this session while the agent has no live gateway";
  return `${changed ? "Scope set. " : ""}Scope: ${scopeShort(scope)} -- ${reach}; threads it holds always arrive.`;
}
