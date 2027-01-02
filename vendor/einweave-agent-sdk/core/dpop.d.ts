import type { Clock } from "./clock";
import type { Signer } from "./signer";
/**
 * §3.4: lowercase scheme and host, no default port, no query or fragment. The
 * WHATWG URL parser already lowercases scheme + host and drops a default port;
 * we drop search + hash. Only http(s) — the server's normaliser refuses anything else.
 */
export declare function normalizeHtu(url: string): string;
/**
 * The API base as an ORIGIN (`scheme://host[:port]`, no trailing slash, http(s) form).
 * Bridge's server compares `htu` against `deployment.apiUrl`, which IS an origin, so an
 * apiUrl carrying a path (`https://h/bridge`), query or fragment would sign proofs no
 * server accepts — refused here with a clear message rather than as a 401 later. A
 * trailing "/" (or several) is fine.
 */
export declare function apiOrigin(apiUrl: string): string;
/**
 * WHERE AN AGENT'S REQUEST GOES: every address names the workspace it acts in, `<origin>/api/w/<workspaceId>/…`. Which one
 * is the server's word, in the token answer (`MintGrant.workspace_id`): nobody configures it, an agent has one. `path` is
 * the path inside the workspace (`/threads/<id>?…`); one that starts with `/api` is an old address, and is refused here
 * rather than answered 404 by the server.
 */
export declare function workspaceUrl(apiUrl: string, workspaceId: string, path: string): string;
/** The socket's address, in its ws(s) form: the workspace's own. */
export declare function workspaceSocketUrl(apiUrl: string, workspaceId: string): string;
/**
 * RFC-016 C16/E11: a proof's `htu` for a request to `url`: its origin and path in the http(s) form (a socket's too), with
 * no query and no fragment. Never a nonce on WS (C15): WS proofs are bound by `iat` + `jti` only.
 */
export declare function htuOf(url: string): string;
/** `ath`: base64url SHA-256 of the ASCII access token (RFC 9449 §4.2). */
export declare const accessTokenHash: (accessToken: string) => Promise<string>;
export interface ProofInput {
    htm: string;
    htu: string;
    /** Present when the proof accompanies an access token (resource + WS). */
    accessToken?: string;
    /** A server-supplied `DPoP-Nonce` (RFC 9449 §8/§9). */
    nonce?: string;
}
export declare function dpopProof(signer: Signer, clock: Clock, p: ProofInput): Promise<string>;
