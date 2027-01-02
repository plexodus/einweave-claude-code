/**
 * `AgentClient` — the plugin's `CredentialManager` (`auth/manager.ts`), minus
 * every Claude-ism: no `notify`/`prompt`/browser loopback, no profile files, no
 * prose (`../runtime/errors.ts`'s `AgentClientError` carries a stable `code`
 * instead). What is kept, faithfully: mint under the store's lock (E5's
 * write-ahead attempt), the refresh ticker with its jitter, single-flight
 * renewal, `invalidateAccess`, `sessionRevoked`/`installationRevoked`, and the
 * enrolment grants (key / authorization code / device).
 */
import { type EnrolGrant, type DeviceAuthorization, type Signer, type EcPrivateJwk, type SessionNaming } from "../core";
import type { Runtime } from "./ports";
import type { CredentialStore, Installation } from "./store";
import { AgentClientError } from "./errors";
import { Session, type SessionOptions } from "./session";
import { type Api } from "./api";
export interface AgentClientOptions {
    apiUrl: string;
    store: CredentialStore;
    /** Override the signer reconstructed from the store's `privateJwk` — a hardware-backed
     * key, for instance. When given, the store's `privateJwk` is never read for signing
     * (only `jkt` is cross-checked, same as the software path). */
    signer?: Signer;
    /** RFC 7591 `software_id` — also this build's RFC-017 `software_id` (D4). */
    softwareId: string;
    softwareVersion: string;
    sessionKey: string;
    /** Test-only-friendly deadline overrides (`../core/protocol.ts`'s `TokenClientOptions.timeouts`). */
    timeouts?: {
        discoveryMs?: number;
        mintMs?: number;
        mintBudgetMs?: number;
    };
}
/** Hooks around an enrolment's write (a login that replaces this store's installation). */
export interface EnrolOptions {
    /**
     * The new installation is durably written (and the previous one superseded, where the server
     * can). Runs UNDER the store lock: start a reconnect here, never await a mint — a mint waits
     * for this very lock.
     */
    onWritten?: () => void | Promise<void>;
    /** The previous installation could not be revoked: it stays enrolled server-side. */
    onPreviousRevokeFailed?: (previous: Installation, err: unknown) => void;
    /**
     * Installations this enrolment had to give up but could NOT revoke — they STAY enrolled
     * server-side with no key left here: after a failed write, the new one and/or the previous
     * one; after a declined or cancelled device approval, the new one. Called before the
     * enrolment rejects; the caller tells the person where to revoke them.
     */
    onUnrevoked?: (left: Array<{
        installationId: string;
        installationName?: string;
    }>) => void;
}
/** What a logout did server-side; the store is cleared in every case. */
export interface LogoutResult {
    /** What was signed out — null when the store held nothing. */
    installation: Installation | null;
    /** `revoked`: nothing is live server-side any more (revoked now, or already gone — expired,
     * unknown, deactivated). `locked`: it had been LOCKED because a copy of the credential was used
     * (E8) — tell the person. `skipped`: nothing to revoke, or `revoke: false`. */
    revoke: "revoked" | "locked" | "skipped" | {
        failed: string;
    };
}
/**
 * What `revokeSession` found. `ended`: nothing is live under that key any more (ended now, or
 * already ended, or never minted — the server answers all three alike). `not_enrolled`: this store
 * holds no installation, so nothing of it can be live (one a NEWER build wrote is not "none": that
 * throws `refused`, as an enrolment over it does). `installation_gone`: the installation itself
 * is revoked, expired, locked or its agent deactivated — every session of it is over already; the
 * store is left as it is (the next mint meets the same refusal and clears it, as it always has).
 * `kept`: the caller's `keep` check said someone is on the key after all — nothing was sent.
 */
export type RevokeSessionResult = "ended" | "kept" | "not_enrolled" | "installation_gone";
/**
 * What `readNaming` found (RFC-039 D2). `ok`: the agent's naming settings, and the installation that read them (a
 * cache keyed by it cannot outlive a sign-in as another agent). `not_enrolled`: no installation on this store — also,
 * briefly, while a sign-in is writing one (the store drops the old installation first, and this read takes no lock);
 * nothing is sent, and the next read sees the new one.
 * `installation_gone`: revoked, expired, locked, unknown or its agent deactivated — the host drops what it cached;
 * the store is left as it is (a read writes nothing; the next mint meets the same refusal and clears it).
 * `suspended` (BD-18): refused for now (the workspace is archived), the key kept — the host keeps what it cached.
 * `unsupported`: the server does not offer the read.
 */
export type ReadNamingResult = {
    ok: true;
    installationId: string;
    naming: SessionNaming;
} | {
    ok: false;
    reason: "not_enrolled" | "installation_gone" | "suspended" | "unsupported";
};
export interface RevokeSessionOptions {
    /**
     * Asked UNDER the installation lock, right before the revoke goes out: true keeps the session
     * (`kept`, nothing sent). Every mint takes the same lock, so no mint of that key lands between
     * this answer and the revoke — a check made before the lock could be stale by then (a window
     * came back on the key, and its fresh session would be ended). Bound by the lock's budget.
     */
    keep?: () => Promise<boolean>;
}
export declare class AgentClient {
    private readonly rt;
    private readonly opts;
    readonly api: Api;
    private access;
    private inflight;
    private ticker;
    /** The "late" branch's own one-shot delayed retry (minor finding 10) — tracked
     * separately from `ticker` (the `setInterval`) so `stop()` can clear it too; without
     * this, a `setTimeout` armed just before `stop()` still fires `go()` (a mint) after
     * the caller believed the ticker was fully stopped. */
    private lateRefreshTimer;
    /** Set by `stop()`, for good: a mint in flight then lands without arming the ticker again,
     * or the dropped client would refresh its session key every hour, a session nobody uses. */
    private dropped;
    /** RFC-016 E9: a revoked session mints again only after an explicit `requestSessionReconnect()`. */
    private sessionBlocked;
    private reconnectNext;
    /** §3.3 429: no mint before this instant. */
    private mintNotBefore;
    /** BD-18: the last `suspended` refusal and when it may be asked again (its Retry-After). Until then a mint
     * answers it locally — the ticker and every `current()` stay off the network. A deadline: past it, the next
     * mint asks the server. Cleared early by `requestSessionReconnect()` and an enrolment (a logout leaves no
     * installation to mint for; the enrolment after it clears it). */
    private suspended;
    /** The last `server_too_old` refusal and when the server may be asked again; the same three things clear it. */
    private behind;
    private resourceNonce;
    /** A stop-class refusal (§3.3 P5) — nothing mints while it stands; cleared by `requestSessionReconnect()`
     * or a fresh enrolment/logout, mirroring the plugin's `stopped` gate. */
    private stopped;
    private rotateOnNextMint;
    private lastSessionId;
    private readonly rotationListeners;
    private readonly clock;
    private readonly tokens;
    private constructor();
    /** Validates `apiUrl` eagerly (the same check `workspaceUrl` would throw on later) —
     * async for symmetry with a future store/signer probe, and because every other
     * SDK-facing entry point in this package is. */
    static open(rt: Runtime, opts: AgentClientOptions): Promise<AgentClient>;
    apiUrl(): string;
    softwareId(): string;
    softwareVersion(): string;
    sessionKey(): string;
    private lockOpts;
    source(): Promise<"installation" | "none">;
    private current;
    accessToken(): Promise<string>;
    /**
     * ONE HTTP request in the agent's workspace: its address, `Authorization: DPoP …` and a fresh proof for that address
     * (§3.4, C16). `path` is the path inside the workspace (`/threads?held=1`); send to `url`, never to one built elsewhere.
     */
    httpAuth(method: string, path: string): Promise<{
        url: string;
        token: string;
        headers: {
            Authorization: string;
            DPoP: string;
        };
    }>;
    /** RFC 9449 §9: a 401 `use_dpop_nonce` challenge — the next proof carries it. */
    noteResourceNonce(nonce: string | null): void;
    /** A resource answer's `Date` (E12): proofs are judged by the server's clock. */
    observeServerDate(date: string | null): void;
    /** The socket's address, and the `auth` frame's credential: token + a proof for `GET` of that address (E11). */
    wsAuth(): Promise<{
        url: string;
        token: string;
        dpop: string;
    }>;
    private wsProof;
    /** Forget the in-memory access token (a 401, a 4001 or a 4009). Given the token that
     * failed, only that one is dropped — see the plugin's identical guard. */
    invalidateAccess(tokenUsed?: string): void;
    grant(): {
        installationId: string;
        sessionId: string;
    } | null;
    /** A fresh access token replaced the one a live `Session` authenticated with — it must
     * carry it in-band (`reauth`). Returns an unsubscribe. */
    onAccessRotated(cb: (frame: {
        token: string;
        dpop: string;
    }) => void): () => void;
    /** E9: after a session revoke, only an explicit reconnect mints again. Also clears a stop. */
    requestSessionReconnect(): void;
    refreshStop(): AgentClientError | null;
    /** Mint now. Single-flight across callers. */
    private renew;
    private renewUnderLock;
    private mintLocked;
    /** The critical section of a mint. Reads the store HERE, under the lock — never earlier. */
    private mintInside;
    private serverTooOld;
    /**
     * The store's installation must belong to THIS client's server — checked before any request carries its key.
     * Shared by the mint and the naming read.
     */
    private assertInstalledHere;
    /** §3.3's error table → an `AgentClientError`, reusing `classifyTokenError`'s vocabulary
     * (`../runtime/errors.ts`'s comment on why `code` never invents a second table). */
    private mintRefused;
    private toClientError;
    private toAccess;
    /** One wall-clock check every tick — a process that slept past the refresh point wakes
     * with a stale timer, but `rt.clock.now()` is right (real time) or advances explicitly
     * (a fake clock in a test), same argument as the plugin's `armTicker`. */
    private armTicker;
    /** 4008 "session revoked": this session is over until an explicit reconnect (E9). */
    sessionRevoked(sessionId: string | null): void;
    /** 4008 "installation revoked"/"installation locked" for the installation a socket
     * authenticated with. `"switched"` when the store now holds a DIFFERENT installation
     * (a re-enrolment elsewhere superseded the old one) — nothing is deleted then. */
    installationRevoked(revokedId: string | null): Promise<"switched" | "deleted" | "absent">;
    /**
     * RFC-016 §3.2 key-credential enrolment (an enrolment key exchanged once) — ONLY when this
     * store holds no installation; `null` (nothing spent) when it already does. Discovery,
     * the exchange, the C6 fresh-key retry and the write all run under ONE hold of the
     * installation lock, re-checked inside it: of several processes starting together (a
     * headless machine's windows), exactly one spends the key; the rest find its result. An
     * existing installation is never revoked from here — that is a login's job.
     */
    enrolWithKey(enrolmentKey: string, installationName: string, opts?: EnrolOptions): Promise<EnrolGrant | null>;
    /** RFC-016 §3.2 authorization-code enrolment (a browser/PKCE flow) — the loopback
     * listener and the browser launch are the CALLER's (Claude-ism / OpenClaw-ism); this
     * only exchanges the code the caller already collected. */
    enrolWithAuthorizationCode(p: {
        code: string;
        verifier: string;
        redirectUri: string;
    }, installationName: string, opts?: EnrolOptions & {
        /** The key whose thumbprint the caller put in the authorize URL (`dpop_jkt`): the code
         * is bound to it (C7), so exchanging it with any other key burns the code. Default:
         * a fresh key (only for a flow that sent no `dpop_jkt`). */
        key?: {
            privateJwk: EcPrivateJwk;
            signer: Signer;
        };
    }): Promise<EnrolGrant>;
    /** RFC 8628 device-code enrolment. Returns the code to show the person and a `complete()`
     * that polls to approval (or expiry/cancel) and, on success, writes the store — the SDK
     * equivalent of the plugin's `startDevice`, minus the terminal prompt. */
    deviceAuthorization(installationName: string, opts?: EnrolOptions & {
        /** Asked with the approved grant (which agent, which workspace) BEFORE anything is
         * written: false → the new installation is revoked and `complete()` rejects `declined`.
         * The person, not the model, decides whether this machine binds to that agent. */
        confirm?: (grant: EnrolGrant) => Promise<boolean>;
    }): Promise<{
        auth: DeviceAuthorization;
        complete: (opts?: {
            signal?: AbortSignal;
        }) => Promise<EnrolGrant>;
    }>;
    /** RFC-017 D8: a newer build's installation can never be replaced from here — refuse BEFORE
     * the person approves anything or a code is spent (the write would refuse only after). */
    private refuseOverNewer;
    private discoverOrRefuse;
    /**
     * M3, mirroring the plugin's `completeLogin` choreography (`auth/manager.ts`): under
     * the SAME installation lock as the write — re-check-then-write, never earlier — read
     * whatever installation is CURRENTLY on this store (there may be none), write the new
     * one (`fileStore.write()` itself refuses over a newer-format installation and clears
     * the OLD installation.json first, so a crash never mixes an old install record with a
     * new key — see node/store.ts), and only AFTER that succeeds revoke the previous
     * installation server-side (best-effort — a failed revoke never undoes a successful
     * enrolment). A write that throws (disk full, EACCES) means NEITHER installation is
     * usable from this store: abandon the brand-new one server-side too (it is live in
     * Bridge but has no home on disk) before propagating the error — the plugin's
     * `abandonEnrolment`. Also closes minor finding 9: two concurrent enrolments against
     * ONE store both funnel their disk write through this SAME lock, so whichever writes
     * second reads the first's fresh installation as `old` and revokes IT — neither is
     * ever silently orphaned (live server-side, unreachable on disk).
     */
    private writeEnrolment;
    private writeEnrolmentLocked;
    /** `abandonEnrolment`: a grant that never made it to disk — revoke it server-side so it
     * is not left live in Bridge with no local key to use it from. Best-effort; the caller
     * swallows. */
    private revokeGrant;
    /** Revoke a PREVIOUS installation this store held — discovers against ITS OWN `apiUrl`
     * (it may differ from `this.opts.apiUrl`, the same as the plugin's `revokeStored`).
     * Always a fresh `softwareSigner` from `record.privateJwk`: every installation THIS SDK
     * enrols is a software key (`generateSoftwareKey()`), so `this.opts.signer` (an override
     * for the CURRENT installation only) is never the right key for a DIFFERENT, previous
     * one. Best-effort; the caller swallows. */
    private revokeRecord;
    /** Sign this store out. The revoke (§3.5, verified not advanced) is best-effort — the
     * store is cleared either way, matching the plugin's "logout always works locally". */
    logout(opts?: {
        revoke?: boolean;
    }): Promise<LogoutResult>;
    /**
     * End ONE session of this installation server-side (§3.5, scope `session`): its grant ends
     * `client_revoked`, its threads are released, its sockets close. For a window that has CLOSED
     * (the Claude Code plugin's SessionEnd): the caller names the key it means — this client's own
     * `sessionKey` is never implied. A later mint of the same key is a NEW session that follows the
     * ended one (it keeps its label and scope, and is told which threads were released).
     *
     * Under the installation lock, reading the join state THERE: the revoke presents it, verified
     * not advanced, and a stale one would LOCK the installation (E8). Idempotent: an unknown or
     * already-ended key answers `ended` too. Nothing of this client changes — no stop, no reconnect
     * gate (that is `sessionRevoked`, for a revoke this client's own socket was told of): the caller
     * is not that session's connection. `opts.keep`: the caller's last word, under the lock.
     */
    revokeSession(sessionKey: string, opts?: RevokeSessionOptions): Promise<RevokeSessionResult>;
    /**
     * RFC-039 D2: the agent's naming settings, read by this store's installation with POSSESSION ONLY (its key signs an
     * assertion and a proof; no join state, no token, no grant). For a host with no socket (a hook, a fresh launch).
     *
     * NO installation lock: the read presents no join state, so it can neither race a mint nor lock the installation,
     * and ten windows reading at once never queue behind one minting. The store is therefore read UNLOCKED, and a file
     * store's read is three files, not one (a sign-in rewrites them in turn): a record whose key is not its
     * installation's, or none, is read once more before it is believed. A refusal of an installation the store has
     * since REPLACED (a sign-in that superseded it while this read was in flight) is retried once with the new one.
     *
     * Side-effect free: it never clears the store, latches a stop, or delays a mint (a 429 here is this read's own
     * budget). Throws `AgentClientError` for what a retry may fix (`network`, `rate_limited` + `retryAfterS`, `clock`,
     * `aborted`) and for what it cannot (`refused`, `server_mismatch`, `update_required`, `too_old`).
     */
    readNaming(opts?: {
        signal?: AbortSignal;
    }): Promise<ReadNamingResult>;
    /** The store's record and its key, read unlocked: a record whose key is not its installation's, or none, is read once more. */
    private readKeyed;
    /** One `Session` (one WebSocket) authenticated as this client. `opts.kind` is required (RFC-028 D1). */
    session(opts: SessionOptions): Session;
    /** Stop the refresh ticker, for good — call once before dropping this client. A mint still
     * in flight completes but arms nothing; an explicit call (`accessToken`, a Session) still mints. */
    stop(): void;
}
