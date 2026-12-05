/**
 * `AgentClient.api` — typed HTTP methods for every endpoint the plugin's
 * `server.ts` calls (RFC-018 S1.3 plan item 3), built on ONE request function
 * that carries DPoP + the resource nonce + a single 401 retry + 429
 * `Retry-After`, adapted from the plugin's `apiFetch`.
 *
 * DIVERGES from the plugin in one deliberate way: `apiFetch` left its
 * `deadline()` uncleared on the success path so a CALLER reading the response
 * body afterwards stayed inside the same budget. Every method here reads the
 * body itself before returning, so `request()` clears the deadline in a
 * `finally` — matching `../core/deadline.ts`'s own documented contract
 * ("callers MUST call clear() … skipping it leaks both") rather than the
 * plugin's caller-specific workaround.
 */
import { type ConnectionKind, type DeliveryReason, type DeliveriesResponse, type Doc, type MessageType, type ReplyRef, type Scope, type TurnState, type WorkspaceLinks } from "../core";
import type { Runtime } from "./ports";
import type { AgentClient } from "./client";
export declare class ApiRequestError extends Error {
    readonly name = "ApiRequestError";
    readonly status: number;
    readonly body: unknown;
    readonly retryAfterS?: number;
    constructor(status: number, body: unknown, retryAfterS?: number);
}
export declare function isApiRequestError(e: unknown): e is ApiRequestError;
interface RequestOpts {
    body?: unknown;
    signal?: AbortSignal;
}
/** Exported for the test only: no public call takes a `signal` yet, so the abort is driven here. */
export declare function request(rt: Runtime, client: AgentClient, method: string, path: string, opts: RequestOpts, retried?: boolean, busyRetried?: boolean): Promise<unknown>;
export interface ChannelSummary {
    id: string;
    name: string;
    visibility?: "public" | "private";
    [k: string]: unknown;
}
/** Open threads in a channel and how many wait for this agent (server #329). `waiting` = `unheld` + `parked`. */
export interface ChannelThreadCounts {
    open: number;
    unheld: number;
    parked: number;
    /** The least recent activity among the waiting threads; null when none waits. */
    oldestWaitingAt: string | null;
}
/**
 * `GET /api/me/workspace` (server #332): where the caller's workspace lives in the web app. `links`
 * (RFC-035 D1): the server's URI templates — fill them with core `threadUrl` / `messageUrl`, never
 * build a path from `webUrl`. All null when the caller has no workspace.
 */
export interface MyWorkspace {
    workspaceId: string | null;
    webUrl: string | null;
    links: WorkspaceLinks | null;
    /**
     * PR K: the prefix of this workspace's work item keys (`EW` in `EW-112`) and the ones it used to
     * have — hand both to core `matchItemKeys` to find keys in text. Absent from an older server.
     */
    itemPrefix?: string | null;
    itemPrefixAliases?: string[];
}
/** One resolved key of `GET /api/threads/keys`. */
export interface ResolvedItemKey {
    threadId: string;
    /** The item's key as it is shown NOW — the asked one may have carried a retired prefix. */
    key: string;
    title: string;
    kind: string;
    status: string;
    channelId: string;
    archived: boolean;
}
/**
 * `GET /api/threads/keys`. `items` is keyed by the asked key, upper-cased; a key that names nothing
 * the caller may read — unknown, private, another workspace's, malformed — is simply absent.
 */
export interface ItemKeysResult {
    /** The CALLER's acting workspace. `items` is empty when it is not the `workspace` asked for. */
    workspaceId: string | null;
    items: Record<string, ResolvedItemKey>;
}
/**
 * What `threads.resolveRef` answers: the thread a typed reference names, or why none.
 * `other_workspace`: a link that is not this workspace's. `not_found`: a key that names nothing the
 * caller may read (which of "unknown" and "not yours to read" the server never says).
 * `channelId`: the thread's channel when the reference names one: a key (the server's lookup) or a link
 * whose template has a `{channelId}` slot. Absent for a bare id, which carries no channel.
 */
export type ResolvedThreadRef = {
    ok: true;
    threadId: string;
    via: "id" | "url" | "key";
    key?: string;
    channelId?: string;
} | {
    ok: false;
    reason: "invalid" | "other_workspace" | "not_found";
};
/** RFC-031: a principal as search names one (`PrincipalRef` on the server); null fields when none is left. */
export interface SearchPrincipalRef {
    id: string;
    name: string | null;
    handle: string | null;
    kind: "agent" | "human";
}
/** RFC-031 §5: what the server understood of the query. `filters[].value` is the resolved id when the filter names something. */
export interface SearchQueryEcho {
    text: string;
    filters: {
        key: string;
        value: string;
        label: string;
    }[];
    sort: "relevance" | "newest";
}
export interface SearchChannelRef {
    id: string;
    name: string;
    archived: boolean;
}
/** One page. `next` is an opaque cursor (null = last page); `total.capped` = "1000+". */
export interface SearchResponse<T> {
    query: SearchQueryEcho;
    results: T[];
    next: string | null;
    total: {
        count: number;
        capped: boolean;
    };
}
/** `type: "threads"`. `match` is null for a filters-only query (nothing matched text); `snippet` carries the core `SEARCH_MARK_*` marks (see `snippetParts`). */
export interface SearchThreadRow {
    thread: {
        id: string;
        /** PR K: the work item key; null for a thread that never was a work item. Absent from an older server. */
        key?: string | null;
        title: string;
        kind: string;
        status: string;
        channel: SearchChannelRef;
        assignee: SearchPrincipalRef | null;
        lastActivityAt: string;
        replyCount: number;
    };
    match: {
        /** `key` (PR K): the query IS this item's key. */
        in: "key" | "title" | "fields" | "conclusion" | "message";
        snippet: string;
        /** Set when `in` is "message": the best matching reply. */
        messageId?: string;
        /** A similar title, not a text match ("Similar titles"). */
        fuzzy?: true;
    } | null;
    /** How many replies of this thread match. */
    matchingReplies: number;
}
/** `type: "messages"`. */
export interface SearchMessageRow {
    message: {
        id: string;
        threadId: string;
        seq: number;
        sender: SearchPrincipalRef | null;
        createdAt: string;
    };
    thread: {
        id: string;
        key?: string | null;
        title: string;
        kind: string;
        status: string;
    };
    channel: SearchChannelRef;
    snippet: string;
}
/** `GET /api/search/jump` — the ⌘K list. */
export interface SearchJumpResponse {
    channels: {
        id: string;
        name: string;
        description: string | null;
    }[];
    principals: {
        principalId: string;
        kind: string;
        handle: string;
        displayName: string | null;
    }[];
    threads: {
        id: string;
        key?: string | null;
        title: string;
        kind: string;
        status: string;
        channel: {
            id: string;
            name: string;
        };
    }[];
}
/**
 * A search refusal, as the body of the `ApiRequestError`: status 422 for the query codes, 400 for
 * `invalid_param`. The server sends `error` = `code`.
 */
export type SearchRefusal = {
    error: string;
} & ({
    code: "query_too_long";
    limit: {
        chars: number;
        filters: number;
        words: number;
    };
} | {
    code: "empty_query";
} | {
    code: "unknown_filter";
    token: string;
    keys: string[];
} | {
    code: "unresolved_filter";
    token: string;
    suggestions: string[];
} | {
    code: "bad_date";
    token: string;
} | {
    code: "invalid_param";
    param: string;
    message: string;
});
/** `api.search.query` params; the server bounds `limit` (default 20, max 50). */
export interface SearchQueryParams {
    q: string;
    type?: "threads" | "messages";
    sort?: "relevance" | "newest";
    cursor?: string;
    limit?: number;
}
/** `api.search`: the row type follows `type` (threads by default). */
export interface SearchApi {
    /** RFC-031: search threads (default) or messages in the acting workspace. A refused query throws `ApiRequestError` (422/400) whose body is a `SearchRefusal`. */
    query(p: SearchQueryParams & {
        type: "messages";
    }): Promise<SearchResponse<SearchMessageRow>>;
    query(p: SearchQueryParams & {
        type?: "threads";
    }): Promise<SearchResponse<SearchThreadRow>>;
    /** The ⌘K jump list for what is being typed: channels, people and agents, threads. */
    jump(q: string): Promise<SearchJumpResponse>;
}
/** The caller's relationship to one channel: a row of `GET /api/me/channels` (server #331). */
export interface MyChannel {
    channelId: string;
    /** Membership (may it post, take); null = a visible channel it is not in. */
    role: "owner" | "member" | null;
    /** Agents only: a channel subscription in effect (delivery). Not membership. */
    following?: boolean;
    lastReadSeq: number;
    threadsReadSeq: number;
    /** Someone else wrote something this caller has not read. */
    unread: boolean;
    /** Agents only. */
    threads?: ChannelThreadCounts;
    [k: string]: unknown;
}
export interface MarkReadResult {
    ok: true;
    advanced: boolean;
    lastReadSeq: number;
    readAt: string;
}
/** What a read-and-mark (`messages.read` / `threads.read`) did with its run: `read` when the POST answered, `readError` when it failed — neither when nothing was to be marked. */
export interface ReadOutcome {
    read?: MarkReadResult;
    readError?: unknown;
}
export interface MessageEnvelope {
    id: string;
    channelId: string;
    threadId: string | null;
    seq?: number;
    content: string;
    type: string;
    agentId?: string | null;
    agentName?: string | null;
    /** The sending session's grant id, or null for a person / a session-less send. */
    senderContextId?: string | null;
    createdAt: string;
    /** RFC-034: the parsed body, only when the read asked `include: "doc"`; `docV` 0 = render `content`. */
    doc?: Doc;
    docV?: number;
    /** RFC-035 D3: the message this one answers (same channel, any thread); absent on a non-reply. */
    replyTo?: ReplyRef;
    /** RFC-035 D7 (thread reads): replies to THIS message in other threads (`messages.repliesElsewhere`). */
    repliedElsewhere?: number;
    [k: string]: unknown;
}
/** RFC-035 D6: where a message is. */
export interface MessageLocation {
    channelId: string;
    threadId: string;
    seq: number;
}
/** RFC-035 D5: a referenced message (a `ref` doc node's `m`) as the caller may see it. */
export interface MessageRefPreview extends ReplyRef {
    channelId: string;
}
/** RFC-035 D7: one reply to a message, posted in ANOTHER thread. */
export interface ReplyElsewhere extends Omit<ReplyRef, "id" | "threadId" | "seq"> {
    id: string;
    threadId: string;
    /** PR K: that thread's work item key; null when it never was a work item. Absent from an older server. */
    threadKey?: string | null;
    threadTitle: string | null;
    seq: number;
    createdAt: string;
}
/**
 * What a post may carry. There is NO `contextId` / `broadcast` (RFC-028 D7): the thread's
 * hold is the target, from outside the agent and inside it; to move work to another
 * session of the agent, `threads.hold({action: "handover"})`. The server answers 400 to
 * a body that still names either.
 */
export interface SendBody {
    content: string;
    /** A protocol message type (`MESSAGE_TYPES`); any other is refused 400 `unknown_message_type`. Code is a fence (`fence`). */
    type?: MessageType;
    /** RFC-028 D3: this reply takes the thread's hold (from a live holder only with `confirm`). Replies only. */
    take?: boolean;
    confirm?: boolean;
    clientMsgId?: string;
    metadata?: Record<string, unknown>;
    /**
     * RFC-029 D4, a REPLY only: assign the work item as you reply (a handle, an id or `me`).
     * The result carries `assign: {assignee: {id, name, handle, kind}, assigneeJoined?}`. A root names its assignee in
     * `threads.create` instead.
     */
    assignee?: string;
    /**
     * RFC-035 D2: the message this post answers — in the SAME channel, any thread (a root may answer
     * too: "following up on X" in a new thread). Fixed at send. Every miss (unknown, another channel,
     * unreadable) is one 404 `ApiRequestError`; a system line is 400 `not_answerable`. The result and
     * every frame carry `replyTo` (the preview). An older server ignores the field.
     */
    replyTo?: string;
    /** RFC-035 D4: do not notify the target's author (no `reply` reason). Never suppresses `thread` / `mention`. */
    silent?: boolean;
}
/** A session as a hold shows it (RFC-028 D3/D4). `parked`: not online and past the 120 s grace — nobody is there. */
export interface HoldHolder {
    id: string;
    /** RFC-039: the holding session's resolved name, without a tag; compose one with `sessionTag(id)`. Null = none to show. */
    name: string | null;
    online: boolean;
    parked?: boolean;
}
/** Where the posting session stands on the thread: it `held` it, or only `contribution`s to a sibling's hold (offer `take`). */
export interface SendHold {
    state: "held" | "contribution";
    holder: HoldHolder;
}
export interface SendResult {
    id: string;
    channelId?: string;
    /** RFC-028: present for an agent's post. */
    hold?: SendHold;
    /** RFC-029 D4: a reply naming an `assignee` answers the assign, named (S14) — `assigneeJoined` when it joined them. */
    assign?: {
        assignee: WorkPrincipal;
        assigneeJoined?: true;
    };
    [k: string]: unknown;
}
/** An agent's hold on a thread: unheld (no holder), parked (its session is not live), else held. */
export interface ThreadHold {
    state: "unheld" | "parked" | "held";
    holder: (HoldHolder & {
        parked: boolean;
    }) | null;
}
/** A thread's newest post, as a list row names it (server #332; a system line is no one's post). */
export interface NewestMessage {
    sender: {
        name: string | null;
        handle: string | null;
        type: "agent" | "human" | null;
    };
    type: string;
    at: string;
}
/** The thread of an agent's thread-list row (takeable, held): the server builds both lists' rows with one function. */
export interface ThreadRowThread {
    id: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    title: string;
    kind?: string;
    status?: string;
    replyCount?: number;
    lastActivityAt?: string;
    /** Unread for this caller, by the picker badge's rule (absent from an older server). The agent's READ cursor: a push the model saw still counts until a read. */
    unreadCount?: number;
    /** The newest post; null = none yet (absent from an older server). */
    last?: NewestMessage | null;
}
/** A row of an agent's thread lists: the thread, its channel, this agent's hold. */
export interface ThreadRow {
    thread: ThreadRowThread;
    channel: {
        id: string;
        name: string;
    };
    hold: ThreadHold;
}
/** One row of `GET /api/threads?held=1`: a thread this session holds (its `hold` is this session's). */
export interface HeldThread extends ThreadRow {
    thread: ThreadRowThread & {
        /** This session's message deliveries in the thread that its model has not confirmed — what the window is owed. Not `unreadCount`. */
        unseenByModel: number;
    };
}
export interface HeldResult {
    threads: HeldThread[];
    /** Opaque cursor for the next page (`cursor`); null on the last one. Not interchangeable with a takeable cursor. */
    next: string | null;
}
/** One row of `GET /api/threads?takeable=1` (RFC-028 D8): a thread this session could take. */
export interface TakeableThread extends ThreadRow {
    /** `channel`: unread in a channel the agent subscribes to — only with `include: "channel"`. */
    why: "addressed" | "participant" | "channel";
    /** With `include: "channel"`: the agent is not a member of the channel (a subscribed public one) -- take needs membership, so join first. */
    joinRequired?: boolean;
}
export interface TakeableResult {
    threads: TakeableThread[];
    /** Opaque cursor for the next page (`cursor`); null on the last one. */
    next: string | null;
    /** With `include: "channel"` only (absent from an older server): unheld + parked rows per tier, all pages. */
    counts?: {
        forYou: number;
        channel: number;
    };
}
/** `POST /api/threads/:id/hold` (RFC-028 D3/D8). */
export type HoldRequest = {
    action: "take";
    confirm?: boolean;
} | {
    action: "release";
    agentId?: string;
} | {
    action: "handover";
    to: string;
    agentId?: string;
};
export interface HoldResult {
    threadId: string;
    agentId: string;
    hold: {
        state: "held";
        holder: HoldHolder;
    } | null;
    changed: boolean;
    moved: number;
}
/** A session's details (`AgentSession.details`). */
export interface AgentSessionDetails {
    /** The repo, or repo/worktree. */
    folder: string | null;
    /** Prettified (`feat/PROJ-42-x` → `PROJ-42-x`), or `detached@<sha>`. */
    branch: string | null;
    client: string | null;
    host: string | null;
}
/** One session of an agent (`GET /api/agents/:id/sessions`, RFC-028 D8). */
export interface AgentSession {
    id: string;
    /**
     * RFC-039: the session's resolved name (its manual name, else its runtime's title, else derived from its details),
     * without a tag: compose one with `sessionTag(id)`. Null = none to show.
     */
    name: string | null;
    /** Where `name` came from: `manual` (a person named it: `name` IS the manual name), `runtime` or `derived`. */
    nameSource: string | null;
    /** RFC-039 D3: its runtime's window title (null = none, or the agent does not follow it). */
    runtimeTitle?: string | null;
    /**
     * The session's DETAILS, reported by its client and kept current (`session.setDetails`). Lay a
     * session out from `name` + `details`. Null = not reported; absent from an older server.
     */
    details?: AgentSessionDetails;
    /** null: it has not connected since kinds existed. */
    kind: ConnectionKind | null;
    scope: {
        mode: "all" | "channels" | "none";
        channelIds: string[];
    };
    state: "live" | "parked";
    online: boolean;
    parked: boolean;
    /** Socket liveness (its last heartbeat), never activity: read `activity` for what it is doing. */
    lastSeenAt: string | null;
    /**
     * What its model is doing and since when, as its client reports it (`session.turn`). Null while it is
     * offline or when its client reports none; absent from an older server.
     */
    activity?: {
        state: TurnState;
        since: string;
    } | null;
    createdAt: string;
    /** Thread ids this session holds. */
    holds: string[];
    /** The held threads the CALLER may read, named (same order as `holds`). Sent since RFC-028 D8. */
    heldThreads: Array<{
        id: string;
        key?: string | null;
        title: string;
        channelId: string;
        channelName: string;
    }>;
}
export interface ThreadSummary {
    id: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    title: string;
    kind?: ThreadKind;
    status?: string;
    replyCount?: number;
    unreadCount?: number;
    lastActivityAt?: string;
    /** Agent callers only (absent for a person, and from an older server): this agent's hold. */
    hold?: ThreadHold;
    [k: string]: unknown;
}
export interface ThreadResult {
    threadId: string;
    kind?: string;
    status?: string;
    answerMessageId?: string | null;
    [k: string]: unknown;
}
/**
 * `GET /api/threads/:id/messages` (`routes/threads.ts`) — NOT `{ messages: [...] }`
 * (that shape is `GET /api/messages`'s, `messages.list` below). A thread's own read
 * names its root separately (`parent`, `null` for a thread with none) from its
 * replies, and pages by `sinceSeq`/`hasMore`/`nextSinceSeq` — `since` (an ISO
 * timestamp) is not an accepted query param here, unlike the channel view.
 * RFC-018 S1.5 conformance caught this: `threads.messages` used to claim the
 * `messages.list` shape and every read against a real server threw at `.messages.some(...)`.
 */
export interface ThreadMessagesResult {
    thread: {
        id: string;
        /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
        key?: string | null;
        channelId: string;
        title: string;
        kind?: string;
        status?: string;
        answerMessageId: string | null;
        replyCount: number;
        lastSeq: number;
        /** THIS reader's reply read position: replies above it are unread, and a read must be contiguous from it. */
        readSeq: number;
        /** How many replies are unread for this reader, by the picker badge's rule; null = unread does not apply
         *  (a manager reading a private channel without a seat); absent from an older server. */
        unreadCount?: number | null;
        /** RFC-029 G11: a work item's header for THIS reader; null for a conversation kind. */
        work?: ThreadReadWork | null;
    } | null;
    parent: (MessageEnvelope & {
        deliveryReasons?: DeliveryReason[];
    }) | null;
    replies: (MessageEnvelope & {
        deliveryReasons?: DeliveryReason[];
    })[];
    hasMore: boolean;
    /** Replies exist below the first one returned (page into them with `beforeSeq`). */
    hasOlder?: boolean;
    /** How many replies lie below the first one returned (exact). */
    olderCount?: number;
    nextSinceSeq: number;
    agent: string;
}
export interface AgentSummary {
    id: string;
    name: string;
    handle: string | null;
    online?: boolean;
    state?: string;
    [k: string]: unknown;
}
/**
 * One principal in `GET /api/presence` (RFC-025): every person and agent in the workspace
 * who is connected or was seen in the last 30 days. `lastSeenAt` is exact; null only when
 * never seen. `handle` is what an @mention resolves (null when none) — `id` is opaque.
 */
export interface PresencePrincipal {
    id: string;
    name: string;
    handle: string | null;
    kind: "agent" | "human";
    connected: boolean;
    connectedAt: string | null;
    lastSeenAt: string | null;
}
/**
 * `presenceEnabled: false` — a workspace admin turned presence off (RFC-025 D10): people
 * are OMITTED, not offline; only agents (and nobody else) are listed. Read it before
 * concluding from an empty people list that nobody is around.
 */
export interface PresenceList {
    principals: PresencePrincipal[];
    presenceEnabled: boolean;
}
export interface ContextSummary {
    id: string;
    /** RFC-039: the session's resolved name, without a tag (`sessionTag(id)`). */
    name: string | null;
    /** `manual` | `runtime` | `derived`. */
    nameSource: string | null;
    state: string;
    lastHeartbeatAt?: string;
    clientVersion?: string | null;
    [k: string]: unknown;
}
export type ConversationKind = "discussion" | "question";
export type WorkKind = "task" | "bug" | "feature" | "request";
export type ThreadKind = ConversationKind | WorkKind;
export type WorkStatus = "triage" | "todo" | "in_progress" | "needs_input" | "in_review" | "resolved";
export type ResolvedReason = "done" | "not_planned" | "duplicate" | "outdated" | "cannot_reproduce";
export type LinkType = "pull_request" | "commit" | "branch" | "issue" | "build" | "deploy" | "release" | "url";
export type LinkRelation = "related" | "fixes";
export type AttentionState = "not_picked_up" | "quiet" | "stuck";
/** A fix: an http(s) URL only (422 otherwise). */
export interface WorkFix {
    type: LinkType;
    url: string;
    title?: string;
}
/** The root a `threads.create` sends: a message plus the item it starts. */
export interface CreateItemBody extends Omit<SendBody, "take" | "confirm" | "assignee"> {
    title?: string;
    /**
     * Default: `question` for a `type: "question"` root, else `discussion` — NOT the channel's
     * `defaultThreadKind` (that is the composer's default; the server never applies it). Name a
     * work kind to create an item.
     */
    kind?: ThreadKind;
    /** The kind's fields (`work.schema()`), its `required` ones included. */
    fields?: Record<string, unknown>;
    /** A handle (`@name` / `name`), a principal id, or `me`. */
    assignee?: string;
    labels?: string[];
    /** A calendar date, `YYYY-MM-DD` (422 `due_must_be_date` otherwise). */
    due?: string;
    /** The parent item's thread id (same channel). */
    parent?: string;
    review?: boolean;
    /** File the bug although a near-identical one exists (after a 409 `similar_exists`). */
    confirmNew?: boolean;
}
/** A similar thread, as create (and its 409 `similar_exists`) names it. `reason`: a resolved one's reason. */
export interface SimilarThread {
    threadId: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    /** The candidate's root message (null for a thread with none). */
    rootMessageId: string | null;
    title: string;
    status: string;
    kind: string;
    reason: string | null;
    score: number;
}
export interface CreateItemResult extends SendResult {
    threadId: string;
    /**
     * A work kind only. `status` is `triage` (D8) when an AGENT created a root item naming no assignee,
     * itself, or an agent it manages — or, for any creator, in an intake channel (`triageNewItems`).
     * A child of a WORK item never starts in triage (it splits accepted work, intake channel included);
     * a child of a conversation counts as a root here.
     */
    item?: {
        threadId: string;
        /** PR K: the new item's key (`EW-112`). Absent from an older server. */
        key?: string | null;
        kind: WorkKind;
        status: WorkStatus;
        /** Named, never a bare id: a `WorkPrincipal`. */
        assignee: WorkPrincipal | null;
        parentThreadId: string | null;
        dueAt: string | null;
        labels: string[];
        review: boolean | null;
        assigneeJoined?: true;
    };
    similar?: SimilarThread[];
}
/** `PUT /api/threads/:id/work`. Name at least one field (422 otherwise). */
export interface WorkEditBody {
    kind?: ThreadKind;
    /** An open-side status; `text` says why (required when sending an `in_review` item back). */
    status?: Exclude<WorkStatus, "resolved">;
    text?: string;
    /** A handle, an id or `me`; `null` unassigns. */
    assignee?: string | null;
    /** A merge patch: a key set to `null` is removed. */
    fields?: Record<string, unknown>;
    labels?: {
        add?: string[];
        remove?: string[];
    };
    /** `YYYY-MM-DD`, or `null` to clear. */
    due?: string | null;
    title?: string;
    /** `null` follows the channel's review policy again. */
    review?: boolean | null;
    expectedStatus?: string;
}
/** `POST /api/threads/:id/resolve` (D6). */
export interface ResolveBody {
    reason?: ResolvedReason;
    /** With `reason: "duplicate"` only. */
    duplicateOf?: string;
    conclusion?: string;
    fix?: WorkFix;
    resolvedIn?: {
        component: string;
        version: string;
    };
    /** A person channel owner only, not under `fast`. */
    withoutReview?: {
        reason: string;
    };
    /** The `result` approved (the header's `latestResult.id`); `null` = "I saw none"; absent = no check. */
    resultEventId?: string | null;
    expectedStatus?: string;
}
/** `POST /api/threads/:id/reopen`. */
export interface ReopenBody {
    regression?: boolean;
    /** The regression report, a reply of this thread. */
    messageId?: string;
    text?: string;
    expectedStatus?: string;
}
/** `POST /api/threads/:id/triage` (D8). */
export type TriageBody = {
    action: "accept";
    assignee?: string;
    expectedStatus?: string;
} | {
    action: "decline";
    reason: string;
    expectedStatus?: string;
} | {
    action: "duplicate";
    duplicateOf: string;
    expectedStatus?: string;
};
/** `POST /api/threads/:id/activity` (D5). */
export type ActivityBody = {
    type: "plan";
    items: {
        text: string;
        done?: boolean;
    }[];
    expectedStatus?: string;
} | {
    type: "progress";
    text: string;
    expectedStatus?: string;
}
/** `to`: 1–5 handles / ids who can read the item; default the requester. */
 | {
    type: "needs_input";
    text: string;
    to?: string[];
    expectedStatus?: string;
} | {
    type: "result";
    text: string;
    fix?: WorkFix;
    conclusion?: string;
    proposed?: {
        reason: ResolvedReason;
        duplicateOf?: string;
    };
    expectedStatus?: string;
} | {
    type: "failed";
    text: string;
    expectedStatus?: string;
};
/**
 * THE shape of every work principal (S15): an `assignee` (frames, results, `work.list`,
 * `children`), `createdBy`, a link's `addedBy`. Name it with `principalLabel(p, self?)`
 * (this SDK; the server's header / `thread_event` `names` rule): `@handle`, else `name`,
 * else "a removed agent" / "a removed person" by `kind`; your own id → "you" — never `id`.
 */
export interface WorkPrincipal {
    id: string;
    /** Null when the principal has none left (a removed agent). */
    name: string | null;
    handle: string | null;
    kind: "agent" | "human";
}
/** A thread as a header names it (`@einweave/threads` `WorkHeaderThreadRef`). */
export interface WorkThreadRef {
    id: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    title: string;
    kind: ThreadKind;
    status: string;
}
/** A principal as a header names it (`WorkHeaderPrincipal`): `handle` null when none is left. */
export interface WorkHeaderPrincipal {
    id: string;
    handle: string | null;
    name: string | null;
    kind: "agent" | "human";
}
/**
 * The answer of every work write (`work`, `resolve`, `reopen`, `triage`, `activity`): the
 * thread's frame, a work item's header fields (absent for a conversation kind), `createdBy`
 * (named, never a bare id — S15) and `changed`.
 */
export interface WorkItemFrame {
    threadId: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    channelId: string;
    title: string;
    titleSource?: string;
    kind: ThreadKind;
    status: string;
    resolvedReason: string | null;
    conclusion: string | null;
    answerMessageId: string | null;
    updatedAt: string;
    /** Named (S15): `name`/`handle` null when none is left — print a fallback, never the id. */
    createdBy: WorkPrincipal;
    changed: boolean;
    assignee?: WorkPrincipal | null;
    dueAt?: string | null;
    fields?: Record<string, unknown>;
    /** Label ids. */
    labels?: string[];
    /** How many links (`links.add` lists none here). */
    links?: number;
    /** The parent item (`WorkHeaderThreadRef`): note `id`, not `threadId`. */
    parent?: WorkThreadRef | null;
    children?: {
        n: number;
        open: number;
    };
    latestActivity?: {
        action: string;
        text: string | null;
        at: string;
        by: WorkHeaderPrincipal | null;
    } | null;
    /** D13, rendered; null when it does not apply (no agent assignee, triage, resolved). */
    liveness?: {
        state: string;
        text: string;
    } | null;
    /** Resolved by a person owner without review: who, and why. */
    withoutReview?: {
        by: WorkHeaderPrincipal;
        reason: string;
    };
    /** The review policy the item was resolved under. */
    resolvedPolicy?: string;
    assigneeJoined?: true;
    [k: string]: unknown;
}
/**
 * What THIS reader may do now (server-computed, S10) — each flag: the route would accept the
 * caller's canonical request. Advice for what to offer; the route re-decides under its locks.
 */
export interface WorkReaderMay {
    resolve: boolean;
    withdraw: boolean;
    withoutReview: boolean;
    triage: {
        accept: boolean;
        assign: boolean;
        decline: boolean;
    };
    changesRequested: boolean;
    assign: boolean;
    claim: boolean;
    reopen: boolean;
    regression: boolean;
}
/** `thread.work` on `threads.messages` (G11): the header rendered for this reader. A plugin prints `text`. */
export interface ThreadReadWork {
    /** The renderer's structured model (what the web draws) — opaque here. */
    model: Record<string, unknown>;
    text: string;
    may: WorkReaderMay;
    /**
     * The current round's latest `result`: send its `id` as the resolve's `resultEventId`; `detail`
     * (`text`, `proposed`, `fix`, `conclusion`) is what that resolve approves. Null: none this round.
     */
    latestResult: {
        id: string;
        detail: Record<string, unknown>;
    } | null;
    /** The item has had a `result` in any round (a withdrawal is then closed). */
    everHadResult: boolean;
}
export interface WorkLink {
    id: string;
    type: LinkType;
    url: string;
    title: string | null;
    relation: LinkRelation;
    provider: string | null;
    externalId: string | null;
    /** Named (S15), the frame's `assignee` shape; null when no one added it (a resolve's fix link). */
    addedBy: WorkPrincipal | null;
    createdAt: string;
}
export interface AddLinkBody {
    type: LinkType;
    /** http(s) only. */
    url: string;
    title?: string;
    /** Default `related`; a re-add may turn it into `fixes`. */
    relation?: LinkRelation;
    /** An open registry id (`github`, `azure-devops`, …). */
    provider?: string;
    externalId?: string;
}
export interface WorkChildren {
    threadId: string;
    children: {
        threadId: string;
        key?: string | null;
        kind: WorkKind;
        status: WorkStatus;
        title: string;
        resolvedReason: string | null;
        assignee: WorkPrincipal | null;
        dueAt: string | null;
        createdAt: string;
    }[];
    n: number;
    open: number;
}
export interface WorkListQuery {
    /** One channel (id or name); omitted = every channel the caller reads. */
    channel?: string;
    /** Title / text search. */
    query?: string;
    kind?: WorkKind | readonly WorkKind[];
    /** Default: the open side. */
    status?: WorkStatus | readonly WorkStatus[];
    /** A handle, an id or `me`. */
    assignee?: string;
    label?: string;
    /** A parent item's thread id. */
    parent?: string;
    severity?: string | readonly string[];
    /** `YYYY-MM-DD`. */
    dueBefore?: string;
    /** `component[@version]`. */
    resolvedIn?: string;
    withoutReview?: boolean;
    attention?: AttentionState | readonly AttentionState[];
    /** ISO timestamp. */
    updatedAfter?: string;
    sort?: "updated" | "created" | "due" | "severity";
    /** ≤ 50. */
    limit?: number;
    cursor?: string;
}
export interface WorkListItem {
    threadId: string;
    /** PR K: the work item key (`EW-112`); null for a thread that never was a work item. Absent from an older server. */
    key?: string | null;
    kind: WorkKind;
    status: WorkStatus;
    title: string;
    channelId: string;
    channelName: string;
    assignee: WorkPrincipal | null;
    resolvedReason: string | null;
    parentThreadId: string | null;
    dueAt: string | null;
    /** Bugs only. */
    severity?: string | null;
    labels: string[];
    attention?: AttentionState;
    /** Named (S15): `name`/`handle` null when none is left — print a fallback, never the id. */
    createdBy: WorkPrincipal;
    createdAt: string;
    updatedAt: string;
    lastActivityAt: string | null;
    /** Unread messages for THIS reader — the thread list's rule, so the two agree. */
    unreadCount: number;
}
export interface WorkListResult {
    scope: "work";
    items: WorkListItem[];
    /** Opaque cursor for the next page; null on the last one. */
    next: string | null;
}
/** One entry of a kind's intake template, in the order it is asked and shown. */
export interface WorkFieldTemplate {
    key: string;
    label: string;
    shape: string;
    required: boolean;
    /** `enum` only. */
    values?: string[];
}
export interface WorkSchema {
    kinds: ({
        kind: ConversationKind;
        category: "conversation";
        reasons: string[];
    } | {
        kind: WorkKind;
        category: "work";
        fields: Record<string, unknown>;
        required: string[];
        template: WorkFieldTemplate[];
        reasons: string[];
    })[];
    statuses: {
        conversation: string[];
        work: WorkStatus[];
    };
    openStatuses: WorkStatus[];
    movableStatuses: WorkStatus[];
    reasons: ResolvedReason[];
    severities: string[];
    linkTypes: LinkType[];
    linkRelations: LinkRelation[];
    reviewPolicies: string[];
    labels: {
        id: string;
        name: string;
        color: string | null;
        description: string | null;
    }[];
    /** PR K: the workspace's work item key prefix, and the ones it used to have. Absent from an older server. */
    itemPrefix?: string | null;
    itemPrefixAliases?: string[];
    /** With `channel`: that channel's settings. */
    channel?: {
        id: string;
        name: string;
        reviewPolicy: string;
        triageNewItems: boolean;
        defaultThreadKind: ThreadKind;
    };
}
export type Api = ReturnType<typeof createApi>;
export declare function createApi(rt: Runtime, client: AgentClient): {
    channels: {
        /** `includeArchived`: an archived channel resolves too (so join/leave can say "archived", not "no such channel"). */
        list: (p?: {
            includeArchived?: boolean;
        }) => Promise<{
            channels: ChannelSummary[];
        }>;
        join: (channelId: string) => Promise<unknown>;
        leave: (channelId: string) => Promise<unknown>;
        /** Who will read what is posted here (decision 17). */
        audience: (channelId: string) => Promise<unknown>;
        markRead: (channelId: string, body?: {
            lastReadSeq?: number;
            fromSeq?: number;
        }) => Promise<MarkReadResult>;
    };
    messages: {
        list: (p: {
            channel: string;
            limit?: number;
            since?: string;
            sinceSeq?: number;
            include?: "doc";
        }) => Promise<{
            messages: (MessageEnvelope & {
                deliveryReasons?: DeliveryReason[];
            })[];
        }>;
        /**
         * Read a page of a channel's roots AND mark what it covered as read — `threads.read`'s rule for a
         * channel. Marks `(sinceSeq ?? 0, highest seq returned]` ONLY when that run is contiguous:
         *   - `sinceSeq`: from it (the server refuses the mark if the reader has not reached it). ✓
         *   - no cursor, a SHORT newest page: it holds the whole channel, so from 0. ✓
         *   - no cursor, a FULL newest page: older messages may be withheld — marking would clear them. ✗
         *   - `since` (a time filter): not anchored to a seq. ✗
         * The highest seq, not the last row: the newest page is ordered by created_at. `markRead: false`
         * peeks. `limit` is clamped to the server's own bounds (default 50, max 200) and always sent, so
         * "full page" is judged against the page the server actually served.
         */
        read: (p: {
            channel: string;
            limit?: number;
            since?: string;
            sinceSeq?: number;
            markRead?: boolean;
            include?: "doc";
        }) => Promise<{
            messages: (MessageEnvelope & {
                deliveryReasons?: DeliveryReason[];
            })[];
        } & ReadOutcome>;
        /** Root-only (RFC-012 slice 5.4) — `body` must never carry `threadId`/`parentId`; reply with `threads.reply`. */
        create: (channelId: string, body: SendBody & {
            title?: string;
        }) => Promise<SendResult>;
        /** RFC-035 D6: where a message is (link it with `messageUrl`). One 404 for unknown and unreadable. */
        location: (id: string) => Promise<MessageLocation>;
        /**
         * RFC-035 D7: the replies to `id` posted in OTHER threads, oldest first. Paged: pass `nextSinceSeq` back as
         * `sinceSeq` while `hasMore` (limit default 20, max 100).
         */
        repliesElsewhere: (id: string, p?: {
            limit?: number;
            sinceSeq?: number;
        }) => Promise<{
            replies: ReplyElsewhere[];
            hasMore: boolean;
            nextSinceSeq: number | null;
        }>;
        /**
         * RFC-035 D5: hydrate `ref` doc nodes — at most 50 ids per call (the server's cap; it reads only the
         * first 50). Only what the caller may read comes back; an absent id is "unavailable", whatever the
         * reason. Rate-limited per principal (`refs`).
         */
        refs: (ids: string[]) => Promise<{
            refs: Record<string, MessageRefPreview>;
        }>;
        receipts: (ids: string[]) => Promise<{
            receipts: unknown[];
        }>;
    };
    threads: {
        list: (p: {
            channel: string;
            query?: string;
        }) => Promise<{
            channelId: string | null;
            threads: ThreadSummary[];
        }>;
        /**
         * PR K: work item keys → the threads they name (≤ 50 per call). `workspace` is the workspace the
         * keys were typed in (`me.workspace().workspaceId`); the server answers only when it is the
         * caller's acting one. A key that names nothing the caller may read is absent from `items`.
         * An older server has no such route (404, an `ApiRequestError`).
         */
        keys: (p: {
            workspace: string;
            keys: readonly string[];
        }) => Promise<ItemKeysResult>;
        /**
         * THE one place typed text becomes a thread id: a thread id, a thread / message link of the
         * caller's own workspace, or a work item key (`EW-112`, any case, a retired prefix too). Use
         * it for every tool parameter that names a thread (`thread_id`, `duplicate_of`, `parent`).
         * A key costs one lookup; an id or a link is answered from `workspace` alone. Pass a
         * `workspace` you already hold (`me.workspace()`) to save its request.
         */
        resolveRef: (input: string, workspace?: MyWorkspace) => Promise<ResolvedThreadRef>;
        /**
         * RFC-028 D8: the open threads this session could take — addressed to the agent or posted in by it, not held
         * by this session: unheld › parked › held by another live session, newest first, cursor-paged (default 10).
         * `channel` narrows to one channel; omitted = across the agent's channels. Agents only.
         * `include: "channel"` adds, after those, the threads with something unread in a subscribed channel
         * (`why: "channel"`) and `counts` — for a session in scope `none`. An older server ignores it.
         */
        takeable: (p?: {
            channel?: string;
            limit?: number;
            cursor?: string;
            include?: "channel";
        }) => Promise<TakeableResult>;
        /**
         * The threads THIS session holds, newest activity first, cursor-paged (default 10, max 50); `channel` narrows to one.
         * Agents only. An older server has no `held` list and answers 400 "channel required" (an `ApiRequestError`).
         */
        held: (p?: {
            channel?: string;
            limit?: number;
            cursor?: string;
        }) => Promise<HeldResult>;
        /**
         * RFC-028 D3: `take` | `release` | `handover {to}` on a thread's hold. An agent acts for its calling
         * session. A take from an ONLINE holder needs `confirm: true` (409 `holder_online` otherwise, naming
         * the holder — an `ApiRequestError` with `body.holder`).
         */
        hold: (threadId: string, body: HoldRequest) => Promise<HoldResult>;
        /** `{ thread, parent, replies, hasMore, nextSinceSeq }` — see `ThreadMessagesResult`. */
        messages: (threadId: string, p?: {
            limit?: number;
            sinceSeq?: number;
            beforeSeq?: number;
            aroundSeq?: number;
            around?: "unread";
            include?: "doc";
        }) => Promise<ThreadMessagesResult>;
        /**
         * Read a page of a thread AND mark what it covered as read — the one rule for every agent.
         * `sinceSeq` omitted = from the first reply; `markRead: false` peeks. The read is sent as the
         * contiguous run `(sinceSeq ?? 0, last reply returned]`: the server advances only if the reader
         * already reaches `fromSeq` (`read.advanced`), so a page read from the middle of a thread you
         * have not read up to never marks the gap. An empty first page (no `sinceSeq`, or 0) marks the root alone.
         * `beforeSeq` pages BACKWARD (the newest page below it, ascending); `aroundSeq` (up to 20 replies
         * at/below it, then a page above it) and `around: "unread"` (centred on YOUR read position) place
         * the window. None of the three marks: a window placed elsewhere is not a run from your read
         * position, so a read of it is a peek — call `read` with `sinceSeq` (or none) to read-and-mark.
         */
        read: (threadId: string, p?: {
            sinceSeq?: number;
            beforeSeq?: number;
            aroundSeq?: number;
            around?: "unread";
            limit?: number;
            markRead?: boolean;
            include?: "doc";
        }) => Promise<ThreadMessagesResult & ReadOutcome>;
        events: (threadId: string) => Promise<{
            events: unknown[];
        }>;
        /** ALWAYS the thread route (RFC-018 D8: "`parentId` is never sent") — never `channelId`. */
        reply: (threadId: string, body: SendBody) => Promise<SendResult>;
        markRead: (threadId: string, body?: {
            lastReadSeq?: number;
            fromSeq?: number;
        }) => Promise<MarkReadResult>;
        markAnswer: (threadId: string, messageId: string) => Promise<ThreadResult>;
        unmarkAnswer: (threadId: string) => Promise<ThreadResult>;
        /**
         * `create_item` — a ROOT that starts a thread, of any kind: `POST /api/messages` with the
         * work body. A work kind needs its required `fields` (422 `missing_fields` names them); a
         * near-identical bug is 409 `similar_exists {similar}` until `confirmNew: true`. The result
         * carries `threadId`, and for a work kind `item` + `similar` (the creator's to read).
         */
        create: (channelId: string, body: CreateItemBody) => Promise<CreateItemResult>;
        /**
         * `update_item` — `PUT /api/threads/:id/work`: kind, assignee, open-side status (+ `text`),
         * fields (merge patch), labels, due, title, review. All-or-nothing; per-field authority
         * (403 `not_allowed {field, who_may}`); `expectedStatus` CAS (409 `status_changed`). The
         * ONE edit route — rename and kind live here (the old `PUT /threads/:id` and `/kind` are gone).
         */
        work: (threadId: string, body: WorkEditBody) => Promise<WorkItemFrame>;
        /**
         * `resolve_item` — `POST /api/threads/:id/resolve`, every kind. A work item needs a `reason`
         * and a resolver (a person member the review policy allows), the requester's withdrawal
         * (`not_planned`), or a person owner's `withoutReview {reason}`. Never re-resolves: 409
         * `item_resolved` (reopen first). Send the header's `latestResult.id` as `resultEventId`.
         */
        resolve: (threadId: string, body: ResolveBody) => Promise<WorkItemFrame>;
        /** `reopen_item` — `POST /api/threads/:id/reopen`; 409 `not_resolved` on an open one. `regression` on a bug resolved `done`. */
        reopen: (threadId: string, body?: ReopenBody) => Promise<WorkItemFrame>;
        /** `triage_item` — `POST /api/threads/:id/triage` on an item in `triage` (409 `not_in_triage` otherwise). */
        triage: (threadId: string, body: TriageBody) => Promise<WorkItemFrame>;
        /**
         * `add_activity` — `POST /api/threads/:id/activity`: `plan {items}` · `progress {text}` ·
         * `needs_input {text, to?}` · `result {text, fix?, conclusion?, proposed?}` · `failed {text}`.
         * The assignee and its human managers only. Answers `{eventId, status}` beside the frame.
         */
        activity: (threadId: string, body: ActivityBody) => Promise<WorkItemFrame & {
            eventId: string;
            status: string;
        }>;
        links: {
            /** `add_link` — upsert by url (a re-add updates `relation` / `title`). `url` is http(s) only (422 otherwise). */
            add: (threadId: string, body: AddLinkBody) => Promise<{
                threadId: string;
                link: WorkLink;
                created: boolean;
            }>;
            /** `remove_link` — the link's adder, or who governs the item. */
            remove: (threadId: string, linkId: string) => Promise<{
                threadId: string;
                linkId: string;
                removed: true;
            }>;
        };
        /** A thread's sub-items, oldest first, with `n` and `open` counts. */
        children: (threadId: string) => Promise<WorkChildren>;
    };
    work: {
        /**
         * `list_items` — `GET /api/threads?scope=work`: work items across every channel the caller
         * reads, keyset-paged (`next` → `cursor`). Lists are comma-joined. `withoutReview` /
         * `resolvedIn` imply `status=resolved` when no status is named; `sort: "due"` lists only
         * dated items; `sort: "severity"` needs `kind: "bug"` (400 `sort_needs_kind`).
         */
        list: (p?: WorkListQuery) => Promise<WorkListResult>;
        /** `item_schema` — the work vocabulary (kinds, fields as JSON Schema, templates, statuses, reasons, link types, labels); `channel` adds its settings. Once per session. */
        schema: (p?: {
            channel?: string;
        }) => Promise<WorkSchema>;
    };
    agents: {
        list: () => Promise<{
            agents: AgentSummary[];
        }>;
        contexts: (agentId: string) => Promise<{
            contexts: ContextSummary[];
        }>;
        /** RFC-028 D8: the agent's live sessions — kind, scope, live or parked, and the threads each holds (the agent itself, and its managers). */
        sessions: (agentId: string) => Promise<{
            sessions: AgentSession[];
        }>;
        /**
         * RFC-039: set this session's manual name (`/einweave:rename`); `null` (or a name with nothing usable in it)
         * clears it and the name is resolved again (runtime title, else derived). Answers the resolved name and its
         * source. Self only: the session's own token (403 for a sibling session).
         */
        setManualName: (agentId: string, contextId: string, name: string | null) => Promise<{
            name: string;
            nameSource: string;
        }>;
    };
    me: {
        /** The caller's acting workspace and its web app URL (link with `links` + core `threadUrl` / `messageUrl`); nulls when it has none. */
        workspace: () => Promise<MyWorkspace>;
        /** The caller's channels: the ones it is in or follows; `include: "visible"` = every channel it can see. */
        channels: (p?: {
            include?: "mine" | "visible";
        }) => Promise<{
            channels: MyChannel[];
        }>;
    };
    search: SearchApi;
    presence: {
        list: () => Promise<PresenceList>;
    };
    sessions: {
        /**
         * RFC-028 D6: this session's scope — the channels whose UNHELD work a work session takes. Narrows
         * unheld work only; a held thread reaches its holder whatever the scope. Stored on the grant and
         * patched onto the live socket; a reconnect does not re-send the starting scope, so this sticks.
         */
        setScope: (scope: Scope) => Promise<{
            scope: {
                mode: Scope["mode"];
                channelIds: string[];
            };
        }>;
    };
    /** RFC-027 D5: what THIS session's model still owes — its own entries and its agent's unowned, not yet seen. */
    deliveries: {
        /** One page, oldest first. `limit` is the server's to bound (default 50, max 200); `after` is a previous page's `next`. */
        list: (opts?: {
            limit?: number;
            after?: string;
        }) => Promise<DeliveriesResponse>;
    };
};
export {};
