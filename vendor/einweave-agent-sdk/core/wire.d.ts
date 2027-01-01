import type { Doc } from "./doc";
/** The server picked THIS agent specifically — never suppressible by a client. */
export declare const ADDRESSED_REASONS: readonly ["target", "assignee", "mention", "thread", "reply"];
/** A standing subscription matched — a client MAY narrow this tier. */
export declare const BROADCAST_REASONS: readonly ["channel", "member", "type", "tag"];
export type DeliveryReason = (typeof ADDRESSED_REASONS)[number] | (typeof BROADCAST_REASONS)[number];
/**
 * True if these reasons are addressed on THIS SDK's vocab. For a received message prefer
 * `Inbound.addressed` (the server's own verdict, set per entry by the session): a reason added after this build is unknown here.
 */
export declare const isAddressed: (reasons: Iterable<string> | undefined) => boolean;
/** The protocol this SDK speaks. A server that wants another closes 4008 "client too old". */
export declare const PROTOCOL_VERSION: 2;
/**
 * Every server frame: `{v:2, type, seq?, ts, payload}` — additive-only from here on.
 * `seq` is on every frame the server BUFFERS for this session (its resume buffer, L2);
 * the control frames below never carry one.
 */
export interface Envelope<T = unknown> {
    v: typeof PROTOCOL_VERSION;
    type: string;
    seq?: number;
    /** Server clock, epoch ms. */
    ts: number;
    payload: T;
}
/** Never sequenced, never buffered, never replayed. */
export declare const CONTROL_FRAME_TYPES: readonly ["authenticated", "reauthenticated", "error", "auth_required", "ping", "pong", "invalid_session", "drain", "session_naming", "change", "resync"];
/**
 * What a connection declares it is. REQUIRED on the auth frame — the server never infers
 * one, and a frame without it is refused 4008 "client too old". `gateway`: the agent's one
 * triage connection (unheld work goes to it); `session`: a work session (its held threads,
 * plus unheld work in its scope while no gateway is live); `observer`: read-only copies.
 */
export declare const CONNECTION_KINDS: readonly ["gateway", "session", "observer"];
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
/**
 * RFC-027 D4. `model` ONLY on evidence the model received the entry (a host receipt,
 * or a read tool that returned it) — never on transport. `dismissed`: the client decided
 * not to surface it; it never lights ✓✓.
 */
export type AckHow = AckFrame["how"];
/**
 * What a session's model is doing, as its host reports it (`session.turn`): `working` (in a turn),
 * `needs_you` (waiting on its person: a permission, a question), `idle` (its turn ended). Never a timer.
 */
export declare const TURN_STATES: readonly ["working", "needs_you", "idle"];
export type TurnState = (typeof TURN_STATES)[number];
export declare const TURN_THREADS_KEPT = 32;
/** The most changes one resume sends (RFC-032 D5): remember this many ids to drop what comes again. */
export declare const CHANGE_REPLAY_MAX = 1000;
/** The `sessionInfo` fields `session.setDetails` replaces (the protocol's `SessionDetails`). */
export declare const SESSION_DETAIL_KEYS: readonly ["repoName", "worktreeName", "branchName", "headShortSha"];
/**
 * RFC-039 D5: what a client declares it supports (`Session` option `clientCapabilities`): `session_title` = it reports
 * its runtime's window title (`session.setTitle`); `checkout_title` = it names its own window after its checkout.
 */
export declare const CLIENT_CAPABILITIES: readonly ["session_title", "checkout_title"];
export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number];
/** RFC-039 D3: where a runtime's title was read (`session.setTitle`'s `source`). */
export declare const TITLE_SOURCES: readonly ["hook", "transcript_custom", "transcript_ai"];
export type TitleSource = (typeof TITLE_SOURCES)[number];
/** What the server offers an agent connection beyond the version's grammar (`authenticated.capabilities`). */
export declare const AGENT_SERVER_CAPABILITIES: readonly ["session_names"];
/** What a message is, as a sender names it. Code is not a type: a Markdown fence (`fence`) is. */
export declare const MESSAGE_TYPES: readonly ["text", "question", "status", "response"];
export type MessageType = (typeof MESSAGE_TYPES)[number];
/** The server's cap on ids in one ack frame; more are sent in chunks. */
export declare const MAX_ACK_IDS = 500;
/** The three accountable kinds (L1) — what a session's model owes (D3). */
export declare const ENTRY_KINDS: readonly ["message", "action_request", "thread_event"];
export type EntryKind = (typeof ENTRY_KINDS)[number];
/**
 * The numeric WS close codes the server sends, named so nothing above this layer
 * hard-codes a magic number. `policy` (4008) carries every REASON
 * `./reconnect-policy.ts`'s `classifyClose` distinguishes — the code alone never
 * tells them apart; the reason (or its PREFIX) does.
 */
export declare const WS_CLOSE_CODES: {
    readonly authTimeout: 4006;
    readonly invalidToken: 4001;
    readonly deregisteredOrArchived: 4003;
    readonly tooManySessions: 4007;
    readonly policy: 4008;
    readonly tokenExpired: 4009;
    readonly unavailable: 1013;
    readonly membershipRevoked: 4004;
    readonly tenantSwitched: 4005;
    readonly workspaceArchived: 4010;
    readonly workspaceNotFound: 4011;
    readonly goingAway: 1001;
    readonly policyViolation: 1008;
};
/** Every close reason the server sends — the whole text, or the PREFIX before `: <detail>`. */
export declare const WS_CLOSE_REASONS: {
    readonly tooManySessions: "Too many sessions";
    readonly invalidToken: "Invalid token";
    readonly signedOut: "signed out";
    readonly signInExpired: "sign-in expired";
    readonly authTimeout: "Authentication timeout";
    readonly tokenExpired: "token expired";
    readonly unavailable: "try again later";
    readonly sessionEvicted: "session evicted";
    readonly deregistered: "deregistered";
    readonly workspaceArchived: "workspace archived";
    readonly heartbeatMissed: "heartbeat missed";
    readonly sessionInUse: "session already connected";
    readonly gatewayTakenOver: "gateway taken over";
    readonly gatewayInUse: "gateway in use";
    readonly kindNotAllowed: "kind not allowed";
    readonly invalidScope: "invalid scope";
    readonly invalidReplaces: "invalid replaces";
    readonly invalidAuth: "invalid auth";
    readonly conversationReplaced: "conversation replaced";
    readonly sessionStopped: "session stopped";
    readonly sessionRevoked: "session revoked";
    readonly installationRevoked: "installation revoked";
    readonly installationLocked: "installation locked";
    readonly sessionSuperseded: "session superseded";
    readonly clientTooOld: "client too old";
    readonly clientBlocked: "client version withdrawn";
    readonly protocolUnsupported: "protocol unsupported";
    readonly membershipRevoked: "membership revoked";
    readonly actingWorkspaceArchived: "acting workspace archived";
    readonly workspaceNotFound: "workspace not found";
    readonly tenantSwitched: "tenant switched";
    readonly serverShuttingDown: "server shutting down";
    readonly slowConsumer: "slow consumer";
    readonly inboundFlood: "too many frames in flight";
};
declare const WIRE: {
    sessionInfo: {
        repoName?: string | undefined;
        worktreeName?: string | undefined;
        branchName?: string | undefined;
        headShortSha?: string | undefined;
        clientVersion?: string | undefined;
        clientName?: string | undefined;
        hostName?: string | undefined;
        manualName?: string | null | undefined;
        sessionKey?: string | undefined;
        softwareId?: string | undefined;
        runtimeVersion?: string | undefined;
    };
    sessionDetails: {
        repoName?: string | undefined;
        worktreeName?: string | undefined;
        branchName?: string | undefined;
        headShortSha?: string | undefined;
    };
    scope: {
        channelIds?: string[] | undefined;
        mode: "all" | "channels" | "none";
    };
    replaces: {
        carry?: "all" | string[] | undefined;
        reason: "clear";
        sessionKey: string;
    };
    released: {
        title: string | null;
        key: string | null;
        threadId: string;
        channelId: string;
        channelName: string;
    };
    received: {
        title: string | null;
        at: string;
        from: string;
        key: string | null;
        via: "handover" | "lease";
        threadId: string;
        channelId: string;
        channelName: string;
        eventId: string;
        fromName: string | null;
        byPrincipalId: string | null;
    };
    auth: {
        interactive?: unknown;
        scope?: {
            channelIds?: string[] | undefined;
            mode: "all" | "channels" | "none";
        } | undefined;
        changeCursor?: unknown;
        takeover?: "gateway" | undefined;
        replaces?: {
            carry?: "all" | string[] | undefined;
            reason: "clear";
            sessionKey: string;
        } | undefined;
        sessionInfo?: {
            repoName?: string | undefined;
            worktreeName?: string | undefined;
            branchName?: string | undefined;
            headShortSha?: string | undefined;
            clientVersion?: string | undefined;
            clientName?: string | undefined;
            hostName?: string | undefined;
            manualName?: string | null | undefined;
            sessionKey?: string | undefined;
            softwareId?: string | undefined;
            runtimeVersion?: string | undefined;
        } | undefined;
        dpop?: unknown;
        supersede?: boolean | undefined;
        clientCapabilities?: unknown[] | undefined;
        type: "auth";
        kind: "gateway" | "session" | "observer";
        v: 2;
        token: string;
        lastSeq: number;
    };
    reauth: {
        dpop?: unknown;
        type: "reauth";
        token: string;
    };
    ack: {
        type: "ack";
        ids: string[];
        how: "model" | "dismissed";
    };
    pong: {
        type: "pong";
        lastSeq: number;
    };
    authenticated: {
        client?: {
            pending_minimum?: string | undefined;
            minimum_from?: string | undefined;
            minimum: string;
            recommended: string;
            advice: string;
        } | undefined;
        naming?: {
            nameFollowsRuntime: boolean;
            runtimeNameFollowsCheckout: boolean;
        } | undefined;
        carried?: string[] | undefined;
        released?: {
            title: string | null;
            key: string | null;
            threadId: string;
            channelId: string;
            channelName: string;
        }[] | undefined;
        releasedFrom?: string | undefined;
        releasedMore?: number | undefined;
        notCarried?: string[] | undefined;
        received?: {
            title: string | null;
            at: string;
            from: string;
            key: string | null;
            via: "handover" | "lease";
            threadId: string;
            channelId: string;
            channelName: string;
            eventId: string;
            fromName: string | null;
            byPrincipalId: string | null;
        }[] | undefined;
        receivedMore?: number | undefined;
        changeCursor?: string | undefined;
        changeResync?: "error" | "floor" | "ahead" | "invalid" | "foreign" | "gap" | undefined;
        kind: "gateway" | "session" | "observer";
        handle: string | null;
        name: string;
        agentId: string;
        agentName: string;
        contextId: string;
        scope: {
            mode: "all" | "channels" | "none";
            channelIds: string[];
        };
        nameSource: string;
        holds: string[];
        protocol: number;
        capabilities: string[];
        heartbeatMs: number;
        replayBudget: {
            broadcasts: number;
            chars: number;
        };
    };
    hold_update: {
        eventId?: string | undefined;
        holder: {
            parked: boolean;
            id: string | null;
            name: string | null;
            online: boolean;
        } | null;
        via: "reply" | "start" | "take" | "handover" | "release" | "settled" | "access_lost" | "grant_end" | "unassigned" | "replaced" | "carry" | "lease";
        threadId: string;
        agentId: string;
        by: {
            principalId: string;
            sessionId: string | null;
        };
    };
    for_you: {
        thread: {
            assignee: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            } | null;
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            title: string;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            titleSource: "derived" | "explicit";
        } | null;
        id: string;
        threadId: string | null;
        channelId: string | null;
        entry: "message" | "action_request" | "thread_event";
        why: string;
    };
    error: {
        message: string;
    };
    wireMessage: {
        type?: string | undefined;
        mentions?: {
            kind: "agent" | "human" | null;
            principalId: string;
            currentHandle: string | null;
            displayName: string | null;
        }[] | undefined;
        doc?: unknown;
        docV?: number | undefined;
        seq?: number | undefined;
        senderName?: string | undefined;
        senderHandle?: string | null | undefined;
        senderType?: "agent" | "human" | undefined;
        agentId?: string | null | undefined;
        userId?: string | null | undefined;
        agentName?: string | null | undefined;
        metadata?: string | null | undefined;
        isRoot?: boolean | undefined;
        senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
        senderContextName?: string | null | undefined;
        replyTo?: {
            id: string;
            threadId: string;
            seq: number;
            senderName: string | null;
            senderHandle: string | null;
            senderType: "agent" | "human" | null;
            excerpt: string | null;
            opensItem: string | null;
        } | undefined;
        content: string;
        id: string;
        threadId: string | null;
        channelId: string;
        createdAt: string;
        senderContextId: string | null;
    };
    replyRef: {
        id: string;
        threadId: string;
        seq: number;
        senderName: string | null;
        senderHandle: string | null;
        senderType: "agent" | "human" | null;
        excerpt: string | null;
        opensItem: string | null;
    };
    entryThread: {
        assignee: {
            kind: "agent" | "human";
            id: string;
            handle: string | null;
            name: string | null;
        } | null;
        status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
        title: string;
        key: string | null;
        kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
        titleSource: "derived" | "explicit";
    };
    message: {
        redelivery?: boolean | undefined;
        thread: {
            assignee: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            } | null;
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            title: string;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            titleSource: "derived" | "explicit";
        };
        message: {
            type?: string | undefined;
            mentions?: {
                kind: "agent" | "human" | null;
                principalId: string;
                currentHandle: string | null;
                displayName: string | null;
            }[] | undefined;
            doc?: unknown;
            docV?: number | undefined;
            seq?: number | undefined;
            senderName?: string | undefined;
            senderHandle?: string | null | undefined;
            senderType?: "agent" | "human" | undefined;
            agentId?: string | null | undefined;
            userId?: string | null | undefined;
            agentName?: string | null | undefined;
            metadata?: string | null | undefined;
            isRoot?: boolean | undefined;
            senderProvenance?: "derived" | "human" | "system" | "declined" | undefined;
            senderContextName?: string | null | undefined;
            replyTo?: {
                id: string;
                threadId: string;
                seq: number;
                senderName: string | null;
                senderHandle: string | null;
                senderType: "agent" | "human" | null;
                excerpt: string | null;
                opensItem: string | null;
            } | undefined;
            content: string;
            id: string;
            threadId: string | null;
            channelId: string;
            createdAt: string;
            senderContextId: string | null;
        };
        work: {
            text: string;
        } | null;
        deliveryReasons: ("target" | "assignee" | "mention" | "thread" | "reply" | "channel" | "member" | "type" | "tag")[];
        addressed: boolean;
    };
    thread_event: {
        thread: {
            assignee: {
                kind: "agent" | "human";
                id: string;
                handle: string | null;
                name: string | null;
            } | null;
            status: "triage" | "open" | "todo" | "resolved" | "in_progress" | "needs_input" | "in_review";
            title: string;
            key: string | null;
            kind: "question" | "discussion" | "task" | "bug" | "feature" | "request";
            titleSource: "derived" | "explicit";
        };
        work: {
            text: string;
        } | null;
        action: string;
        id: string;
        threadId: string;
        channelId: string;
        deliveryReasons: ("assignee" | "previous_assignee" | "requester" | "follower" | "input_requested" | "holder" | "acted_for")[];
        redelivery?: boolean | undefined;
        detail: {
            [x: string]: unknown;
        } | null;
        actorId: string | null;
        actedForId: string | null;
        occurredAt: string;
        names: {
            [x: string]: string;
        };
        threads: {
            [x: string]: string;
        };
    };
    actor: {
        actorType: "agent" | "human" | "system" | "external";
    };
    action_request: {
        redelivery?: boolean | undefined;
        params: unknown;
        action: string;
        id: string;
    };
    catchup: {
        channels: {
            channelId: string;
            count: number;
        }[];
    };
    invalid_session: {
        resumable: false;
        lost: {
            from: number | null;
            frames: number;
        };
    };
    drain: {
        in_ms?: number | undefined;
    };
    receipt: {
        firstSeen?: boolean | undefined;
        at: string;
        state: "sent" | "seen";
        agentId: string;
        contextId: string | null;
        messageId: string;
        contextName: string | null;
    };
    session_naming: {
        naming: {
            nameFollowsRuntime: boolean;
            runtimeNameFollowsCheckout: boolean;
        };
    };
    agent_context: {
        state?: string | undefined;
        name?: string | undefined;
        nameSource?: string | undefined;
        priority?: number | undefined;
        previousState?: string | undefined;
        clientVersion?: string | null | undefined;
        agentId: string;
        contextId: string | null;
        event: "registered" | "updated" | "state_change" | "deregistered" | "expired";
        timestamp: string;
    };
    change: {
        hint?: {
            name?: string | undefined;
            agentId?: string | undefined;
            readReceipts?: "hidden" | "shown" | undefined;
            readReceiptsPolicy?: "user_controlled" | "on" | "off" | undefined;
            threadIds?: string[] | undefined;
            inbox?: {
                kind: "thread" | "session_request" | "request_pair" | "gateway_digest";
                id: string;
            }[] | undefined;
            agents?: string[] | undefined;
        } | undefined;
        reason?: "expired" | "removed" | "made_private" | "manager_removed" | "left" | "ended" | undefined;
        by?: {
            manager?: {
                name: string;
                principalId: string;
            } | undefined;
            name: string;
            principalId: string;
        } | undefined;
        id: string;
        entity: "thread" | "channel" | "session" | "channel_members" | "workspace_member" | "read_receipts" | "workspace" | "workspace_settings" | "workspace_invitations" | "agent" | "agent_settings" | "agent_managers" | "label" | "me" | "space";
        entityId: string;
        op: "upsert" | "delete";
        cursor: string;
    };
    resync: {
        reason: "error" | "floor" | "ahead" | "invalid" | "foreign" | "gap";
    };
    ping: {
        cursor?: string | undefined;
    };
};
type _SessionInfo = typeof WIRE.sessionInfo;
/**
 * What a client tells the server about itself on the auth frame — `clientName` etc. name the
 * TERMINAL, not the software; `softwareId`/`clientVersion` name the BUILD (RFC-017 D5).
 */
export interface SessionInfo extends _SessionInfo {
}
type _SessionDetails = typeof WIRE.sessionDetails;
/**
 * The part of `SessionInfo` that changes while a session runs (a checkout): `session.setDetails`.
 * The whole set each time — a field left out is no longer reported.
 */
export interface SessionDetails extends _SessionDetails {
}
type _Scope = typeof WIRE.scope;
/** Which channels' UNHELD work a work session takes (RFC-028 D6). `channelIds` only with `mode: "channels"`. */
export interface Scope extends _Scope {
}
type _Replaces = typeof WIRE.replaces;
/**
 * RFC-028 §11: a NEW session's declaration that it replaces a conversation of the same window (a
 * `/clear`). The server hands the replaced session's threads over: `carry` ones (`"all"`, or a list of
 * at most 64) to this session, the rest released. First connect only.
 */
export interface ReplacesDeclaration extends _Replaces {
}
type _ReleasedThread = typeof WIRE.released;
/** A thread a replaced conversation held and the server released (`AuthenticatedPayload.released`). */
export interface ReleasedThread extends _ReleasedThread {
}
type _ReceivedThread = typeof WIRE.received;
/**
 * A thread HANDED to this session (`AuthenticatedPayload.received`): a handover by a sibling or a manager, or the
 * gateway seat moving here with its work. `eventId` is the hold's event — the id `hold_update.eventId` carried
 * live — so a host tells each one once.
 */
export interface ReceivedThread extends _ReceivedThread {
}
type _AuthFrame = typeof WIRE.auth;
/**
 * The first frame on a socket. `kind` is required (RFC-028 D1); `scope` omitted = keep the grant's
 * stored scope; `takeover: "gateway"` moves the agent's gateway lease from a LIVE gateway (never
 * implied by `supersede`, which is this grant from another window); `interactive: true` = a person is
 * at this connection (RFC-029 D13, re-declared on every auth); `lastSeq` = the last seq this client
 * durably stored for THIS grant, 0 = a fresh start (RFC-027 D5).
 */
export interface AuthFrame extends _AuthFrame {
}
type _ReauthFrame = typeof WIRE.reauth;
export interface ReauthFrame extends _ReauthFrame {
}
type _AckFrame = typeof WIRE.ack;
export interface AckFrame extends _AckFrame {
}
type _PongFrame = typeof WIRE.pong;
/** Answers a server `ping`. `lastSeq` (what the client has STORED) trims the server's buffer; it never marks anything seen. */
export interface PongFrame extends _PongFrame {
}
type _AuthenticatedPayload = typeof WIRE.authenticated;
/**
 * The server accepted the auth. `contextId` is this session's GRANT id (the address other sessions
 * target, the id on its sends); `kind`/`scope`/`holds` what it holds now (RFC-028); `carried` /
 * `notCarried` only when the auth declared `replaces`; `released` + `releasedFrom` (+ `releasedMore`)
 * after a `replaces`, or on every auth of a session that follows an ended one (its predecessor's
 * released threads — "a closed window holds nothing"); `client` only when a newer build is available
 * and this session is the holder (RFC-017 D7).
 */
export interface AuthenticatedPayload extends _AuthenticatedPayload {
}
type _HoldUpdatePayload = typeof WIRE.hold_update;
/**
 * RFC-028 D8: a thread's hold changed hands. `holder` is the new holder, `null` when released.
 * Sent to the session it left and the one it reached (and to the agent's managers' web sockets);
 * a non-turn status — it asks the model for nothing.
 */
export interface HoldUpdatePayload extends _HoldUpdatePayload {
}
type _ForYouPayload = typeof WIRE.for_you;
/**
 * Addressed work this session was NOT pushed: it reached none of the agent's sockets (no holder online, no
 * live gateway, every work session's scope refused it). A non-turn status -- the entry stays owed
 * (`read_deliveries`, the takeable list's "for you"). `why`: the addressed reason of a message, the action of
 * a `thread_event`, the name of an `action_request`.
 */
export interface ForYouPayload extends _ForYouPayload {
}
type _ErrorPayload = typeof WIRE.error;
export interface ErrorPayload extends _ErrorPayload {
}
type _WireMessage = typeof WIRE.wireMessage;
/**
 * One message, identical for every recipient. The reason it reached THIS session travels beside
 * it, never inside it. `senderContextId`: the sending session's grant id, or null for a person / a
 * session-less send. `doc` (RFC-034): the parsed body, `docV` its format; `docV` 0 or absent = render
 * `content` as plain text. Typed here: the schema leaves the doc's inside to the client's own check.
 */
export interface WireMessage extends Omit<_WireMessage, "doc"> {
    doc?: Doc;
}
type _ReplyRef = typeof WIRE.replyRef;
/**
 * RFC-035 D3: on a reply, the message it answers (same channel, maybe another thread) — one level,
 * server-built, identical for every recipient. `excerpt` is plain text (never Markdown), ≤ 160 chars.
 * Point a person at it with `messageUrl(links, { ...replyTo, channelId })` (the reply's own channel; `links` from `api.me.workspace()`) or by quoting a few of its
 * words — never by `seq` (a paging cursor people never see).
 */
export interface ReplyRef extends _ReplyRef {
}
type _EntryThread = typeof WIRE.entryThread;
/**
 * The thread an entry is in, as it is NOW: what an agent must know to act without a read. Whether an item is this
 * agent's is `assignee`, never `deliveryReasons`, which a reassign leaves stale. `renderEntry` says it to a model.
 */
export interface EntryThread extends _EntryThread {
}
type _MessagePayload = typeof WIRE.message;
/**
 * `redelivery: true` when a frame of this entry was sent before (a resume, or a reconcile).
 * `addressed` (RFC-035 §5): the SERVER's verdict that it picked this recipient specifically — classify
 * by it (the session copies it to `Inbound.addressed`), never by this SDK's bundled vocab, which a newer server's reasons outgrow.
 */
export interface MessagePayload extends _MessagePayload {
}
type _ThreadEventPayload = typeof WIRE.thread_event;
/**
 * RFC-029 §6: a work item changed, as it happened (one `thread_events` row) — sent to the agents
 * it concerns (assignee, previous assignee, requester, followers, a `needs_input` recipient),
 * never to its actor.
 *
 * `action` is an open set (`assigned` · `status` · `progress` · `needs_input` · `stuck` · …);
 * `detail` the event's own, per action. `thread` is the item NOW (a resume shows today's), `work.text` its header
 * rendered by the server, null when the thread is no longer a work item. `names`: principal id → how to name it, ready
 * to print; never print a raw id. `renderEntry` says all of it to a model.
 */
export interface ThreadEventPayload extends _ThreadEventPayload {
    /** Null `actorId` = the server itself. Open: a value a later server adds is not an error. */
    actorType: (typeof WIRE.actor)["actorType"] | (string & {});
}
type _ActionRequestPayload = typeof WIRE.action_request;
export interface ActionRequestPayload extends _ActionRequestPayload {
}
type _CatchupPayload = typeof WIRE.catchup;
/** Broadcasts over the resume budget arrive as counts per channel, never bodies (D5). */
export interface CatchupPayload extends _CatchupPayload {
}
type _InvalidSessionPayload = typeof WIRE.invalid_session;
/** The resume could not be honoured; the socket stays open as a FRESH session (D5). */
export interface InvalidSessionPayload extends _InvalidSessionPayload {
}
type _DrainPayload = typeof WIRE.drain;
/** The server is about to go away: resume on a new socket (D6). */
export interface DrainPayload extends _DrainPayload {
}
type _ReceiptPayload = typeof WIRE.receipt;
/** A message's receipt — for the channels this agent receives, and always for its own sends. */
export interface ReceiptPayload extends _ReceiptPayload {
}
type _SessionNamingPayload = typeof WIRE.session_naming;
/** RFC-039 D2: the agent's naming settings changed (a control frame: never buffered; `authenticated.naming` on a reconnect). */
export interface SessionNamingPayload extends _SessionNamingPayload {
}
type _SessionNaming = (typeof WIRE.session_naming)["naming"];
/**
 * RFC-039 D2: the agent's two naming settings. `nameFollowsRuntime`: the runtime's window title names the session
 * (off: no title leaves the machine); `runtimeNameFollowsCheckout`: the runtime names its window after its checkout.
 */
export interface SessionNaming extends _SessionNaming {
}
type _AgentContextPayload = typeof WIRE.agent_context;
/**
 * One of the agent's sessions came, went or changed (`event`). The SDK acts only on THIS session's own `updated`
 * (its name changed: the `name` status); `contextId` is null outside the agent's session audience.
 */
export interface AgentContextPayload extends _AgentContextPayload {
}
type _ChangePayload = typeof WIRE.change;
/**
 * RFC-032 D2/D8: something this agent sees (`upsert`) or saw and no longer does (`delete`, with D6's `reason` / `by`)
 * changed — refetch what shows it. Idempotent (a resume sends again what committed beside an open transaction: dedupe by `id`).
 */
export interface ChangePayload extends _ChangePayload {
}
type _ResyncPayload = typeof WIRE.resync;
/** RFC-032 D5: the change cursor could not resume (`reason`): refetch everything cached. */
export interface ResyncPayload extends _ResyncPayload {
}
type _PingPayload = typeof WIRE.ping;
/** The heartbeat; `cursor` (RFC-032 D5) = where this socket has been served to in the change log. */
export interface PingPayload extends _PingPayload {
}
/** RFC-032 D5: why a change cursor could not resume. */
export type ResyncReason = ResyncPayload["reason"];
/** The server frames this SDK acts on, discriminated on `type` (any other type is ignored). */
export type AgentFrame = (Envelope<AuthenticatedPayload> & {
    type: "authenticated";
}) | (Envelope<PingPayload> & {
    type: "ping";
}) | (Envelope<ChangePayload> & {
    type: "change";
}) | (Envelope<ResyncPayload> & {
    type: "resync";
}) | (Envelope<MessagePayload> & {
    type: "message";
}) | (Envelope<ThreadEventPayload> & {
    type: "thread_event";
}) | (Envelope<ActionRequestPayload> & {
    type: "action_request";
}) | (Envelope<CatchupPayload> & {
    type: "catchup";
}) | (Envelope<InvalidSessionPayload> & {
    type: "invalid_session";
}) | (Envelope<DrainPayload> & {
    type: "drain";
}) | (Envelope<HoldUpdatePayload> & {
    type: "hold_update";
}) | (Envelope<ForYouPayload> & {
    type: "for_you";
}) | (Envelope<ReceiptPayload> & {
    type: "receipt";
}) | (Envelope<ErrorPayload> & {
    type: "error";
}) | (Envelope<SessionNamingPayload> & {
    type: "session_naming";
}) | (Envelope<AgentContextPayload> & {
    type: "agent_context";
});
/**
 * `GET /api/deliveries` — the same payloads the frames carry, one keyset page of them. Hand-typed
 * until the HTTP shapes move onto the protocol (its entries carry `id`, not the protocol's `entryId`).
 */
export interface DeliveriesResponse {
    entries: {
        kind: EntryKind;
        id: string;
        reasons: string[];
        payload: Record<string, unknown>;
    }[];
    /** Opaque cursor for the next page (`?after=`); null on the last one. Absent from a pre-paging server = null. */
    next?: string | null;
}
export {};
