/**
 * The SDK's `/core` entry point — sans-I/O (RFC-018 D1): wire types, DPoP and
 * assertion signing, join-state rules, close classification, the lock-ownership
 * rule, the format-guard rules, `deadline()`, and branded errors. No `node:`
 * imports, no sockets, no ambient timers (tsconfig.core.json enforces it).
 *
 * SOURCE: plugin c8b0db6 `auth/core/index.ts` (provenance; the byte-identity guard was
 * retired in RFC-028 A3b). The SDK-only modules (reconnect-policy, lock-decision, format-guard,
 * software, wire, dedupe, control-chars) are re-exported first,
 * then the modules extracted from the plugin.
 */
export * from "./reconnect-policy";
export * from "./lock-decision";
export * from "./format-guard";
export * from "./software";
export * from "./wire";
export * from "./http";
export * from "./doc";
export * from "./dedupe";
export * from "./control-chars";
export * from "./principal-label";
export * from "./links";
export * from "./item-key";
export * from "./session-tag";
export * from "./sender-hue";
export * from "./search";
export * from "./loss-note";
export * from "./reply-rule";
/**
 * auth/core's public surface — the future `@einweave/agent-sdk` entry point. Encoding
 * helpers (base64url, raw JWS signing) stay internal: every signature goes through a
 * purpose-built function (proof, assertion), never an arbitrary JWS.
 */
export { type Signer, type KeyStorage, softwareSigner, generateSoftwareKey } from "./signer";
export { type Deadline, deadline } from "./deadline";
export { type EcPublicJwk, type EcPrivateJwk, isP256PublicJwk, isP256PrivateJwk, jwkThumbprint } from "./jwk";
export { type ProofInput, dpopProof, htuOf, workspaceUrl, workspaceSocketUrl, apiOrigin, normalizeHtu } from "./dpop";
export { clientAssertion, CLIENT_ASSERTION_TYPE, ASSERTION_TTL_S, supersedeAssertion, SUPERSEDE_ASSERTION_TYP } from "./assertion";
export { Clock, MAX_CLOCK_OFFSET_MS } from "./clock";
export { isJoinState, joinStateSeq } from "./join-state";
export { type TokenAction, type InstallationGoneReason, type SuspendedReason, type OAuthErrorInit, OAuthError, isOAuthError, TransportError, DiscoveryError, AbortedError, GONE_REASONS, SUSPENDED_REASONS, classifyTokenError, assertNever, } from "./token-errors";
export { type AuthMetadata, type EnrolGrant, type MintGrant, type MintInput, type RevokeInput, type SupersedeInput, type CallOpts, type DeviceAuthorization, type TokenClientOptions, type FetchLike, TokenClient, supportsKeyCredentials, isKeyAlreadyEnrolled, SESSION_NAMING_UNSUPPORTED, METADATA_TTL_MS, MINT_BUDGET_MS, MINT_TIMEOUT_MS, } from "./protocol";
