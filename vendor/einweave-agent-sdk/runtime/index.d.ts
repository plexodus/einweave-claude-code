/**
 * `@einweave/agent-sdk`'s default entry point (RFC-018 D1/D3/S1.3): the runtime on
 * Web globals, `AgentClient` (identity + tokens + the HTTP `api`) and `Session`
 * (one WebSocket), plus `isTurnTrigger` (D8) and the persistence ports an
 * embedder or a test implements. `src/index.ts` re-exports this file verbatim.
 */
export { createRuntime } from "./runtime";
export type { Runtime, RuntimePorts, RuntimeIdentity, Timer, TimerHandle, WallClock, RandomFn, WebSocketLike, WebSocketCtor, FetchLike } from "./ports";
export { WS_READY_STATE } from "./ports";
export { AgentClient, type AgentClientOptions, type EnrolOptions, type LogoutResult, type RevokeSessionResult, type RevokeSessionOptions, type ReadNamingResult } from "./client";
export { AgentClientError, isAgentClientError, isTerminalCredentialError, type AgentClientErrorCode, type AgentClientErrorInit } from "./errors";
export { type Api, ApiRequestError, isApiRequestError, type ChannelSummary, type MyChannel, type MyWorkspace, type ItemKeysResult, type ResolvedItemKey, type ResolvedThreadRef, type SearchApi, type SearchQueryParams, type SearchQueryEcho, type SearchChannelRef, type SearchPrincipalRef, type SearchResponse, type SearchThreadRow, type SearchMessageRow, type SearchJumpResponse, type SearchRefusal, type NewestMessage, type ChannelWaitingCounts, type ChannelThreadCounts, type ChannelThreadList, type ChannelThreadRow, type MarkReadResult, type ReadOutcome, type MessageEnvelope, type MessageLocation, type ReplyElsewhere, type MessageRefPreview, type SendBody, type SendResult, type ThreadSummary, type ThreadHold, type ThreadRow, type ThreadRowThread, type HeldThread, type HeldResult, type TakeableThread, type TakeableResult, type HoldHolder, type ThreadResult, type ThreadRead, type ThreadPageQuery, type ThreadMessageRow, type ThreadReadMark, type ThreadBrief, type AgentSummary, type ContextSummary, type AgentSession, type AgentSessionDetails, type AgentSessions, type PresencePrincipal, type PresenceList, type ThreadKind, type ConversationKind, type WorkKind, type WorkStatus, type ResolvedReason, type LinkType, type LinkRelation, type AttentionState, type WorkFix, type CreateItemBody, type CreateItemResult, type SimilarThread, type WorkEditBody, type ResolveBody, type ReopenBody, type TriageBody, type ActivityBody, type WorkPrincipal, type WorkThreadRef, type WorkHeaderPrincipal, type WorkItemFrame, type WorkReaderMay, type ThreadReadWork, type WorkLink, type AddLinkBody, type WorkChildren, type WorkListQuery, type WorkQueryEchoFilter, type WorkListItem, type WorkListResult, type WorkSchema, type WorkFieldTemplate, } from "./api";
/** S15: name a `WorkPrincipal` by the server's rule (`@handle` → name → "a removed agent/person"); `self` → "you". */
export { principalLabel, type LabelledPrincipal } from "../core/principal-label";
/** RFC-039: a session's short tag (`#0c1d`), the server's rule; compose `name · #tag` with it, never slice an id. */
export { sessionTag } from "../core/session-tag";
/** A sender's hue index (0 cyan, 1 pink, 2 lime, 3 peach), the rule the web colours senders by; paint it from your own palette. */
export { senderHueIndex, SENDER_HUE_COUNT, type SenderHueIndex } from "../core/sender-hue";
export { tellsLoss, lossNote, type LossNoteContext } from "../core/loss-note";
export { replyRule, type ReplyRuleContext } from "../core/reply-rule";
export { Session, type DeliveriesPage, type ReadDeliveriesOptions, type ReceiptEvent, type SessionClient, type SessionOptions, type SessionStatus, type SessionStop, type StopKind } from "./session";
export { queueAdapter, type DeliveryAdapter, type Entry, type Inbound } from "./delivery";
export { renderEntry, renderForYou, referencedIds, type EntryView, type RenderedEntry } from "./render-entry";
export { Pending, type PendingEntry, type PendingOptions } from "./pending";
export { isTurnTrigger, type TurnSelf } from "./turn-trigger";
export { memoryCredentialStore, memorySeqStore, memorySessionLock, type CredentialStore, type CredentialRecord, type Installation, type SeqStore, type SessionLock, type LockHolderInfo, } from "./store";
export { type DeviceOutcome } from "./device";
