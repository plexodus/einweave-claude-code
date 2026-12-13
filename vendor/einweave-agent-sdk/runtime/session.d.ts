/**
 * `Session` — one WebSocket speaking protocol v2 (RFC-018 D3, RFC-027). Everything
 * observable comes back through the `DeliveryAdapter`, `pending`, `status()` and
 * `closed()` — no MCP notifications, no stderr prose.
 *
 * Kept from v1: the auth frame's credential + `supersede`, reauth-in-band, the ONE 4001
 * re-mint re-armed per socket (`REMINT_REARM_MS`), the liveness watchdog that DETACHES
 * before `close()` (Bun 1.3 fires `close` synchronously inside it), the `SessionLock`
 * gate (D3/D4), and reconnecting via `classifyClose`/`reconnectDelay`.
 *
 * v2 (RFC-027):
 * - every server frame is an envelope; a frame with a `seq` advances `lastSeq`, which is
 *   stored per GRANT (`SeqStore`) and sent on the auth frame, so a reconnect RESUMES —
 *   the server replays what this session missed, then what its model still owes;
 * - `pong` carries the last seq actually STORED (it trims the server's buffer — never a
 *   seq a crash could lose);
 * - entries go to the `DeliveryAdapter` and wait in `pending` until the host confirms
 *   them; `ack(ids, how)` is queued while offline and flushed after each authentication;
 * - `invalid_session` (the resume could not be honoured) leaves the socket open as a
 *   fresh session: the server pushes what is owed, the client takes the next seq as its
 *   new base;
 * - after 15 minutes with no sequenced frame, `GET /api/deliveries` reconciles — a bug in
 *   the live path cannot strand an entry (Telegram's `getDifference` rule).
 *
 * v3 (RFC-028 sessions, SDK 0.7.0): every connection DECLARES its `kind` (required; the server
 * never infers one) — a `gateway` (the agent's one triage connection, held by a lease), a
 * `session` (work session) or an `observer` (read-only copies). `scope` (a work session's channels
 * for UNHELD work), `takeover: "gateway"` and `replaces` ride the auth frame of the FIRST connect only: after
 * it authenticated, a reconnect re-declares just the kind, so a scope changed since
 * (`api.sessions.setScope`) is not reverted and a takeover is never repeated by a transient close.
 * `supersede` is unchanged — this GRANT from another window — and NEVER implies a takeover.
 */
import { type AckHow, type AuthenticatedPayload, type CatchupPayload, type ChangePayload, type ClientCapability, type CloseClass, type CloseOutcome, type ConnectionKind, type ForYouPayload, type HoldUpdatePayload, type InvalidSessionPayload, type ReceiptPayload, type ReleasedThread, type ReceivedThread, type ReplacesDeclaration, type ResyncReason, type Scope, type SessionDetails, type SessionInfo, type SessionNaming, type TitleSource, type TurnState } from "../core";
import type { Runtime } from "./ports";
import type { AgentClient } from "./client";
import type { LockHolderInfo, SeqStore, SessionLock } from "./store";
import type { Api, SendBody, SendResult } from "./api";
import { AgentClientError } from "./errors";
import { Pending } from "./pending";
import type { DeliveryAdapter, Entry, Inbound } from "./delivery";
export type { Inbound } from "./delivery";
/**
 * What a `Session` needs from its credential holder — `AgentClient` is one; a consumer
 * with its own credential code (the Claude plugin until it moves onto `AgentClient`)
 * passes its own. `wsAuth` must reject with an `AgentClientError` for a credential
 * failure, or the session cannot tell a terminal one from a transient one and retries.
 */
export type SessionClient = Pick<AgentClient, "apiUrl" | "sessionKey" | "softwareId" | "softwareVersion" | "wsAuth" | "grant" | "invalidateAccess" | "sessionRevoked" | "installationRevoked" | "onAccessRotated"> & {
    readonly api: {
        readonly messages: Pick<Api["messages"], "create">;
        readonly threads: Pick<Api["threads"], "reply">;
        readonly deliveries: Pick<Api["deliveries"], "list">;
    };
};
/** The server's `receipt` frame payload. */
export type ReceiptEvent = ReceiptPayload;
export type StopKind = "superseded" | "too-old" | "revoked" | "session-in-use" | "gateway-taken-over" | "kind-not-allowed" | "conversation-replaced" | "protocol-unsupported" | "credential" | "drain";
/** Why this `Session` will never reconnect again. `close` is present for the WS-close stop
 * classes (superseded / too-old / revoked / session-in-use / gateway-taken-over / kind-not-allowed / conversation-replaced / protocol-unsupported); `credential` for a terminal
 * `AgentClient` mint failure (installation gone, refused, …). */
export interface SessionStop {
    kind: StopKind;
    close?: CloseOutcome;
    credential?: AgentClientError;
}
export type SessionStatus = {
    kind: "authenticated";
    agentId?: string;
    agentName?: string;
    handle: string | null;
    /** This session's grant id — the address others target, and the id on its sends. */
    contextId: string | null;
    /** Protocol PR D: the version the server negotiated, and what it offers on it. Absent from a server before PR D. */
    protocol?: number;
    capabilities?: string[];
    advice?: AuthenticatedPayload["client"];
    /** RFC-028: what the server stored for this connection, its scope, and the threads it holds. */
    connectionKind?: ConnectionKind;
    scope?: AuthenticatedPayload["scope"];
    /** RFC-039 D1: this session's resolved name (manual, runtime title or derived), without a tag (`sessionTag(contextId)`). */
    name?: string;
    /** Where `name` came from: `manual` (a person named it: `name` IS the manual name; adopt it), `runtime` or `derived`. */
    nameSource?: string;
    /** RFC-039 D2: the agent's naming settings, as this socket's server read them. Absent from an older server. */
    naming?: SessionNaming;
    holds?: string[];
    /** RFC-028 §11 — after `replaces`: threads handed to this session, threads released, `carry` ids not carried. */
    carried?: string[];
    /**
     * Threads this seat's previous session held and the server released: the conversation a `replaces`
     * replaced (a /clear), or — on EVERY auth of a session that follows an ended one (a window back after
     * an exit, an idle-out, a long sleep) — that predecessor's still-unheld threads.
     */
    released?: ReleasedThread[];
    /** The session `released` is about. The same id comes on every auth: tell the person once per id. */
    releasedFrom?: string;
    /** Released threads beyond the listed ones (the server caps the list). */
    releasedMore?: number;
    /**
     * Threads HANDED to this session (thread brief D3): a handover, or the gateway seat moving here. Sent on every
     * auth while the hold still stands: tell the model once per `eventId`.
     */
    received?: ReceivedThread[];
    /** Received threads beyond the listed ones (the server caps the list). */
    receivedMore?: number;
    notCarried?: string[];
} | {
    kind: "closed";
    code?: number;
    reason?: string;
    cls: CloseClass;
}
/** `credential`: the refusal that is being waited out (a `rate_limited`, `suspended` or `not_enrolled` mint) —
 * a host names it (BD-18: "workspace archived — reconnects by itself once restored"). */
 | {
    kind: "reconnecting";
    attempt: number;
    delayMs: number;
    cls: CloseClass;
    credential?: AgentClientError;
} | {
    kind: "standby";
    holder?: LockHolderInfo;
}
/** Broadcasts over the resume budget: counts per channel, never bodies (RFC-027 D5). */
 | {
    kind: "catchup";
    channels: CatchupPayload["channels"];
}
/** The resume was refused; the socket carries on as a fresh session (RFC-027 D5). */
 | {
    kind: "invalid_session";
    lost: InvalidSessionPayload["lost"];
}
/** RFC-028 D3/D8: a thread's hold changed hands (left or reached this session). Not a turn: it asks the model for nothing. */
 | {
    kind: "hold_update";
    update: HoldUpdatePayload;
}
/**
 * RFC-038 D3/D8: this session's hold on a thread moved to ANOTHER session, so the thread's work left here.
 * The SDK has already dropped it from the turn list; a host that derives the list from its own evidence
 * (touches, entries) drops that evidence too, or its next `turnThreads` would bring the thread back. Sent
 * before the `hold_update` it comes from, only for a fresh frame (never a replay), whether or not the
 * thread was listed.
 */
 | {
    kind: "turn_thread_dropped";
    threadId: string;
}
/** Addressed work that reached no socket of this agent (scope refused it everywhere): a status, not a turn. */
 | {
    kind: "for_you";
    item: ForYouPayload;
}
/** A message's receipt (✓ sent / ✓✓ seen) — always for this agent's own sends; display-only, never an entry. */
 | {
    kind: "receipt";
    receipt: ReceiptEvent;
}
/**
 * RFC-039 D2: the agent's naming settings changed while this socket is up (a manager's toggle). A reconnect says
 * them in `authenticated.naming` instead. `session.setTitle` already acts on it; a host that reads titles on its
 * own (D6) stops reading when `nameFollowsRuntime` is off.
 */
 | {
    kind: "naming";
    naming: SessionNaming;
}
/**
 * RFC-039: THIS session's resolved name changed while its socket is up — a rename, the runtime's title, a settings
 * toggle, a checkout move (the server's `agent_context` `updated` about this session). `nameSource` is where it
 * came from (`manual`, `runtime`, `derived`). Only a CHANGE: a name equal to the last one said (here or in
 * `authenticated.name`) is not repeated. A reconnect says the current name in `authenticated.name` instead.
 */
 | {
    kind: "name";
    name: string;
    nameSource?: string;
}
/**
 * RFC-032 D8: something this agent sees changed — its own access (`channel_members`, and the `channel` rows of channels
 * it is in or follows), its own `agent` / `agent_settings` / `agent_managers` / `me` rows (and those of agents it
 * manages: check `entityId`), the workspace and its settings. Refetch what shows it. A `delete` carries D6's
 * `reason` / `by`. Each change is said once per Session (a resume's resends are dropped here).
 */
 | {
    kind: "change";
    change: ChangePayload;
}
/**
 * RFC-032 D5: the change stream could not resume (`reason`) — a new grant, a restart without a stored cursor, a cursor
 * older than the log: refetch EVERYTHING cached. Said before any change that follows it.
 */
 | {
    kind: "resync";
    reason: ResyncReason;
}
/** A server `error` frame. Most precede a close (`closed` follows); the rest are only said here. */
 | {
    kind: "server_error";
    message: string;
}
/** The host stopped taking entries; this one was dropped here and stays owed by the server. */
 | {
    kind: "slow-consumer";
    droppedId: string;
} | {
    kind: "stopped";
    stop: SessionStop;
};
export interface SessionOptions {
    /**
     * RFC-028 D1: what this connection is. REQUIRED — a connection that declares none is refused
     * ("client too old"). `gateway` takes the agent's gateway lease (refused "gateway in use" while
     * another session holds it; see `takeover`); a Claude Code window is a `session` by default.
     */
    kind: ConnectionKind;
    /** RFC-028 D6: the starting scope of a work session (default: keep the grant's, `all` at first). First connect only. */
    scope?: Scope;
    /**
     * RFC-028 D2: for `kind: "gateway"`, MOVE the lease from a live gateway to this session (the old one
     * is closed "gateway taken over"). An explicit act of its own: `supersede` never implies it. First connect only.
     */
    takeover?: "gateway";
    /**
     * RFC-028 §11: this session REPLACES a conversation of the same window (a `/clear`): the server
     * hands over the replaced session's threads — those in `carry` to this session, every other hold
     * released — and moves its gateway lease. Never revokes it: `/resume` reopens it, holdless.
     * First connect only, like `scope` / `takeover`; the result is in the `authenticated` status.
     */
    replaces?: ReplacesDeclaration;
    /**
     * RFC-029 D13: a person is at this connection (their window) — a work item its session holds is
     * never flagged quiet or stuck, and its header says "in @person's session". Sent on EVERY auth
     * (unlike `scope` / `takeover`); omitted = not interactive. The Claude plugin sends `true` for
     * every kind (G3), OpenClaw `false`.
     */
    interactive?: boolean;
    /** Where entries go. Default: a `checkpoint` adapter — nothing pushed, everything waits in `pending`. */
    adapter?: DeliveryAdapter;
    /** Narrows the BROADCAST tier only (RFC-018 D8) — never the addressed tier (`isAddressed`). */
    filter?: (msg: Inbound) => boolean;
    /** Where `lastSeq` and the change cursor survive a restart. Default: memory only (a restart starts fresh, and resyncs). */
    seqStore?: SeqStore;
    /** RFC-017 D3: gates every connect attempt on actually holding it (`acquire()`). */
    lock?: SessionLock;
    /** Ask the server to take over this GRANT from a socket that holds it (also implied while `lock` is held). Never moves a gateway lease — that is `takeover`. */
    supersede?: boolean;
    /**
     * Rides every auth frame. A function is called as EACH frame is built: what changed since the last one rides the next.
     * `runtimeVersion` (RFC-039 D3) goes here: the host runtime's version (Claude Code's), a metric label. NOT
     * `sessionTitle`: it is dropped here; the title has one path, `setTitle`.
     */
    sessionInfo?: Partial<SessionInfo> | (() => Partial<SessionInfo>);
    /**
     * RFC-039 D5: what this client supports, on EVERY auth frame. A function is called as each frame is built (a
     * capability can go away: the next auth drops it). `session_title` is what lets `setTitle` send anything: the
     * server tells only a socket that declared it when the naming settings change. Omitted = none declared.
     */
    clientCapabilities?: readonly ClientCapability[] | (() => readonly ClientCapability[]);
    /** Entries waiting for the adapter beyond this many drop the oldest (default 1000). */
    bufferSize?: number;
    /** No inbound frame for this long ⇒ reconnect. Default: 3 server heartbeats, 90 s before the first. */
    livenessTimeoutMs?: number;
    /** How often a standing-by `Session` retries `acquire()` (default 30 s). */
    standbyRetryMs?: number;
    /** No sequenced frame for this long ⇒ `GET /api/deliveries` (default 15 min). */
    reconcileAfterMs?: number;
    /** `false`: build the session without a socket (a test double, or connect later with `start()`). */
    autoConnect?: boolean;
}
/** `Session.readDeliveries` options: page size (the server bounds it) and the previous page's `next`. */
export interface ReadDeliveriesOptions {
    limit?: number;
    after?: string;
}
/** One page of owed entries; `next` is null on the last. */
export interface DeliveriesPage {
    entries: Entry[];
    next: string | null;
}
export declare class Session {
    private readonly rt;
    private readonly client;
    private readonly opts;
    /** Entries delivered and not yet confirmed by the model — `confirm(ids)` acks them `model`. */
    readonly pending: Pending;
    private ws;
    private started;
    private reconnectTimer;
    private watchdogTimer;
    private standbyTimer;
    private reconcileTimer;
    private reconcileRunning;
    private reconcileQueued;
    private readonly lock;
    private reconnectAttempt;
    private lastClose;
    private authenticatedAt;
    /** The last `setDetails`: replaces the details in every later auth frame's `sessionInfo`. */
    private details;
    /** The starting `scope` / `takeover` / `replaces` are said once: until the first `authenticated`, never after. */
    private declaredOnce;
    /** RFC-039: the runtime's title as the host last set it (`setTitle`); UNSET until the first call. */
    private title;
    /** What THIS socket's server holds from us (UNSET on every new socket). */
    private titleSent;
    /** THIS socket's naming settings, from its `authenticated` / `session_naming`; null until it says (or malformed). */
    private namingNow;
    /** THIS socket's auth declared `session_title` (the server tells only such a socket when the settings change). */
    private declaredTitle;
    /** THIS socket's server offers `session_names` (it knows `title_drift`). */
    private serverNames;
    /** `reportTitleDrift`: asked for, and sent — once per Session, never again on a reconnect. */
    private drift;
    private remintedAfter4001;
    /** The CURRENT socket's own credential — updated by `sendReauth` too, so a close
     * handler's `invalidateAccess`/revoked lookups act on what this socket actually rides. */
    private sockBearer;
    private sockGrant;
    private draining;
    private stopped;
    private readonly resolveClosed;
    private readonly closedPromise;
    private myContextId;
    /** RFC-039: this session's name as last said (`authenticated.name`, then each `name`): a frame repeating it is not a change. */
    private myName;
    private agentId;
    private agentName;
    private heartbeatMs;
    /** Resume state for ONE grant: the highest seq seen, and the highest STORED. `epoch` moves
     * on every reset, so a store write still in flight from before cannot restore the old base. */
    private seq;
    private seqWrites;
    /**
     * RFC-032 D5: the change cursor for ONE grant, two of it:
     * - IN MEMORY, the newest received — sent on every auth (`""` when none: the server answers `invalid`, so the host is
     *   told to resync, never started silently). A change this process got but the host has not yet taken is still in
     *   `status()`, so resuming past it loses nothing here.
     * - STORED, only what the host has TAKEN from `status()` (`persistOnTake`): a restart resumes AT the first change the
     *   host never took, and a verdict is applied before the cursor after it is stored (protocol `changeResync`).
     */
    private change;
    /** Change ids said by this Session (bounded), so a resume's inclusive resend is not said twice. */
    private readonly changeSeen;
    /** A queued `change` / `resync` status → the cursor stored once the host takes it. */
    private readonly persistOnTake;
    /** The newest queued `change` / `resync` not yet taken: a later cursor is stored only once it is. */
    private lastChangeStatus;
    /** The newest queued `resync` not yet taken: it covers every change the buffer drops before it. */
    private queuedResync;
    private changeWrites;
    private lastSequencedAt;
    private readonly adapter;
    private readonly settled;
    private readonly ownMessageIds;
    private readonly acks;
    /** The latest turn state the host reported (`turn`). */
    private turnState;
    /** RFC-038: when `turnState` began (clock ms), so every frame carries `stateAgeMs` and a reconnect keeps it. */
    private turnSince;
    /** RFC-038: the threads the current turn serves, newest ADDED first, at most `TURN_THREADS_KEPT`. */
    private turnThreadList;
    /** RFC-038 D7: the host has made a thread-level claim, so frames carry `threads` (absent = no claim). */
    private turnClaims;
    /** The last turn frame sent on THIS socket (state, start, wire threads); null after every auth. */
    private turnSent;
    private turnScheduled;
    private acksScheduled;
    private readonly pushQueue;
    private pushing;
    private readonly statusChannel;
    private readonly unsubscribeRotation;
    private readonly unsubscribeLockLost;
    constructor(rt: Runtime, client: SessionClient, opts: SessionOptions);
    /** Begin connecting — once. Only needed with `autoConnect: false`. */
    start(): void;
    status(): AsyncIterable<SessionStatus>;
    /** This session's own identity, for `isTurnTrigger`'s echo suppression (RFC-018 D8). */
    self(): {
        contextId: string | null;
        agentId: string | undefined;
        ownMessageIds: ReadonlySet<string>;
    };
    /** The seq this session would resume from (what it has stored for its grant). */
    lastSeq(): number;
    /** Why this session stopped, once it has — `null` while still live/reconnecting. */
    stopReason(): SessionStop | null;
    closed(): Promise<SessionStop>;
    /** A channel send — a NEW root, never a reply. The server attributes it to this session's grant (its access token). */
    send(channelId: string, content: string, opts?: Omit<SendBody, "content"> & {
        title?: string;
    }): Promise<SendResult>;
    /** ALWAYS `POST /api/threads/:id/messages` (RFC-018 D8: "parentId is never sent"). */
    reply(threadId: string, content: string, opts?: Omit<SendBody, "content">): Promise<SendResult>;
    /**
     * RFC-027 D4. `model` ONLY on evidence the model has these entries — a read tool that
     * returned them (a host receipt goes through `pending.confirm`, which lands here).
     * `dismissed`: this client decided not to surface them; never ✓✓. Any of this agent's
     * ids; idempotent; queued while offline and sent after the next authentication.
     */
    ack(ids: Iterable<string>, how: AckHow): void;
    /**
     * What this session's model is doing, from the host's own lifecycle (a turn starts, waits on its person,
     * ends). Only a change is sent, coalesced with this tick's thread changes into ONE frame; the latest is sent
     * again after every authentication, so a reconnect never loses it. Every frame carries how long the state has
     * lasted (`stateAgeMs`), so the server keeps when it BEGAN across a reconnect. `idle` empties the thread list
     * (RFC-038 D2). An older server ignores the frame (counting it as unknown).
     */
    turn(state: TurnState): void;
    /**
     * RFC-038 D2: the WHOLE set of threads the current turn serves, newest first; it replaces the last one.
     * The first `TURN_THREADS_KEPT` distinct ids are kept. Ids are not validated here: the server drops (and
     * counts) one it cannot keep, and an invalid id still uses a slot. Once a host calls any thread method its
     * frames name their threads (`[]` = none); a host that never does makes no thread-level claim.
     */
    turnThreads(ids: readonly string[]): void;
    /**
     * RFC-038 D2: the current turn serves this thread too. A new id goes FIRST (newest added first; the oldest
     * falls off past `TURN_THREADS_KEPT`); one already listed stays where it is. Kept while `idle` for the next
     * turn (an OpenClaw run may add before it reports `working`); a host that must not light the next turn
     * (the Claude Code plugin, RFC-038 D3) does not add while idle.
     */
    addTurnThread(id: string): void;
    /** RFC-038 D2: the current turn no longer serves this thread (its run ended, its work moved away). */
    removeTurnThread(id: string): void;
    /** Remove without making a claim: a never-claiming host stays thread-less (D7). */
    private dropTurnThread;
    /** One frame per tick, whatever this tick changed (pure ES: the runtime purity gate forbids host APIs). */
    private scheduleTurn;
    /**
     * Send the turn frame, on an authenticated socket only (otherwise the next authentication sends it), unless
     * this socket already has the same state, start and threads. An age-only difference never sends: the
     * server dates the state from the frame that started it.
     */
    private flushTurn;
    /**
     * This session's details changed while it runs (a checkout, another worktree): the WHOLE set
     * (`repoName`, `worktreeName`, `branchName`, `headShortSha`; one left out is no longer
     * reported). Sent now when authenticated (`session_details`), and every later auth frame
     * carries it, so a reconnect never reverts it. The same set as the last call sends nothing, so
     * a caller may report after every command. An older server ignores the frame; its next auth
     * still carries the details.
     */
    setDetails(details: SessionDetails): void;
    /**
     * RFC-039 D3: the runtime's window title changed (`null` = it has none now). The ONE path for a title: it leaves
     * the machine only on a socket whose OWN server said the agent's `nameFollowsRuntime` is on (`authenticated` /
     * `session_naming`) and whose auth declared `session_title` — never on the auth frame, which is built before the
     * server has said anything, so any "on" it could use is stale (a toggle made while disconnected is never
     * buffered). Sent once per socket per title: the same title again sends nothing; after a reconnect, the current
     * title is sent once its server says on; after off → on it is sent again (the server cleared it). A frame over the
     * server's per-agent budget is dropped there, silently: the next change or reconnect brings it back.
     */
    setTitle(title: string | null, source: TitleSource): void;
    /**
     * RFC-039 D6: this client's title reader disagrees with its runtime's own value (its format moved). At most once
     * per Session, whenever it is asked; it waits for an authenticated socket whose server offers `session_names` (an
     * older one counts an unknown frame as a protocol violation). Carries no title.
     */
    reportTitleDrift(): void;
    /** RFC-039 D2: the agent's naming settings as THIS socket's server last said them; null before it has. */
    naming(): SessionNaming | null;
    private titleGateOpen;
    private flushTitle;
    private flushDrift;
    /** A new socket's naming facts: its server has said nothing yet — so its first "on" resends the title (`applyNaming`). */
    private resetSocketNaming;
    /** The naming settings this socket's server said; null for a malformed value (read as closed, never as on). */
    private applyNaming;
    /** Graceful shutdown: stop reconnecting, close the socket cleanly, resolve `closed()`. */
    drain(): Promise<void>;
    /** Protocol PR D: the version is declared at connect; the server echoes it in `authenticated.protocol`. */
    private wsUrl;
    private emitStatus;
    /**
     * RFC-032: the status buffer is full and dropped its OLDEST entry. A `change` or `resync` the host never took is a
     * loss it must hear of: a `resync` queued after it covers it (every queued entry is newer than the dropped one);
     * with none queued, one is owed now (`gap`: the host fell behind). The dropped entry's cursor is not stored: the next
     * one taken stores a newer one, and until then an older one only replays (idempotent).
     */
    private statusDropped;
    /** A `change` / `resync` status: the newest one a later cursor waits on. */
    private queueChange;
    /** The host took `s` from `status()`: the cursor that waited on it is stored now. */
    private statusTaken;
    private clearWatchdog;
    private clearReconnectTimer;
    private clearStandbyRetry;
    /**
     * THE ENTRY POINT for every connection attempt (the first, and every reconnect).
     * With a `lock`, RFC-017 D3's standby behaviour lives here: acquire → connect;
     * standby → report the holder and retry; "lost" → `onLost` already finished us.
     */
    private connectOrStandby;
    private armStandbyRetry;
    /** Point `this.seq` at `grantId`, loading what was stored for it when it is not the current one. */
    private useGrant;
    private connect;
    /** Three server heartbeats once the server named its interval; the option, or 90 s, before. */
    private livenessMs;
    private credentialFailure;
    private scheduleReconnect;
    private finish;
    private sendReauth;
    private sendJson;
    /**
     * One flush per tick, whatever this tick acked: a resume's redelivered settled entries (one socket read
     * dispatches its frames in one task — measured on Bun 1.4 and Node 24) or a page of `reconcile`, and every
     * `ack()` the host made in it, go as one frame per `how` (chunked at MAX_ACK_IDS), not one each. The
     * authentication and `drain()` still flush at once: a new socket owes its queue, a closing one must not
     * strand it.
     */
    private scheduleAcks;
    /** Send every queued ack — only on an authenticated socket; otherwise they wait for the next one. */
    private flushAcks;
    private noteSeq;
    /**
     * RFC-032 D5: hold `cursor` for this grant (null: hold none). Stored once the host has taken every `change` /
     * `resync` queued before it — at once when none waits.
     */
    private keepChangeCursor;
    /** Serialised, in take order, so an older cursor never lands after a newer one. */
    private storeChangeCursor;
    private clearReconcile;
    private armReconcile;
    /**
     * RFC-027 D5 on demand: fetch what this session still owes (`GET /api/deliveries`)
     * and deliver what is neither pending nor settled here. For a host that took an entry
     * out of `pending` after a failure it expects to pass — the timer above runs only on a
     * QUIET session. One fetch SEQUENCE at a time (it pages to the end inside one run):
     * calls made while one runs share one trailing sequence, so an id removed mid-fetch is
     * not missed. Rejects when ANY page fails (the caller picks the retry; pages already
     * delivered stay). A stopped session starts no fetch, and one that stops mid-sequence
     * delivers nothing more. `delivered` = entries newly made pending here, over all pages.
     */
    reconcile(): Promise<{
        delivered: number;
    }>;
    private runReconcile;
    private fetchOwed;
    /**
     * ONE page of what this session's model still owes (`GET /api/deliveries`), parsed
     * as the entries a host is handed — messages, work-item events and action requests, in
     * the order the server owes them. For a host with no push channel (a checkpoint host
     * answering "what did I miss?") and the way to clear an entry no push will bring back.
     *
     * Pure read: it does NOT ack, does NOT touch `pending`, and does NOT deliver. The
     * caller acks `ack(ids, "model")` for exactly the entries it handed to its model, and
     * only after the result carrying them is built — an entry acked here but lost on the
     * way is never redelivered. A walk over pages is best-effort, not a snapshot: a row
     * whose send transaction commits after the walk passed its position is missed by
     * that walk. Nothing owed is lost — a later walk, a reconcile or a push returns it;
     * ack only what you returned. Page with `next` (null = last page; `after` takes it
     * back); the server bounds `limit` (default 50, max 200). A malformed row is skipped.
     *
     * Rejects when the fetch fails, and on a STOPPED session (or one that stops
     * mid-fetch): unlike `reconcile`, whose empty result is the true "delivered nothing",
     * an empty page here would tell the caller its model owes nothing — a claim a stopped
     * session cannot back.
     */
    readDeliveries(opts?: ReadDeliveriesOptions): Promise<DeliveriesPage>;
    private onFrame;
    private handleAuthenticated;
    /**
     * One entry in. Already acked here → the ack was lost, send it again (never re-push).
     * Already pending → pushed once per process, whatever the server redelivers. A
     * broadcast the filter declines is not delivered (and not owed). Otherwise: pending,
     * then the adapter. `true` when the entry became pending here.
     */
    private deliver;
    private drainPushQueue;
    private settle;
    private rememberOwnSend;
}
