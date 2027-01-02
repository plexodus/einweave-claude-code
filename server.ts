#!/usr/bin/env bun
/**
 * Bridge channel for Claude Code.
 *
 * MCP server that connects to a Bridge instance via WebSocket,
 * forwards inbound messages to Claude Code, and exposes tools
 * for sending messages, listing channels, and listing agents.
 *
 * Config lives in ~/.einweave/.env (EINWEAVE_STATE_DIR overrides; 0.30.0 moved it
 * from ~/.claude/channels/bridge once, see state-dir.ts):
 *   EINWEAVE_API_URL=https://bridge-api.example.com
 *   EINWEAVE_CHANNELS=general,dev (optional, empty = all)
 * Credentials come from /einweave:login (RFC-016): a per-machine P-256 key and
 * join state in <state>/{key.json,state,installation.json} (or
 * <state>/profiles/<EINWEAVE_PROFILE>/). Every Claude session mints its own 1 h
 * DPoP-bound access token from them; every HTTP request and WS auth/reauth
 * frame carries a fresh DPoP proof.
 */

import { UPDATE_HOWTO } from "./update-howto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pkg from "./package.json" with { type: "json" };

/**
 * Single source of truth for the version reported over MCP.
 *
 * TEST-ONLY override: EINWEAVE_TEST=1 and a well-formed EINWEAVE_TEST_PLUGIN_VERSION let a
 * process built from THIS SAME codebase claim an older version — RFC-017 D3's
 * version-aware takeover needs two live processes on genuinely different versions, and
 * spinning up a second checkout for every test is not that. A stray variable in a real
 * environment can never change what a production build reports (same shape as
 * `testKnob`, just not numeric).
 */
const PLUGIN_VERSION: string =
  (process.env.EINWEAVE_TEST === "1" && process.env.EINWEAVE_TEST_PLUGIN_VERSION && /^\d+\.\d+\.\d+$/.test(process.env.EINWEAVE_TEST_PLUGIN_VERSION)
    ? process.env.EINWEAVE_TEST_PLUGIN_VERSION
    : undefined) ?? pkg.version;
/** RFC-017 D2/D3: this process's own "since", stamped once at the top of the module (not
 * re-read from the clock at whatever later moment happens to write it) — the session
 * lock record's `startedAt` (P3) reuses it, the same identity proc-registry.ts's own
 * `writeProc` stamps for `procs/<pid>.json` at the very same moment, a few lines apart. */
const PROCESS_STARTED_AT = new Date().toISOString();
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, mkdirSync, chmodSync } from "fs";
import { homedir, hostname, tmpdir } from "os";
import { dirname, join } from "path";
import { createManualNameSetting } from "./session-settings";
import { readChoices, writeChoices, touchChoices, sweepConversations, removeOldChoices, type Choices, type ConnectKind } from "./conversation-store";
import { describeClose, type CloseClass, type HolderIdentity } from "./reconnect-policy";
import { writeProc, removeProc, updateProcState, patchProc, listProcs, newerProcOn, type ProcInfo } from "./proc-registry";
import { readOrphanedAt, decideStaleNotice, staleNoticeText, findInstalledVersion, INITIAL_STALE_WATCH_STATE, type StaleWatchState } from "./stale-watcher";
import { resolveProfile, profileLabel } from "./auth/profile";
import { SignIn, describeCredential, resumedMessage, suspendedMessage, waitFor } from "./auth/login";
import { PLUGIN_CLIENT_ID } from "./auth/client-id";
import { Session, createRuntime, isApiRequestError, lossNote, referencedIds, tellsLoss, type Api, type MyWorkspace, type SearchResponse, type SearchThreadRow, type SearchMessageRow, type ReadOutcome, type ThreadReadMark, type DeliveryAdapter, type Entry, type PendingEntry, type ThreadBrief, type SessionStatus, type SessionStop, type MessageRefPreview } from "./vendor/einweave-agent-sdk/index.js";
import { deadline, snippetParts, type SnippetPart, type ReceivedThread, type ReleasedThread } from "./vendor/einweave-agent-sdk/core/index.js";
import { sessionLock, fileSeqStore, type SessionLockHandle, type LockRecord } from "./vendor/einweave-agent-sdk/node.js";
import { createHolds } from "./holds";
import { channelRef } from "./quoted";
import { readPendingReplace, writePendingReplace, clearPendingReplace } from "./replace-store";
import { clearNote, holdsNote, receivedNote, releasedNote } from "./clear-note";
import { wasTold, markTold } from "./released-store";
import type { HookInfo, SessionSource } from "./delivery/ctl-protocol";
import { acceptTranscript, openTranscript } from "./delivery/transcript-path";
import { TitleReader } from "./claude-title";
import { TitleTracker } from "./title-tracker";
import { channelAdapter, render, shouldDismiss } from "./link/adapter";
import { briefGate } from "./link/brief-gate";
import { renderBrief } from "./brief-view";
import { planReplyTo, referenceFields } from "./reply-to";
import { REPLY_TYPES, replyTypeRefusal } from "./reply-types";
import { INSTRUCTIONS } from "./instructions";
import type { WorkspaceLinks } from "./vendor/einweave-agent-sdk/core/index.js";
import { MissedTracker } from "./delivery/missed";
import { forYouBox } from "./delivery/for-you";
import { buildUiState, mergeRefresh, toHeld, toWaiting, UiWatch, UI_WAITING_LIMIT, UI_WAITING_PAGE, UI_WAITING_PAGES, type HeldInfo, type UiGateway, type UiSession, type UiWaiting } from "./ui/ui-state";
import { sweepCtlDirs, removeLegacyCtlDir, type CtlServerOptions } from "./delivery/ctl-server";
import { CtlManager } from "./delivery/ctl-manager";
import { ctlSocketPath, modSocketPath } from "./delivery/ctl-path";
import { openModServer, ModHttpError, type ModRoutes } from "./ui/mod-server";
import { legacyEnvProblem } from "./legacy-env";
import { ReturnedAcks } from "./delivery/returned-acks";
import type { NoticeEntry } from "./delivery/notice";
import { deliveryState } from "./delivery/state";
import { localIso } from "./local-time";
import { sanitizeChannelParams, stripControlChars } from "./control-chars";
import { prepareDoc } from "./doc-view";
import { procStartOf, procStartMatches } from "./proc-start";
import { readLocal, localUi, localForModel, gitBranch, type LocalUi } from "./local-sessions";
import { readSees, writeSees, seesLocal, sweepSees, writeHidden, readHidden, type WindowId } from "./local-share";
import { asScope, MAX_SCOPE_CHANNELS, readScopeDefault, scopeDefaultFile, writeScopeDefault, type StoredScope } from "./scope-default";
import { resolveStateDir, migrateLegacyState, sweepMigrationTemps } from "./state-dir";
import { WORK_TOOLS, callWorkTool, labelOf, openedThread, opensWork, type WorkDeps } from "./work-tools";
import { listAnswer, refuseWithTakeable, similarAnswer, threadListAsk, THREADS_PAGE_MAX } from "./thread-list";
import { queryRefusalError, queryRefusalText } from "./query-refusal";
import { resolveOptionalThreadArg, resolveThreadArg, THREAD_REF_DOC, type ResolveRef } from "./thread-ref";
import { sendMessage, isSendRefusal } from "./send-refusals";
import { TurnList } from "./turn/list";
import { parseTurnPost } from "./turn/post";
import { TOOL_TURN } from "./turn/tools";
import { agentNames, seenLine } from "./receipt-line";
import { isUnread, type ReadState } from "./read-state";
import { changeMoves, Reloader, takesStatus, type Change } from "./access-sync";
import { quoteName, sessionNameOf } from "./session-name";
import { CheckoutSource, checkoutDetails } from "./checkout";
import { currentInstallationId, currentWorkspaceId, deleteNamingCache, readNamingCache, writeNamingCache, type Naming } from "./naming-cache";
import { decide as decideWindowName, followerEmitted, inherit as inheritWindowName, readState as readWindowName, sweepStates as sweepWindowNames, writeState as writeWindowName } from "./window-name";

/** Text someone else wrote, for the pane: control characters stripped (control-chars.ts); null stays null. */
function cleanOrNull(v: unknown): string | null {
  return v == null ? null : stripControlChars(String(v));
}

/** ui_thread shows this many replies, the NEWEST: the pane is a glance, the web app the full read. */
const UI_THREAD_LIMIT = 100;
// Claude Code refuses a tool result over MAX_MCP_OUTPUT_TOKENS (25,000 by default, by its own estimate,
// and a server flag can lower it): a thread page of 88,741 chars came back as an error (2026-11-03). The
// pane's page keeps under this many chars of JSON, newest replies first; what does not fit is older.
const UI_THREAD_BUDGET = 40_000;

// ── Config ──────────────────────────────────────────────────────────────────

const DEFAULT_STATE_DIR = resolveStateDir({});
const STATE_DIR = resolveStateDir();

// The one-time move from ~/.claude/channels/bridge (state-dir.ts). Only for the
// default location: an explicit EINWEAVE_STATE_DIR (tests, a second setup) must
// never be filled from this user's real old profile. Before the .env load below,
// which reads the moved file.
if (!process.env.EINWEAVE_STATE_DIR) {
  const moved = migrateLegacyState(STATE_DIR);
  if (moved.kind === "migrated") {
    process.stderr.write(`einweave channel: moved ${moved.profiles} credential profile(s)${moved.env ? " and .env" : ""} to ${STATE_DIR}\n`);
  } else if (moved.kind === "failed") {
    process.stderr.write(`einweave channel: could not move the old state to ${STATE_DIR} (${moved.error}); sign in again with /einweave:login\n`);
  }
}
const ENV_FILE = join(STATE_DIR, ".env");

// Captured from the *real* environment, before the .env load below folds
// ENV_FILE into process.env. ENV_FILE is machine-global: a single
// EINWEAVE_SESSION_KEY line in it would silently collapse every session on this
// box into one shared Bridge context. Only a per-process env var may override.
const SESSION_KEY_OVERRIDE = (process.env.EINWEAVE_SESSION_KEY ?? "").trim();

// Same real-env-before-.env rule as SESSION_KEY_OVERRIDE: ENV_FILE is
// machine-global, so a name there would name every session on the box the
// same. Only a per-launch env var may set it.
//
// A launch-time change (session-settings.ts): it rides the first auth frame, after which the
// manual name the server stores is the manual name (RFC-028 D6, RFC-039 D1).
const SESSION_NAME_OVERRIDE = (process.env.EINWEAVE_SESSION_NAME ?? "").trim();

// Same real-env-before-.env rule: the profile picks WHICH agent this session is,
// so it comes from the session's own environment (per project via
// .claude/settings.local.json), never from the machine-global .env.
// A leftover BRIDGE_PROFILE (or any pre-0.30 BRIDGE_ variable) would be silently ignored and
// the session would connect as the DEFAULT agent: refuse instead (legacy-env.ts). Same
// real-env-before-.env capture, and it travels as a profile error so every surface that
// reports one (status `problem`, tool errors, login/logout) reports this.
const LEGACY_ENV_PROBLEM = legacyEnvProblem(process.env);
const PROFILE = LEGACY_ENV_PROBLEM ? { error: LEGACY_ENV_PROBLEM } : resolveProfile(STATE_DIR, process.env.EINWEAVE_PROFILE);
const PROFILE_LABEL = "error" in PROFILE ? "(invalid)" : profileLabel(PROFILE);

// RFC-028 D6: the server stores the manual name; this window adopts it on each auth and sends one
// only as a change (session-settings.ts). A new one per conversation (rekeyTo).
let manualName = createManualNameSetting(SESSION_NAME_OVERRIDE);
/** RFC-039 D8: this session's resolved name as its server last said it (`authenticated.name`); null = not said. */
let sessionName: string | null = null;

// Master switch for the startup connect (Task 3, connect-on-demand):
// persisted per-session intent (conversation-store.ts) wins, else EINWEAVE_AUTOCONNECT.
// Resolved once SESSION_KEY is (see bottom of file); the `connect`/`disconnect`
// tools update it in place.
let wantConnected = false;

// RFC-028 D1: what this window declares on every auth frame -- a work `session` unless a
// person made it the agent's `gateway` (/einweave:connect gateway, or EINWEAVE_CONNECTION_KIND
// at launch). Persisted per session key (conversation-store.ts), so a restart and a re-key keep it.
// The server never infers a kind; it is stored on the grant.
let connectionKind: ConnectKind = "session";
// What the server said it stored for this socket (the `authenticated` frame) -- `status` shows it.
let serverScope: { mode: string; channelIds: string[] } | null = null;
let serverHolds: string[] = [];
// RFC-028 §11: the Session whose first connect declared `replaces` (its first `authenticated` answers it).
let replaceSentBy: Session | null = null;
// A SessionStart hook waiting for that answer, to hand the note to the conversation itself.
let noteWaiter: { key: string; resolve: (note: string | null) => void } | null = null;

// Set by `connect`/`disconnect` before they touch anything SESSION_KEY-keyed.
// Tools are answerable before SESSION_KEY (and the wantConnected it is read
// against) resolve — up to SESSION_MAP_WAIT_MS (see resolveSessionKey below).
// A connect/disconnect issued in that window must not have its intent
// silently overwritten once startup's own resolution runs; the startup
// assignment at the bottom of this file only fires while this is still
// false.
let intentExplicitlySet = false;
// The same for the kind: a `connect` that names one before SESSION_KEY resolves.
let kindExplicitlySet = false;
// Did the kind in effect come from a RECORD (a kind this window declared, or a demotion)? Only a declared kind is
// remembered per key; the environment and the default are not.
let kindFromRecord = false;

// Shared awaitable for SESSION_KEY resolution, assigned once (near the bottom
// of this file) right after mcp.connect(). Both the startup sequence AND the
// `connect`/`disconnect` handlers await this exact promise before reading or
// writing anything keyed by SESSION_KEY, so a tool call in the pre-settle
// window persists under the REAL resolved key instead of FALLBACK_SESSION_KEY.
let sessionKeyReady: Promise<{ key: string; source: string }> | null = null;

// Load .env (real env wins)
try {
  chmodSync(ENV_FILE, 0o600);
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {}

const ENV_API_URL = (process.env.EINWEAVE_API_URL ?? "").replace(/\/+$/, "");
// RFC-028 D6: EINWEAVE_CHANNELS is the STARTING scope of a work session -- the channels whose unheld
// work the server pushes it. The client no longer filters anything itself; the server never sends
// what the scope excludes, so nothing is thrown away here and nothing is left owed-but-unseen.
const STARTING_SCOPE_CHANNELS = (process.env.EINWEAVE_CHANNELS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// The credential manager is built once SESSION_KEY exists (below); an
// unconfigured install must still stay alive: the MCP host treats a server that
// exits as a failure and does not respawn it, so tools/list must keep answering
// with working tools + guidance. The startup connect is guarded on
// creds.configError().

// ── Session info ────────────────────────────────────────────────────────────
// Sent with WS auth so the server registers a per-session context (used for
// context-level message addressing). Repo/branch come from CLAUDE_PROJECT_DIR;
// the MCP server's own cwd is the plugin install dir, not the user's project.

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR ?? "";

// Stable for the lifetime of this plugin process — used when no session id is
// available at all (e.g. older Claude Code versions)
const FALLBACK_SESSION_KEY = crypto.randomUUID();
/** This process, in the UI snapshot: a mod that sees another one knows the server restarted (RFC-038 D3: resend its turn). */
const SERVER_BOOT: string = crypto.randomUUID();

// Session key: the Bridge server reuses it as the context ID, so anything that
// changes it mints a new context and orphans messages targeted at the old one.
// Regex must match the server's SESSION_KEY_REGEX (packages/api/src/ws.ts).
// Also keys the on-disk cursor.
//
// This process's CLAUDE_CODE_SESSION_ID is per *launch*: it changes on every
// `claude --continue`, so using it alone means a resumed conversation silently
// loses its context. The plugin's SessionStart hook (hooks/session-map.ts) runs
// where CLAUDE_CODE_SESSION_ID is the *stable* conversation id and publishes it
// under the one identifier both processes share: CLAUDE_CODE_SSE_PORT.
//
// Not process.ppid, and not CLAUDE_PID. .mcp.json runs `bun run … start`, and
// that script is `bun install && bun server.ts` — the `&&` forces a spawn, so a
// wrapper process always sits between Claude Code and this one:
//   claude (CLAUDE_PID) → bun run … start → bun server.ts   ← us
// process.ppid is the wrapper, never Claude's pid, and this process's
// environment has no CLAUDE_PID at all — only CLAUDE_CODE_SSE_PORT, which the
// hook also sees.
const SESSION_KEY_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

// The correlation key, on both sides. Numeric-only, so it can never escape the
// mapping directory. Ports are reused across sessions — see readSessionMapping.
const SESSION_MAP_KEY = (process.env.CLAUDE_CODE_SSE_PORT ?? "").trim();

// Both directories the hook could have chosen, most specific first: the hook
// may not inherit CLAUDE_PLUGIN_DATA even though this process does, and a
// mapping written where nothing looks for it is a mapping that doesn't exist.
// Must stay in step with MAP_DIR in hooks/session-map.ts.
const SESSION_MAP_DIRS = [
  ...(process.env.CLAUDE_PLUGIN_DATA ? [process.env.CLAUDE_PLUGIN_DATA] : []),
  DEFAULT_STATE_DIR,
].map((dir) => join(dir, "sessions"));

// The hook and this process are started concurrently in unspecified order, so
// a missing mapping is not yet an answer. Bounded hard: a plugin that waits on
// a hook that isn't installed must still come up. The test suite runs without the
// hook, so every spawned plugin paid the full 3 s (2026-10-25: ~75% of a 20-min
// suite); test/preload.ts sets 0, and tests of the wait itself set it back.
const SESSION_MAP_WAIT_MS = testKnob("EINWEAVE_TEST_SESSION_MAP_WAIT_MS", (n) => Number.isInteger(n) && n >= 0) ?? 3000;
const SESSION_MAP_POLL_MS = 100;
// A hook later than SESSION_MAP_WAIT_MS (a loaded machine) still names this process's Claude pid:
// keep looking this long (watchForClaudePid). 0 = not at all; test/preload.ts sets it, like the wait.
const CLAUDE_PID_LATE_MS = testKnob("EINWEAVE_TEST_CLAUDE_PID_LATE_MS", (n) => Number.isInteger(n) && n >= 0) ?? 60_000;
const CLAUDE_PID_LATE_POLL_MS = 1000;


/** The controlling terminal of a live pid (D2: `ps -o tty= -p <claudePid>`). "" if unknown. */
function ttyOf(pid: number): string {
  try {
    const r = Bun.spawnSync(["ps", "-o", "tty=", "-p", String(pid)]);
    return r.success ? new TextDecoder().decode(r.stdout).trim() : "";
  } catch {
    return "";
  }
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else — alive.
    return (err as any)?.code === "EPERM";
  }
}

/**
 * The pid of the Claude Code CLI that owns this MCP server, found by walking
 * our own process ancestry.
 *
 * The header above is right that `process.ppid` is the `bun run` wrapper — and
 * it stops one level too early. Measured 2026-07-29:
 *
 *   bun server.ts(55353) -> bun run(55346) -> claude(55250) == CLAUDE_PID
 *
 * We do not identify "the claude process" by name, which would be brittle.
 * Instead every ancestor is probed against the mapping directory and the FIRST
 * hit wins. First-hit is load-bearing, not a shortcut: a nested session's chain
 * contains its own CLI *and* the outer one (verified: 72712 then 55250), and
 * the nearest is always the right one.
 *
 * Costs one `ps` per level, bounded. Returns null where `ps` does not exist
 * (Windows) — the caller then falls back rather than pretending.
 */
/** One `ps` step: `ran` false when `ps` itself failed (none here, or a spawn failure); `ppid` null at the top. */
function parentPid(pid: number): { ran: boolean; ppid: number | null } {
  try {
    const r = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]);
    if (!r.success) return { ran: false, ppid: null };
    const n = Number(new TextDecoder().decode(r.stdout).trim());
    return { ran: true, ppid: Number.isSafeInteger(n) && n > 1 ? n : null };
  } catch {
    return { ran: false, ppid: null };
  }
}

const ANCESTRY_MAX_DEPTH = 8;
const ANCESTRY_ATTEMPTS = 3;
/**
 * This process and its ancestors, nearest first; null where `ps` cannot run. Walked once: an
 * ancestor's pid does not change while it lives, so the late-pid poll reads files and spawns
 * nothing. A walk a failed `ps` cut short is tried again -- a spawn can fail under load -- since
 * one failure would otherwise turn the sse key back on for the window's life.
 */
const ANCESTORS: number[] | null = (() => {
  for (let attempt = 0; attempt < ANCESTRY_ATTEMPTS; attempt++) {
    const chain = [process.pid];
    let ran = true;
    while (chain.length < ANCESTRY_MAX_DEPTH) {
      const step = parentPid(chain[chain.length - 1]!);
      if (!step.ran) {
        ran = false;
        break;
      }
      if (step.ppid === null) break;
      chain.push(step.ppid);
    }
    if (ran) return chain;
  }
  return null;
})();
/** `ps` answers here, so the pid key can be found: the sse key must not be used (resolveSessionKey). */
const ANCESTRY_WORKS = ANCESTORS !== null;

/** RFC-017 D2: this process's own identity fields, shared by the proc registry write
 * below AND the session lock record (P3) — computed once (the ancestry walk costs a
 * few `ps` calls) rather than duplicated at each call site. */
interface MyIdentity {
  claudePid: number | null;
  tty: string;
  termProgram: string;
  cwd: string;
}
// A null pid cached here once stuck for the window's life (no ctl socket, 2026-10-31): watchForClaudePid
// replaces it when the hook's pid map turns up late.
let myIdentityCache: MyIdentity | null = null;
function identityOf(claudePid: number | null): MyIdentity {
  return {
    claudePid,
    tty: claudePid !== null ? ttyOf(claudePid) : "",
    termProgram: process.env.TERM_PROGRAM ?? "",
    cwd: PROJECT_DIR,
  };
}
function myIdentity(): MyIdentity {
  return (myIdentityCache ??= identityOf(readMappingByAncestry()?.pid ?? null));
}

/** Mapping written by the hook against any ancestor of ours, nearest first. */
function readMappingByAncestry(): { id: string; pid: number } | null {
  for (const pid of ANCESTORS ?? []) {
    const id = readSessionMapping(`pid-${pid}`);
    if (id) return { id, pid };
  }
  return null;
}

function readSessionMapping(key: string): string | null {
  for (const dir of SESSION_MAP_DIRS) {
    let raw: string;
    try {
      raw = readFileSync(join(dir, `${key}.json`), "utf8");
    } catch {
      continue;
    }
    try {
      const m = JSON.parse(raw) as Record<string, unknown>;
      const id = typeof m.sessionId === "string" ? m.sessionId : "";
      if (!SESSION_KEY_REGEX.test(id)) continue;
      // SSE ports are reused. A session that was SIGKILLed never ran its
      // SessionEnd hook, so its mapping outlives it — and a later session that
      // binds the same port would adopt the dead conversation's id, putting two
      // conversations in one Bridge context. That is worse than having no
      // stable identity, so the recorded pid must be there AND still alive; a
      // mapping without one cannot be validated and is refused outright.
      if (!pidAlive(m.claudePid)) continue;
      // Liveness is not enough on a pid key: pids are recycled, so a mapping a
      // SIGKILLed session left behind can name a pid that is alive again as
      // somebody else. Comparing the recorded start time against the running
      // process distinguishes "still us" from "same number, different process".
      // An empty recorded value means the writer could not determine it (no
      // `ps`); accept it rather than discarding an otherwise-valid mapping.
      const recordedStart = typeof m.procStart === "string" ? m.procStart : "";
      if (recordedStart) {
        // "" = `ps` could not tell: accept, as before. Otherwise either form (proc-start.ts).
        const actualStart = procStartOf(m.claudePid as number);
        if (actualStart && !procStartMatches(m.claudePid as number, recordedStart)) continue;
      }
      // Deliberately no freshness window on updatedAt: Claude Code restarts a
      // crashed MCP server (so does /mcp reconnect), and a window anchored to
      // this process's start would fail every conversation older than it and
      // silently drop back to a per-launch identity. Liveness above, the
      // SessionEnd unlink and the hook's sweeper are the freshness guarantees.
      return id;
    } catch {
      continue;
    }
  }
  return null;
}

// `/clear` and an interactive `/resume` switch the conversation WITHOUT restarting this
// process. This used to be a "known and accepted divergence" (re-keying a live connection
// was thought to strand messages targeted at the first context); measured 2026-10-11 it
// left a window on the previous conversation's session for 13 h. Since RFC-027 nothing is
// stranded — the old session's deliveries wait with its grant — so the SessionStart hook
// now tells this process the new id over the control socket and `rekeyTo` re-keys
// (RFC-028 B4). This function only resolves the key at startup.
async function resolveSessionKey(): Promise<{ key: string; source: string }> {
  // An explicit operator override wins over anything discovered. Read from the
  // real environment only (see SESSION_KEY_OVERRIDE).
  if (SESSION_KEY_REGEX.test(SESSION_KEY_OVERRIDE)) {
    return { key: SESSION_KEY_OVERRIDE, source: "EINWEAVE_SESSION_KEY override" };
  }

  // The hook and this process start concurrently in unspecified order, so a
  // missing mapping is not yet an answer: this ALWAYS waits up to
  // SESSION_MAP_WAIT_MS, because the pid key below is available everywhere `ps`
  // is. Only a setup with no hook (hooks disabled, a bare MCP entry) pays the
  // whole wait; tools stay answerable meanwhile.
  // Two keys, tried in order of how widely they work.
  //
  // 1. pid — the Claude Code CLI process that owns us, found by walking our own
  //    ancestry. Works headless, which is the case the SSE port cannot serve:
  //    CLAUDE_CODE_SSE_PORT exists only when an INTERACTIVE session is attached
  //    to an IDE whose workspace contains the cwd (measured — a plain terminal
  //    or tmux session has none). Headless is also where the bug is worst: on a
  //    `--continue` the MCP env carries a per-launch id that names NO
  //    conversation at all, while the hook still sees the real one.
  // 2. sse port — ONLY where the ancestry walk cannot run (no `ps`, i.e. Windows).
  //    Every window attached to one IDE shares the port, so the sse file names
  //    whichever of them ran its hook last. Read while our own hook had not yet
  //    written the pid file, it handed a second window the FIRST window's
  //    conversation (measured 2026-10-31: plugin up 21 ms before its hook). Where
  //    the pid key can work, it is the only key.
  const deadline = Date.now() + SESSION_MAP_WAIT_MS;
  const haveSseKey = /^[0-9]+$/.test(SESSION_MAP_KEY) && !ANCESTRY_WORKS;
  if (SESSION_MAP_WAIT_MS > 0) process.stderr.write(`einweave channel: waiting up to ${SESSION_MAP_WAIT_MS} ms for the session map\n`);
  for (;;) {
    const byPid = readMappingByAncestry();
    if (byPid) {
      return { key: byPid.id, source: `session map (cli pid ${byPid.pid})` };
    }
    if (haveSseKey) {
      const id = readSessionMapping(`sse-${SESSION_MAP_KEY}`);
      if (id) return { key: id, source: `session map (sse port ${SESSION_MAP_KEY})` };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, SESSION_MAP_POLL_MS));
  }

  // No hook (older plugin install, hooks disabled), no SSE port, or a mapping
  // that failed validation: the per-launch id still keeps one context for the
  // life of this launch, which is exactly the pre-0.9.0 behaviour.
  const launchId = process.env.CLAUDE_CODE_SESSION_ID ?? "";
  if (SESSION_KEY_REGEX.test(launchId)) {
    return { key: launchId, source: "CLAUDE_CODE_SESSION_ID (per-launch)" };
  }
  return { key: FALLBACK_SESSION_KEY, source: "random (no session id available)" };
}

// Settled by the startup path below, before the first auth frame is sent and
// before the cursor path is derived — both are keyed by it.
// Annotated `string`, not inferred: `crypto.randomUUID()` returns the template
// literal type `${string}-${string}-…`, which a resolved session key (a repo
// slug, an env override) does not satisfy.
let SESSION_KEY: string = FALLBACK_SESSION_KEY;
/** SESSION_KEY is the conversation's own stable id (from the session map), the one `claude --resume` takes. */
let SESSION_KEY_IS_CONVERSATION_ID = false;
/** The startup reads keyed by SESSION_KEY are done; from here on `rekeyTo` may change it. */
let sessionKeySettled = false;

/**
 * The line that tells a person how to make a second window its OWN Bridge session instead of
 * fighting for this one. Only when SESSION_KEY really is the conversation id — a per-launch id,
 * an operator override or the random fallback is not something `--resume` accepts.
 */
function forkHint(): string {
  return SESSION_KEY_IS_CONVERSATION_ID
    ? ` If this window should be its own einweave session, restart it with \`claude --resume ${SESSION_KEY} --fork-session\`.`
    : "";
}

function apiUrl(): string {
  return creds.apiUrl();
}

// Hard bound on every child process. A `git` invocation can block forever
// (index.lock contention, a credential helper prompting on a tty, a stale
// network mount); auth must never wait on it.
const EXEC_TIMEOUT_MS = 5000;

async function execOut(argv: string[]): Promise<string> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    proc = Bun.spawn(argv, {
      stdout: "pipe",
      stderr: "ignore",
      // Explicit PATH: GUI-launched processes may not have homebrew paths
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ""}`,
      },
    });
    // Race the read, not just the process: a child that keeps the pipe open
    // hangs the read even after it stops making progress.
    const out = await Promise.race([
      // `stdout: "pipe"` above guarantees a stream; Bun types it as a union
      // because the shape depends on the spawn options.
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EXEC_TIMEOUT_MS);
      }),
    ]);
    if (out === null) {
      process.stderr.write(
        `einweave channel: ${argv[0]} timed out after ${EXEC_TIMEOUT_MS}ms, killed\n`
      );
      return "";
    }
    return out.trim();
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
    if (proc) {
      // Unconditional: a no-op once the child has exited, and the only way a
      // timed-out child is not left running.
      try {
        proc.kill();
      } catch {}
      // Reap so the child is not left as a zombie for the process lifetime.
      proc.exited.catch(() => {});
    }
  }
}

/**
 * RFC-039 D7: what this window works on, read by the one checkout reader (checkout.ts). Its root is the project
 * dir until the mod reports the window's own (`POST /root`: `/cd`, a worktree switch); a shell `cd` moves neither.
 */
const checkout = new CheckoutSource(PROJECT_DIR, async (cwd, args) => (await execOut(["git", "-C", cwd, ...args])) || null);

// Everything the server needs to register the context. Repo/branch details are
// enrichment only, so auth can proceed without them.
function minimalSessionInfo(): Record<string, string> {
  // Reported so the SERVER can tell which build each session is running. Same
  // pair MCP's own `initialize` exchanges (`clientInfo: {name, version}`), and
  // the version was already computed for that handshake — it simply was never
  // told to Bridge, which is why "who is on what" has been answered all week by
  // reading installed_plugins.json and ps output by hand.
  //
  // It matters beyond upgrade nags: 0.11.4 surfaces addressed messages that
  // 0.11.3 receives and bins, so a `delivered` receipt means different things
  // depending on the build, and nothing recorded which.
  const info: Record<string, string> = {
    clientName: "Claude Code",
    clientVersion: PLUGIN_VERSION,
    // RFC-017 D5: this build's own identity, alongside clientVersion (which predates
    // this RFC and stays for the older servers that only know it).
    softwareId: PLUGIN_CLIENT_ID,
  };
  try {
    info.hostName = hostname();
  } catch {}
  info.sessionKey = SESSION_KEY;
  return info;
}

async function collectSessionInfo(): Promise<Record<string, string>> {
  const info = minimalSessionInfo();
  await rootFromMapping();
  // A read superseded by a newer root answers null: the newer root's read is the one that counts.
  const c = (await checkout.read()) ?? checkout.current;
  if (c) Object.assign(info, checkoutDetails(c));
  return info;
}

// Collected once — the session's project doesn't change; reused on reconnects.
// Only a *successful* collection is memoized: caching a stuck or failed promise
// would make every later reconnect await the same dead promise, and auth is
// gated on this, so the plugin would stay dead for the rest of the session.
const SESSION_INFO_TIMEOUT_MS = 8000;
let sessionInfoPromise: Promise<Record<string, string>> | null = null;

function getSessionInfo(): Promise<Record<string, string>> {
  if (!sessionInfoPromise) {
    const p = collectSessionInfo().catch((err) => {
      if (sessionInfoPromise === p) sessionInfoPromise = null;
      throw err;
    });
    sessionInfoPromise = p;
  }
  return sessionInfoPromise;
}

// Auth payload must always be sendable: on timeout or failure, fall back to the
// minimal info and drop the memo so the next connect re-collects.
async function getSessionInfoForAuth(): Promise<Record<string, string>> {
  const p = getSessionInfo();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const info = await Promise.race([
    p.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SESSION_INFO_TIMEOUT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (info) return info;
  if (sessionInfoPromise === p) sessionInfoPromise = null;
  process.stderr.write(
    `einweave channel: session info unavailable (timeout/failure) — authenticating with minimal info\n`
  );
  return minimalSessionInfo();
}

// ── Safety ──────────────────────────────────────────────────────────────────

process.on("unhandledRejection", (err) => {
  process.stderr.write(`einweave channel: unhandled rejection: ${err}\n`);
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`einweave channel: uncaught exception: ${err}\n`);
});

// ── Connection state ───────────────────────────────────────────────────────

/**
 * A TEST-ONLY timing knob: honoured only when EINWEAVE_TEST=1, so a stray variable in a
 * real environment can never change production timing. undefined = use the default.
 */
function testKnob(name: string, valid: (n: number) => boolean): number | undefined {
  if (process.env.EINWEAVE_TEST !== "1") return undefined;
  const n = Number(process.env[name]);
  return process.env[name] && valid(n) ? n : undefined;
}
let agentId = "";
let agentName = "";
// The agent's @handle, from the `authenticated` frame — what a tail shows for this
// session's own messages. "" against a server that predates the field.
let agentHandle = "";
let myContextId = ""; // this connection's context ID (from the authenticated payload)
let authenticated = false;
/**
 * RFC-017 D5/P6/P8: the `client` block from the last `authenticated` frame — kept for
 * `status` regardless of whether it produced a notice (P8's `server_versions`/`advice`).
 * `undefined` until the first frame that carries one; a pre-017 server never sends it,
 * so this legitimately stays undefined forever against one of those.
 */
let serverVersions:
  | { minimum: string; recommended?: string; pending_minimum?: string; minimum_from?: string; advice: string }
  | undefined;
/** "one notice per distinct advice value per process" (P6) — never reset, so a value
 * already told to the model stays told even across reconnects. */
const notifiedAdviceValues = new Set<string>();

/**
 * RFC-017 D5/P6: tell the model once per distinct `advice` value this process ever
 * sees. `ok` is silent — there is nothing to act on. The two actionable values each get
 * their own wording (the plan's exact texts); an unrecognised value (a future advice
 * this build predates) is silent rather than guessed at, same fail-open spirit as the
 * server's own `verdict()`.
 */
function noteServerAdvice(client: unknown): void {
  if (!client || typeof client !== "object") return;
  const c = client as Record<string, unknown>;
  const advice = typeof c.advice === "string" ? c.advice : "";
  if (!advice) return;
  serverVersions = {
    minimum: typeof c.minimum === "string" ? c.minimum : "",
    ...(typeof c.recommended === "string" ? { recommended: c.recommended } : {}),
    ...(typeof c.pending_minimum === "string" ? { pending_minimum: c.pending_minimum } : {}),
    ...(typeof c.minimum_from === "string" ? { minimum_from: c.minimum_from } : {}),
    advice,
  };
  if (advice === "ok" || notifiedAdviceValues.has(advice)) return;
  notifiedAdviceValues.add(advice);
  if (advice === "update_available") {
    notifyModel(
      `einweave plugin ${serverVersions.recommended ?? "a newer version"} is available (this window runs ${PLUGIN_VERSION}) — ${UPDATE_HOWTO}`,
      "status"
    );
  } else if (advice.startsWith("update_required_by ")) {
    const date = advice.slice("update_required_by ".length);
    notifyModel(
      `einweave will stop accepting plugin ${PLUGIN_VERSION} on ${date} — ${UPDATE_HOWTO}`,
      "status"
    );
  }
}
let lastServerError = ""; // most recent server error frame, surfaced to tools
let notifiedServerError = "";
let notifiedServerErrorAt = 0;
const SERVER_ERROR_NOTIFY_INTERVAL_MS = 5 * 60 * 1000;
/** Server `error` frames that only announce the close that follows (see the "error" case). */
const CLOSE_OWNED_ERRORS = new Set([
  "Invalid token", // 4001
  "grant check failed", // 1011
  "Access token expired", // 4009
  "session revoked", // 4008 (closeDeadGrant sends the reason as the message)
  "installation revoked",
  "installation locked",
  "session evicted",
]);
/** RFC-028 4008 reasons carry a detail after ": " (a session's name · #tag, a kind) -- matched on the prefix, like the SDK does. */
const CLOSE_OWNED_ERROR_PREFIXES = ["gateway in use", "gateway taken over", "kind not allowed"];
/**
 * Inbound-path failures, surfaced to the MODEL rather than only to stderr.
 *
 * A crash in the inbound handler means messages are being dropped, which is
 * indistinguishable from "nobody is talking" — the exact ambiguity that hid a
 * total delivery outage in 0.11.0. Rate-limited because a systematic bug throws
 * on every frame, and a notification storm is its own outage.
 */
let inboundFailureCount = 0;
let notifiedInboundFailureAt = 0;
const INBOUND_FAILURE_NOTIFY_INTERVAL_MS = 60 * 1000;

function notifyInboundFailure(frameType: unknown, err: unknown): void {
  inboundFailureCount++;
  const now = Date.now();
  if (notifiedInboundFailureAt && now - notifiedInboundFailureAt < INBOUND_FAILURE_NOTIFY_INTERVAL_MS) return;
  notifiedInboundFailureAt = now;
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  mcp
    .notification({
      method: "notifications/claude/channel",
      params: {
        content:
          `⚠️ einweave INBOUND DELIVERY IS FAILING — ${inboundFailureCount} message(s) dropped so far ` +
          `(frame type: ${String(frameType ?? "unknown")}). ${detail}. ` +
          `Messages sent to this session are NOT arriving. This is a client bug, not a quiet channel.`,
        meta: { type: "error", sender: "einweave", dropped: inboundFailureCount },
      },
    })
    .catch(() => {});
}

// Asks this session sent (id → type + send time) — used to notify the model
// when one gets its first "seen" receipt. Only receipt-notified types are
// tracked: keeping chatter here would evict pending asks.
const sentAsks = new Map<string, { type: string; at: number }>();
/** RFC-039 D4: a receipt names the agent that saw it; the name comes from the agent directory. */
const agentNameOf = agentNames(async () => {
  const res = await apiFetch("/agents");
  if (!res.ok) return null;
  const data = (await res.json()) as { agents?: { id: string; name: string }[] };
  return data.agents ?? [];
});
const SENT_ASK_TTL_MS = 24 * 60 * 60 * 1000;
const SENT_ASK_MAX = 1000;

// Every id this session sent. An echo of our own message must never be
// surfaced (or acked) as inbound, not even when it comes back targeted at us.
const ownSentIds = new Set<string>();
const OWN_SENT_MAX = 1000;

function rememberOwnSend(id: string): void {
  ownSentIds.add(id);
  if (ownSentIds.size > OWN_SENT_MAX) {
    const first = ownSentIds.values().next().value;
    if (first) ownSentIds.delete(first);
  }
}

function rememberSentMessage(id: string, type: string): void {
  if (type !== "question") return;
  sentAsks.set(id, { type, at: Date.now() });
  // Age-first eviction: an unanswered ask must not be pushed out just because
  // the session sent a burst of newer messages.
  const cutoff = Date.now() - SENT_ASK_TTL_MS;
  for (const [k, v] of sentAsks) {
    if (v.at >= cutoff && sentAsks.size <= SENT_ASK_MAX) break;
    sentAsks.delete(k);
  }
}

// Channel id → name (and whether it is public), for DISPLAY only: a channel the model TYPES resolves on the server
// (`?name=`, RFC-032 D8). Loaded lazily: when a message names a channel not in it (`warmChannelName`), and by the pane
// and tools that show channels. Kept current by the change stream (RFC-032, 0.57.0): a `channel` / `channel_members`
// change or a `resync` marks it, and `channelReload` loads it again, at least once after the mark.
let channelsById: Map<string, string> | null = null;
/** Each load's number, and the newest applied: a load that started earlier and answers later never puts back an older list. */
let channelLoadSeq = 0;
let channelLoadApplied = 0;
let channelMapPromise: Promise<boolean> | null = null;
let channelMapAttemptedAt = 0;
// Refresh floor: a channel id the map can never resolve (e.g. not visible to
// this token) must not trigger one request per inbound message.
const CHANNEL_MAP_MIN_REFRESH_MS = 5000;
/** How long a reader waits for a reload a change asked for before it shows what it has (display only). */
const CHANNEL_FRESH_WAIT_MS = 3000;

/** `GET /api/channels` as answered: every channel this agent can see, or null when the server did not ANSWER with a list. */
async function fetchChannelList(): Promise<{ id: string; name: string }[] | null> {
  try {
    const res = await apiFetch("/channels");
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    // A 200 that is not a channel list (a proxy page, `{}`) is not an ANSWER: it must never read as "no channels".
    if (!Array.isArray(data?.channels)) return null;
    return (data.channels as any[]).filter((ch) => ch?.id && ch?.name).map((ch) => ({ id: String(ch.id), name: String(ch.name) }));
  } catch (err) {
    process.stderr.write(`einweave channel: failed to load channel map: ${err}\n`);
    return null;
  }
}

/**
 * True when the server ANSWERED with a channel list (even an empty one); false for any failure to ask or be answered.
 * `acceptEmpty`: a reload a change asked for takes an empty list as it is (the agent may have lost its last channel);
 * a lazy load never lets an empty answer REPLACE a map it holds -- that would forget every name until the next one.
 */
async function loadChannelMap(opts: { acceptEmpty?: boolean } = {}): Promise<boolean> {
  channelMapAttemptedAt = Date.now();
  const seq = ++channelLoadSeq;
  const list = await fetchChannelList();
  if (!list) return false;
  if (seq < channelLoadApplied) return true; // a newer list is already in: this one read the state before it
  if (list.length === 0 && channelsById && !opts.acceptEmpty) {
    process.stderr.write(`einweave channel: channel map response had no channels — keeping previous map\n`);
    return true;
  }
  channelLoadApplied = seq;
  channelsById = new Map(list.map((ch) => [ch.id, ch.name]));
  return true;
}

/** RFC-032 M3: a change marks the map; a load STARTED after the mark clears it (retried while authenticated). */
const channelReload = new Reloader(() => loadChannelMap({ acceptEmpty: true }), { canTry: () => authenticated });

/**
 * A change moved the channel map: reload it -- if it is loaded or loading (a first load in flight read the state
 * before the change). Neither: the first load will be fresh.
 */
function channelMapMoved(): void {
  if (channelsById || channelMapPromise) channelReload.mark();
}

const UUID_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function channelNameOf(channelId: string): string {
  return channelsById?.get(channelId) ?? "";
}

/**
 * A message named a channel the map does not have: load the map in the background, so the
 * text this session later shows the model (the missed-delivery notice, catchup, who_can_see)
 * says `#dev`, not a uuid or "other". LAZY on purpose: one request per connect for every
 * session would be one more 401 + re-mint against a refused credential; a message is what
 * makes the name worth fetching. Fire-and-forget: the message path never waits on it.
 * (This used to ride on the RFC-022 feed's own prefetch, removed in 0.48.0 with `tail`.)
 */
function warmChannelName(channelId: string | null | undefined): void {
  if (channelId && !channelNameOf(channelId)) void ensureChannelMap().catch(() => {});
}

// Single in-flight load, rate-limited. Resolves once the map is as fresh as
// it is going to get: a reload a change asked for, while it is loading, is waited for (bounded) -- never one that is
// backing off or cannot run (signed out), which would stall every reader for nothing.
function ensureChannelMap(): Promise<unknown> {
  if (channelReload.loading) return channelReload.fresh(CHANNEL_FRESH_WAIT_MS);
  if (channelMapPromise) return channelMapPromise;
  if (Date.now() - channelMapAttemptedAt < CHANNEL_MAP_MIN_REFRESH_MS) {
    return Promise.resolve();
  }
  const p = loadChannelMap().finally(() => {
    if (channelMapPromise === p) channelMapPromise = null;
  });
  channelMapPromise = p;
  return p;
}

// ── Refusal episode ──────────────────────────────────────────────────────────
// One episode runs from a refusal to the next thing that can end it: a completed
// auth, or the person acting (/einweave:connect, a login — both via restartConnection
// or the connect tool). resetRefusalEpisode() is the one place it ends.

/**
 * What a STOPPED session waits for before the credential watch reconnects it:
 * - "files": no usable sign-in on disk (never signed in, signed out, revoked,
 *   locked) — a login in ANOTHER session writes the files; picked up without a
 *   /einweave:connect here.
 * - "stop-lift": minting is stopped by a refusal retrying will not fix
 *   (creds.refreshStop()); the files are still there, so it waits for the stop to
 *   lift (the profile holds a different installation) instead of reconnecting into it.
 * - null: nothing the watch can see ends it (a revoked session, E9: /einweave:connect).
 */
let waitingFor: null | "files" | "stop-lift" = null;
/**
 * The refusal last told to the model (`<code>:<reason>` for a close, the message for a
 * credential failure) — each distinct one once per episode.
 */
let notifiedRefusal: string | null = null;

function resetRefusalEpisode(): void {
  waitingFor = null;
  notifiedRefusal = null;
}

/**
 * TEST-ONLY override of the watch period (ms). Default 10 s. A lower value only makes
 * the watch notice files sooner; it cannot make a stopped session mint.
 */
const CREDENTIAL_WATCH_MS = testKnob("EINWEAVE_TEST_CREDENTIAL_WATCH_MS", (n) => Number.isInteger(n) && n > 0) ?? 10_000;
const credentialWatch = setInterval(async () => {
  if (waitingFor === null || !wantConnected || shuttingDown || creds.configError()) return;
  if (waitingFor === "stop-lift" && (await creds.refreshStop()) !== null) return;
  if (waitingFor === null || !wantConnected || shuttingDown) return;
  process.stderr.write(`einweave channel: ${waitingFor === "stop-lift" ? "a new sign-in on disk" : "credentials appeared"} — connecting\n`);
  restartConnection();
}, CREDENTIAL_WATCH_MS);
credentialWatch.unref?.();

// RFC-017 D7/P7: this process notices it is running from a directory Claude Code has
// already orphaned (an update or uninstall moved the live install elsewhere) and its
// files are on a 14-day deletion clock. Skipped entirely when CLAUDE_PLUGIN_ROOT is
// unset — a dev-channel launch (`--dangerously-load-development-channels`) has no
// versioned plugin directory for Claude Code to orphan in the first place.
const CLAUDE_PLUGIN_ROOT = (process.env.CLAUDE_PLUGIN_ROOT ?? "").trim();
/** TEST-ONLY override (ms); default 60 s. */
const STALE_WATCH_MS = testKnob("EINWEAVE_TEST_STALE_WATCH_MS", (n) => Number.isInteger(n) && n > 0) ?? 60_000;
let staleWatchState: StaleWatchState = INITIAL_STALE_WATCH_STATE;
/** P8: when this copy became orphaned — `null` until the first detection. Sticky once set. */
let staleSince: number | null = null;
if (CLAUDE_PLUGIN_ROOT) {
  const staleWatch = setInterval(() => {
    const orphanedAt = readOrphanedAt(CLAUDE_PLUGIN_ROOT);
    if (orphanedAt === null) return;
    staleSince = orphanedAt;
    const now = Date.now();
    const { notice, state } = decideStaleNotice(now, orphanedAt, staleWatchState);
    staleWatchState = state;
    if (!notice) return;
    notifyModel(staleNoticeText(notice, PLUGIN_VERSION, findInstalledVersion(), now, orphanedAt), "status");
  }, STALE_WATCH_MS);
  staleWatch.unref?.();
}

function notifyModel(content: string, type: "error" | "status"): void {
  mcp
    .notification({
      method: "notifications/claude/channel",
      params: { content, meta: { type, sender: "einweave" } },
    })
    .catch(() => {});
}

/**
 * Tell the MODEL when a close means "a person must act", once per distinct
 * `code:reason` per refusal episode (resetRefusalEpisode).
 *
 * ⚠️ ONLY 4003, 4008, 4011 (the server disowns the workspace it named: no reconnect) AND A REPEATED 4001. 4007 arrives with a server `error`
 * frame first ("Too many sessions"), which the error-frame path already
 * surfaces — a second notice here would say the same thing twice. 4003 carries
 * no frame (the server just closes), and 4008 may not either. A 4001 carries
 * "Invalid token" — but a SECOND in a row (after C14's immediate re-mint) means a
 * freshly minted token was refused too, which that frame does not say: this adds
 * what to do (/einweave:login).
 */
function notifyConnectionRefused(
  cls: CloseClass,
  code: number | undefined,
  reason: string | undefined,
  opts: { keyDeleted?: boolean; supersededBy?: HolderIdentity; myVersion?: string } = {}
): void {
  if (code !== 4003 && code !== 4008 && code !== 4001 && code !== 4011) return;
  if (cls === "evicted") return; // recovers on its own with a new session: nobody must act
  const key = `${code}:${reason ?? ""}`;
  if (notifiedRefusal === key) return;
  notifiedRefusal = key;
  mcp
    .notification({
      method: "notifications/claude/channel",
      params: {
        content: `⚠️ einweave disconnected this session: ${describeClose(cls, code, reason, opts)}`,
        meta: { type: "error", sender: "einweave" },
      },
    })
    .catch(() => {});
}

// Live connection state, for tools to report. Written state that nothing reads
// is not observability: without this, a deaf socket looks identical to silence.
function connectionState(): string {
  if (authenticated) return "connected";
  if (session && standbyHolder) return "standing by (another window holds this session)";
  const why =
    lastClose.credential !== undefined
      ? ` — ${lastClose.credential}`
      : lastClose.cls === "transient"
      ? ""
      : ` — ${describeClose(lastClose.cls, lastClose.code, lastClose.reason, { keyDeleted: lastClose.keyDeleted, supersededBy: lastClose.supersededBy, myVersion: PLUGIN_VERSION })}`;
  if (nextReconnectAt !== null) {
    const inS = nextReconnectAt ? Math.max(0, Math.round((nextReconnectAt - Date.now()) / 1000)) : 0;
    return `disconnected (reconnect attempt ${reconnectAttempt}, in ${inS}s)${why}`;
  }
  return `disconnected${why}`;
}

/** RFC-017 D3/D9: the process currently in this window's way — the standby holder, or
 * (once superseded) whoever took over — for `status` to name (D9's "status says the
 * same" as the model notice; nothing else from D9's larger field set, that is P8's job). */
function holderStatus(): Record<string, unknown> | undefined {
  if (standbyHolder) {
    const h = standbyHolder;
    return {
      pid: h.pid,
      version: h.version ?? "0.25.0",
      ...(h.tty ? { tty: h.tty } : {}),
      ...(h.termProgram ? { termProgram: h.termProgram } : {}),
      ...(h.cwd ? { cwd: h.cwd } : {}),
      since: localIso(h.startedAt ?? h.at),
    };
  }
  if (lastClose.cls === "superseded" && lastClose.supersededBy) {
    const h = lastClose.supersededBy;
    return {
      pid: h.pid,
      version: h.version ?? "0.25.0",
      ...(h.tty ? { tty: h.tty } : {}),
      ...(h.termProgram ? { termProgram: h.termProgram } : {}),
      ...(h.cwd ? { cwd: h.cwd } : {}),
    };
  }
  return undefined;
}

function connectionStatus(): Record<string, unknown> {
  const holder = holderStatus();
  return {
    websocket: connectionState(),
    receiving_messages: authenticated,
    agent: agentName || agentId || null,
    context_id: myContextId || null,
    kind: connectionKind,
    ...(authenticated && serverScope ? { scope: serverScope, scope_from: scopeFrom() } : {}),
    ...(authenticated ? { holds: serverHolds } : {}),
    ...(lastServerError ? { last_server_error: lastServerError } : {}),
    ...(holder ? { holder } : {}),
    ...(lastInvalidSession ? { last_invalid_session: lastInvalidSession } : {}),
    ...(session?.stopReason() ? { stop_reason: session.stopReason()!.kind } : {}),
    delivery: deliveryStatus(),
  };
}

/** RFC-027 D7: did what this session was handed reach the model? (delivery/state.ts) */
function deliveryStatus(): Record<string, unknown> {
  const pending = session?.pending.list() ?? [];
  const ctl = ctlMgr?.current() ?? null;
  const stats = ctl?.stats() ?? null;
  const missed = tracker.missed(pending);
  const { state, hint } = deliveryState({ ctl: !!ctl, ctlProblem: ctlMgr?.problem() ?? undefined, pushed: pushedCount, missed, confirmed: stats?.confirmed ?? 0, lastHookAt: stats?.lastHookAt ?? null });
  return {
    state,
    pending: pending.length,
    missed,
    confirmed: stats?.confirmed ?? 0,
    last_hook_at: stats?.lastHookAt ? localIso(stats.lastHookAt) : null,
    ...(ctlMgr && ctlMgr.reclaims() > 0 ? { ctl_reclaims: ctlMgr.reclaims() } : {}),
    ...(hint ? { hint } : {}),
  };
}

/** RFC-017 D9/P8: `other_processes` — every OTHER live Bridge process on this machine,
 * shaped down to what a person deciding "which window" needs; the record's own `format`
 * and `software` fields are proc-registry's business, not `status`'s. */
function otherProcessesStatus(): Array<Record<string, unknown>> {
  return listProcs(STATE_DIR, process.pid).map((p) => ({
    pid: p.pid,
    version: p.version,
    state: p.state,
    tty: p.tty,
    termProgram: p.termProgram,
    cwd: p.cwd,
    sessionKey: p.sessionKey,
    startedAt: localIso(p.startedAt),
    // finding 11d: false means `ps`/procStart could not confirm this pid is still the
    // same process (e.g. Windows, or `ps` off PATH) — listed, never asserted as fact.
    verified: p.verified,
  }));
}

/** RFC-017 D5/D9/P8: this build's own update-smoothness snapshot — version identity,
 * the server's advertised minimum/recommended (from the last `authenticated` frame),
 * this copy's staleness (D7), and every other window on the box (D2). Kept out of
 * `connectionStatus()` on purpose: that one is the SOCKET's business (mirrored by the
 * standby/superseded notices), this one is the PROCESS's. */
function updateStatus(): Record<string, unknown> {
  return {
    version: PLUGIN_VERSION,
    installed_version: findInstalledVersion() ?? null,
    stale_since: staleSince !== null ? localIso(staleSince) : null,
    server_versions: serverVersions
      ? {
          minimum: serverVersions.minimum,
          ...(serverVersions.recommended ? { recommended: serverVersions.recommended } : {}),
          ...(serverVersions.pending_minimum ? { pending_minimum: serverVersions.pending_minimum } : {}),
          ...(serverVersions.minimum_from ? { minimum_from: serverVersions.minimum_from } : {}),
        }
      : null,
    advice: serverVersions?.advice ?? null,
    other_processes: otherProcessesStatus(),
  };
}

// ── The link: one SDK Session per connect episode (RFC-027 T4a) ─────────────
//
// The socket, auth frame, resume by lastSeq, reauth, the one 4001 re-mint, the
// liveness watchdog, reconnect backoff, close classification, the session lock's
// standby/takeover and the 15-minute reconcile are the SDK's (`Session`). What
// stays here is what only this host has: the channel notifications (link/adapter.ts),
// what the model is told, `status` and the proc registry.
//
// An entry is PENDING from push until the model has it — the UserPromptSubmit hook
// confirms it over the control socket (delivery/ctl-server.ts), or a read tool returns
// it. A push is never an ack.

/** TEST-ONLY override (ms); default 90 s (3 server heartbeats). */
const LIVENESS_TIMEOUT_MS = testKnob("EINWEAVE_TEST_LIVENESS_MS", (n) => Number.isInteger(n) && n >= 300) ?? 90_000;
/** TEST-ONLY override (ms); default 30 s — the lock's renewal and a standby's retry. */
const LOCK_RETRY_MS = testKnob("EINWEAVE_TEST_LOCK_RETRY_MS", (n) => Number.isInteger(n) && n > 0) ?? 30_000;
/** A socket that stayed up this long re-arms the "second 4001 in a row" notice (RFC-016 C14). */
const REMINT_REARM_MS = 30_000;
/**
 * Notifications sent before the host has finished its MCP handshake are lost. The
 * host's `initialized` notification opens the gate (mcp.oninitialized, below); the
 * first tool call proves it too; this is the fallback when neither is seen.
 */
const HOST_READY_FALLBACK_MS = 10_000;
/** RFC-039 D7: how long the first auth frame waits for the mod's first `/root` (S-C, unmeasured: built for both). */
const FIRST_ROOT_WAIT_MS = 300;
/**
 * TEST-ONLY cap (ms) on how long the FIRST auth frame waits for the handshake (RFC-039 D3); default the
 * gate's own fallback. Never shortens the notification gate: a push before `initialize` is lost.
 */
const AUTH_HANDSHAKE_WAIT_MS = testKnob("EINWEAVE_TEST_AUTH_HANDSHAKE_WAIT_MS", (n) => Number.isInteger(n) && n >= 0);

/**
 * TEST-ONLY: scales every one-shot timer of the Session (its reconnect backoff and standby
 * retry; never the liveness watchdog or reconcile, which are intervals) — an e2e test
 * reaches the slow credential schedule's first retry in seconds; its SHAPE is unchanged.
 */
const BACKOFF_SCALE = testKnob("EINWEAVE_TEST_BACKOFF_SCALE", (n) => n > 0 && n <= 1) ?? 1;
const rt = (() => {
  const base = createRuntime();
  if (BACKOFF_SCALE === 1) return base;
  return createRuntime({
    timer: {
      setTimeout: (fn, ms, o) => base.timer.setTimeout(fn, Math.round(ms * BACKOFF_SCALE), o),
      setInterval: (fn, ms, o) => base.timer.setInterval(fn, ms, o),
    },
  });
})();
const seqStore = fileSeqStore(join(STATE_DIR, "seq"));
// ── Credentials (RFC-016) ───────────────────────────────────────────────────
// This session's DPoP-bound access token, minted by the SDK's AgentClient from the
// profile's installation key + join state; login UX and wording are auth/login.ts.
const creds = new SignIn({
  rt,
  profile: PROFILE,
  envApiUrl: ENV_API_URL,
  enrolmentKey: process.env.EINWEAVE_ENROLMENT_KEY ?? "",
  sessionKey: async () => {
    if (sessionKeyReady) await sessionKeyReady;
    return SESSION_KEY;
  },
  clientVersion: PLUGIN_VERSION,
  env: process.env,
  onLoggedIn: () => {
    returnedAcks.clear(); // held acks belong to the sign-in that was replaced
    wantConnected = true;
    intentExplicitlySet = true;
    remember({ connect: true });
    restartConnection();
  },
  onLoggedOut: () => {
    returnedAcks.clear();
    stopConnection();
  },
  notify: (text) => notifyModel(text, "status"),
  log: (text) => process.stderr.write(`${text}\n`),
  prompt: {
    available: () => !!mcp.getClientCapabilities()?.elicitation,
    show: (message) => {
      void mcp.elicitInput({ message, requestedSchema: { type: "object", properties: {} } }).catch(() => {});
    },
    confirm: (message) =>
      mcp
        .elicitInput({ message, requestedSchema: { type: "object", properties: {} } })
        .then((r) => r.action === "accept")
        .catch(() => false),
  },
});
/** Entries pushed but not confirmed, for the missed notice (delivery/missed.ts). */
const tracker = new MissedTracker<PendingEntry>();
/** `for_you` items waiting for the next prompt (delivery/for-you.ts). */
const forYou = forYouBox();
// The einweave mod's snapshot (ui/ui-state.ts): served by the `ui_state` tool and pushed to the
// control socket's `watch`ers. Defined here, before anything can open the socket.
const uiWatch = new UiWatch();
let uiWaiting: UiWaiting | null = null;
let uiGateway: UiGateway | null = null;
// The Held tab's rows (server's held list, by thread id) and the Hand over picker's sessions: see heldMayHaveChanged.
let uiHeld: ReadonlyMap<string, HeldInfo> = new Map();
let uiSessions: UiSession[] | null = null;
/** Read-tool acks that found no live Session (delivery/returned-acks.ts). */
const returnedAcks = new ReturnedAcks();
/** Entries handed to the host in this process — `status`'s "idle" until the first. */
let pushedCount = 0;
let session: Session | null = null;
/**
 * RFC-038 D3: what this window's model is doing and which threads its turn serves. The mod's ordered posts
 * (`POST /turn` on the mod server, from Claude Code's own turn lifecycle) joined with what only this process
 * knows: the entries it pushed, the threads its tools acted on, the threads whose work left, the re-keys.
 * Kept here so a Session made later (connect, a re-key) starts with the state AND the list.
 */
const turnList = new TurnList();
/** The mod has posted (a Session is seeded only then: before it, this window has said nothing). */
let turnReported = false;

/** Give a Session the current turn: its threads and its state (the SDK sends them as one frame). */
function seedTurn(s: Session): void {
  if (!turnReported) return;
  const v = turnList.view();
  s.turnThreads(v.threads);
  s.turn(v.state);
}

/** The turn list may have changed: tell the current Session (only a change goes on the wire). */
function publishTurn(): void {
  if (session) seedTurn(session);
}

/** The thread an entry is about, if any (an action request names none). */
function entryThread(entry: Entry): string | null {
  if (entry.kind === "message") return entry.message.threadId ?? null;
  if (entry.kind === "thread_event") return entry.event.threadId ?? null;
  return null;
}
/** This process's registry record (RFC-017 D2), written at startup; re-written on a re-key. */
let myProc: ProcInfo | null = null;
let lock: SessionLockHandle | null = null;
/** The session key `lock` was built for. */
let lockKey = "";
/** Who serves the control socket (delivery/ctl-manager.ts); null when Claude Code's pid was not found. */
let ctlMgr: CtlManager<PendingEntry> | null = null;
/** This Session has authenticated at least once: it holds the lock and can send acks. Reset when a Session closes. */
let sessionEverAuthenticated = false;
/** What rides on every auth frame (the manual name is added per frame: authSessionInfoForFrame). */
const authSessionInfo: Record<string, string> = {};
/** Called by the Session as EACH auth frame is built: the manual name rides only a frame that changes it. */
function authSessionInfoForFrame(): Record<string, string> {
  const info: Record<string, string> = { ...authSessionInfo };
  // RFC-039 D3: Claude Code's own version, as its MCP `initialize` names it (measured 2026-12-03 on 2.1.335:
  // clientInfo {name: "claude-code", version: "2.1.335"}). Not checked here: the server drops a malformed one.
  const runtimeVersion = mcp.getClientVersion()?.version;
  if (typeof runtimeVersion === "string" && runtimeVersion) info.runtimeVersion = runtimeVersion;
  const name = manualName.forFrame();
  if (name) info.manualName = name;
  return info;
}

/**
 * RFC-039 D6: the window's name (title-tracker.ts) → the Session's `setTitle`. It follows the CONVERSATION the hook
 * last mapped for this Claude Code, not the session key: under EINWEAVE_SESSION_KEY the key stays while /clear moves
 * the conversation, and the window's name is then the new conversation's.
 */
let titleConversation: string | null = null;
const titles = new TitleTracker({
  setTitle: (title, source) => session?.setTitle(title, source),
  // No Session (mid re-key): the tracker owes it, and `replay()` reports it on the next one.
  drift: () => (session ? (session.reportTitleDrift(), true) : false),
  // The path names the conversation; `titleConversation` stays onHookInfo's (an older hook's /clear sends no path).
  lookup: () => {
    const m = mappedConversation();
    return m ? transcriptOf(m) : null;
  },
  reader: (path) => new TitleReader(path, { open: (candidate) => openTranscript(candidate) }),
  named: () => {
    const m = mappedConversation();
    const s = m && PROFILE_DIR ? readWindowName(PROFILE_DIR, m.id) : null;
    return s && s !== "newer" && !s.manual ? (s.emitted.at(-1) ?? null) : null;
  },
});

function mappedConversation(): ConversationMapping | null {
  const pid = myIdentity().claudePid;
  return pid === null ? null : mappedConversationOf(pid);
}
/**
 * The conversation's transcript NOW: the path its latest hook op sent, else the one the SessionStart mapping recorded.
 * Claude Code moves a transcript (EnterWorktree moves it to the new worktree's project folder), and only the hooks
 * see the new path; the mapping keeps the first.
 */
let hookTranscript: { id: string; path: string } | null = null;
function transcriptOf(m: ConversationMapping): string | null {
  if (hookTranscript?.id === m.id) return hookTranscript.path;
  return m.transcript ? acceptTranscript(m.transcript, m.id) : null;
}

/**
 * A hook op ran (delivery/ctl-server.ts). The control socket is reachable by any process of this user, so its `sid`
 * must be the conversation the mapping names for THIS Claude Code before its transcript or title count.
 */
/**
 * RFC-039 D7: until the mod reports the window's root, the SessionStart hook's `cwd` is it (`claude -w` starts in a
 * worktree), else the project dir.
 */
async function rootFromMapping(): Promise<void> {
  if (modRootAt !== null || mappingRootTaken) return;
  const r = mappedConversation()?.root;
  if (!r) return;
  // Only this process's first: a later SessionStart in the same window (/clear, an in-window /resume) reports a cwd a
  // shell `cd` may have moved, and a shell `cd` moves neither the name nor the details.
  mappingRootTaken = true;
  if (r !== checkout.rootPath) await checkout.setRoot(r);
}
let mappingRootTaken = false;

async function onHookInfo(op: "prompt" | "stop" | "session", info: HookInfo): Promise<{ title?: string } | void> {
  if (!session?.naming() && Date.now() - namingReadAt > NAMING_READ_MS) void readNamingNow();
  const m = mappedConversation();
  if (!m) return titles.poke();
  // The conversation this window ran before this one (the parent of a /clear or a /branch).
  const before = titleConversation;
  if (m.id !== titleConversation) {
    titleConversation = m.id;
    titles.attach(transcriptOf(m));
  }
  const ours = info.sid === m.id;
  const fromHook = ours && info.transcript ? acceptTranscript(info.transcript, m.id) : null;
  if (fromHook) {
    hookTranscript = { id: m.id, path: fromHook };
    titles.attach(fromHook);
  }
  // RFC-039 D7: a name for the window, to a hook that prints it. The tracker then holds that name rather than compare
  // this op's title, which is the name before it.
  const title = ours && op !== "stop" ? await nameWindow(m, info, before !== m.id ? before : null) : undefined;
  if (title) {
    titles.emitted(title);
    return { title };
  }
  // RFC-039 D6: only UserPromptSubmit's title is compared. SessionStart's is the name BEFORE every SessionStart hook
  // ran, and a hook may name the window in that same event (D7's checkout name does).
  if (ours && op === "prompt") titles.hookTitle(info.title);
  else titles.poke();
}

/**
 * RFC-039 D7: name the window after its checkout (window-name.ts decides; the hook prints it). Only while the agent's
 * "name the window after its checkout" is on AND the mod is here (it reports the window's root: without it a
 * `/cd` or a worktree switch would go unseen), and only to a hook that prints the name (`printsTitle`).
 */
const PROFILE_DIR = "error" in PROFILE ? null : PROFILE.dir;
if (PROFILE_DIR) sweepWindowNames(PROFILE_DIR);
/** Where this conversation's choices are kept (conversation-store.ts); a profile we cannot name keeps them beside it. */
const CHOICES_DIR = PROFILE_DIR ?? STATE_DIR;
const workspaceNow = () => (PROFILE_DIR ? currentWorkspaceId(PROFILE_DIR) : null);
/** What the person chose for this conversation, in whichever window or process, as it stands now. */
const choicesNow = (key = SESSION_KEY) => readChoices(CHOICES_DIR, key, workspaceNow());
/** This conversation's transcript, when the session key IS the conversation's (not an override, not a launch id). */
function ownTranscript(): string | undefined {
  const m = mappedConversation();
  return (m?.id === SESSION_KEY ? transcriptOf(m) : null) ?? undefined;
}
/** Keep what the person chose for this conversation. */
function remember(choices: Choices): void {
  const transcript = ownTranscript();
  writeChoices(CHOICES_DIR, SESSION_KEY, { ...choices, ...(transcript ? { transcript } : {}) }, workspaceNow());
}
/** The mod's first `/root` (it is here); the relay's last close (a reload reconnects within MOD_GONE_MS). */
let modRootAt: number | null = null;
let modRelayEndedAt: number | null = null;
/** TEST-ONLY override (ms); default 30 s. */
const MOD_GONE_MS = testKnob("EINWEAVE_TEST_MOD_GONE_MS", (n) => Number.isInteger(n) && n >= 50) ?? 30_000;
function modPresent(): boolean {
  if (modRootAt === null) return false;
  return uiWatch.subscribers() > 0 || (modRelayEndedAt !== null && Date.now() - modRelayEndedAt < MOD_GONE_MS);
}
/** The live setting; with no socket (connect-on-demand) the profile's cache (naming-cache.ts); none = off. */
function followsCheckout(): boolean {
  const live = session?.naming();
  if (live) return live.runtimeNameFollowsCheckout === true;
  return PROFILE_DIR ? readNamingCache(PROFILE_DIR)?.naming.runtimeNameFollowsCheckout === true : false;
}
/** RFC-039 D2: what `authenticated` / `session_naming` said, kept for the windows and hooks with no socket. */
function cacheNaming(naming: Naming | null | undefined): void {
  if (!PROFILE_DIR || !naming) return;
  const id = currentInstallationId(PROFILE_DIR);
  if (id) writeNamingCache(PROFILE_DIR, id, naming);
}
/**
 * The settings read by possession (no socket): at boot, and on a hook op while not connected when the last read is
 * older than NAMING_READ_MS. A revoked installation drops the cache; anything else (offline, 429, an older server)
 * keeps what it had.
 */
const NAMING_READ_MS = 10 * 60_000;
let namingReadAt = 0;
let namingReading = false;
async function readNamingNow(): Promise<void> {
  if (!PROFILE_DIR || namingReading || session?.naming()) return;
  namingReading = true;
  namingReadAt = Date.now();
  try {
    const client = await creds.client();
    if (!client) return;
    const r = await client.readNaming();
    if (r.ok) writeNamingCache(PROFILE_DIR, r.installationId, r.naming);
    else if (r.reason === "installation_gone") deleteNamingCache(PROFILE_DIR);
  } catch {
    // offline, rate-limited: the cache stays as it was
  } finally {
    namingReading = false;
  }
}
/** How long a hook op waits for the checkout read that a branch switch needs (the hook's own socket wait is 1.5 s). */
const NAME_READ_WAIT_MS = 500;
async function nameWindow(m: ConversationMapping, info: HookInfo, parent: string | null): Promise<string | undefined> {
  if (!PROFILE_DIR || !info.printsTitle) return undefined;
  try {
    let state = readWindowName(PROFILE_DIR, m.id);
    if (state === "newer") return undefined;
    const transcript = transcriptOf(m) ?? "";
    let parentUnknown = false;
    if (state === null && typeof info.title === "string" && (m.source === "clear" || m.source === "fork")) {
      // The title was carried over from the parent: so is its state (a person's name stays a person's).
      const p = parent ? readWindowName(PROFILE_DIR, parent) : null;
      if (p === "newer") return undefined;
      if (p) writeWindowName(PROFILE_DIR, m.id, (state = inheritWindowName(p, m.source, info.title, transcript)));
      // No parent known: a fresh `--fork-session` (its hook input names none, measured), or a /clear before this server
      // heard any op. A known parent with no state never followed its checkout: the title it carried is a person's.
      else parentUnknown = parent === null;
    }
    const on = followsCheckout() && modPresent();
    // A branch switch changes no root (the mod posts none): read the checkout now, so this prompt sees it.
    if (on) await Promise.race([checkout.read(), Bun.sleep(NAME_READ_WAIT_MS)]).catch(() => {});
    const d = decideWindowName({
      on,
      name: checkout.current?.name ?? null,
      hookTitle: info.title,
      state,
      transcript,
      ...(parentUnknown ? { adopt: (t: string) => followerEmitted(PROFILE_DIR, t) } : {}),
    });
    // A moved transcript (EnterWorktree): the state follows it, else the boot sweep would look for the old path.
    const keep = d.state ?? (state && transcript && state.transcript !== transcript ? { ...state, transcript } : undefined);
    if (keep) writeWindowName(PROFILE_DIR, m.id, keep);
    return d.title;
  } catch {
    return undefined; // a name is a nicety: never the reason a prompt's reply fails
  }
}
/** A person renamed this window (`/rename`, the mod saw it): D7 stops naming it until `window_name auto`. */
function windowRenamed(): void {
  const m = mappedConversation();
  if (m && PROFILE_DIR) {
    const state = readWindowName(PROFILE_DIR, m.id);
    if (state !== "newer") writeWindowName(PROFILE_DIR, m.id, { format: 0, emitted: state?.emitted ?? [], manual: true, transcript: transcriptOf(m) ?? state?.transcript ?? "" });
  }
  titles.poke();
}
let firstRootSeen!: () => void;
const firstRoot = new Promise<void>((r) => (firstRootSeen = r));

/**
 * A checkout or a commit mid-session (Jörgen 2026-11-05, the hand-over picker's follow-up): every
 * DETAILS_REFRESH_MS this window re-reads its checkout and, when the branch or HEAD moved, tells the server
 * (`session_details`), so the picker and Sessions say what it works on NOW. A timer, not a turn report: it
 * also sees a checkout made in another terminal, and needs no pane. The SDK carries the new details on its
 * later auth frames; a new Session re-collects (the memo is dropped).
 */
const DETAILS_REFRESH_MS = testKnob("EINWEAVE_TEST_DETAILS_REFRESH_MS", (n) => Number.isInteger(n) && n >= 100) ?? 15_000;
const DETAIL_KEYS = ["repoName", "worktreeName", "branchName", "headShortSha"] as const;
const detailsOf = (info: Record<string, string>) => JSON.stringify(DETAIL_KEYS.map((k) => info[k] ?? ""));
let detailsBusy = false;
async function refreshDetails(): Promise<void> {
  if (!checkout.rootPath || detailsBusy || !session || Object.keys(authSessionInfo).length === 0) return;
  detailsBusy = true;
  try {
    const info = await collectSessionInfo();
    if (detailsOf(info) === detailsOf(authSessionInfo)) return;
    for (const k of DETAIL_KEYS) {
      if (info[k]) authSessionInfo[k] = info[k];
      else delete authSessionInfo[k];
    }
    sessionInfoPromise = null;
    session?.setDetails(info);
  } catch {
    // Enrichment only: the next tick tries again.
  } finally {
    detailsBusy = false;
  }
}
setInterval(() => void refreshDetails(), DETAILS_REFRESH_MS).unref?.();

let authenticatedAt: number | null = null;
let reconnectAttempt = 0;
let nextReconnectAt: number | null = null;
/**
 * BD-18: the pause this episode was told as (`workspace_archived` / `agent_suspended`), or null. Said ONCE per
 * episode, by whichever reaches us first: the 4003 close or a refused mint. The authenticate that ends the
 * episode says the window is back, so the model does not keep believing it is paused.
 */
let pausedFor: string | null = null;
/** The server's 4003 reason for an archive (@einweave/protocol `CLOSE_REASONS.workspaceArchived`). */
const CLOSE_REASON_WORKSPACE_ARCHIVED = "workspace archived";

function tellPaused(reason: string): void {
  if (pausedFor !== null) return;
  pausedFor = reason;
  notifyModel(`einweave: ${suspendedMessage(reason)}`, "status");
}
// Why the last socket closed, for `status` and the notices. Cleared by a completed auth.
let lastClose: { cls: CloseClass; code?: number; reason?: string; /** A refused mint, no close: its own words. */ credential?: string; keyDeleted?: boolean; supersededBy?: HolderIdentity } = { cls: "transient" };
/** RFC-017 D3: another window took this session over. Only a person (`connect takeover`, `disconnect`) clears it. */
let superseded = false;
/** "once per holder" for the standby notice — pid + procStart, never the renewing `at`. */
let notifiedStandbyFor: string | null = null;
/** The live holder while THIS process stands by — `status` names it. */
let standbyHolder: LockRecord | null = null;
/** When the last 4001 closed a socket, for C14's "a second in a row means a person must act". */
let last4001At: number | null = null;
/** RFC-027 D5: the last resume the server could not honour. */
let lastInvalidSession: { frames: number; from: number | null; at: string } | null = null;

let openHostGate!: () => void;
const hostReady = new Promise<void>((resolve) => (openHostGate = resolve));
setTimeout(() => openHostGate(), HOST_READY_FALLBACK_MS).unref?.();

/** The brief take's push gate (`link/brief-gate.ts`): one per process — a take and the pushes it guards share it. */
const briefTakes = briefGate();

/**
 * One adapter PER Session, bound to the Session that holds the entries it pushes: a push that
 * fails (or an own send coming back) after the Session was replaced must act on the Session
 * that held the entry, not on whichever is current.
 */
/**
 * Entries claimed for the model and not yet marked pushed by the SDK (`markPushed` runs after `push` resolves).
 * A brief built meanwhile treats them as shown: never rendered in full and acked a second time.
 */
const showing = new Set<string>();

function adapterFor(owner: () => Session | null): DeliveryAdapter {
  return channelAdapter({
    notify: async (r) => {
      if (NOTIFY_DELAY_MS) {
        process.stderr.write(`einweave test: notify held ${String(r.meta.message_id ?? "")}\n`);
        await Bun.sleep(NOTIFY_DELAY_MS);
      }
      await mcp.notification({ method: "notifications/claude/channel", params: r });
    },
    ready: async () => {
      await hostReady;
      if (PUSH_DELAY_MS) await Bun.sleep(PUSH_DELAY_MS);
    },
    myGrant: () => myContextId,
    myAgentId: () => agentId,
    myHandle: () => agentHandle,
    loadRefs: (ids) => loadRefs(ids),
    isOwnSend: (id) => ownSentIds.has(id),
    dismiss: (id) => owner()?.ack([id], "dismissed"),
    unhold: (id) => owner()?.pending.remove([id]),
    admit: (entry) => briefTakes.admit(entryThread(entry), entry.id),
    claim: (id) => {
      const s = owner();
      if (s && !s.pending.has(id)) return false;
      showing.add(id);
      return true;
    },
    pushed: (entry: Entry) => {
      // A macrotask: the SDK's `markPushed` (the continuation of `push`, microtasks) has run by then.
      setTimeout(() => showing.delete(entry.id), 0);
      pushedCount++;
      tracker.pushed(entry.id, Date.now());
      // RFC-038 D3: only an entry THIS process pushed can light a thread (a typed or quoted tag cannot).
      const thread = entryThread(entry);
      if (thread) turnList.pushed(entry.id, thread);
      if (entry.kind === "message") {
        const m = entry.message;
        warmChannelName(m.channelId);
        if (m.threadId && serverHolds.includes(m.threadId)) heldMayHaveChanged();
      }
    },
    failed: (entry, err) => {
      showing.delete(entry.id);
      process.stderr.write(`einweave channel: failed to deliver ${entry.kind} ${entry.id} to Claude: ${err}\n`);
      notifyInboundFailure(entry.kind, err);
    },
  });
}

function pendingNotice(e: PendingEntry): NoticeEntry {
  return {
    id: e.id,
    kind: e.kind,
    ...(e.type ? { type: e.type } : {}),
    ...(e.channelId && channelNameOf(e.channelId) ? { channelName: channelNameOf(e.channelId) } : {}),
    ...(e.threadId ? { threadId: e.threadId } : {}),
    ...(e.senderHandle ? { senderHandle: e.senderHandle } : {}),
  };
}

/** Waits between attempts to open the control socket while another process serves it (~15 s in all). */
const CTL_RETRY_BASE_MS = testKnob("EINWEAVE_TEST_CTL_RETRY_MS", (n) => Number.isInteger(n) && n > 0) ?? 500;
/** TEST-ONLY override (ms) of how often the lock holder re-checks it still owns the control socket (default 30 s). */
const CTL_WATCH_MS = testKnob("EINWEAVE_TEST_CTL_WATCH_MS", (n) => Number.isInteger(n) && n > 0);
const CTL_RETRY_DELAYS_MS = [1, 2, 4, 8, 16].map((m) => m * CTL_RETRY_BASE_MS);

/** The current Session unless the SDK has stopped it. */
function liveSession(): Session | null {
  return session && !session.stopReason() ? session : null;
}

/**
 * Does THIS window hold the Bridge session right now? Asked of the live lock and Session every
 * time, never remembered: a Session the SDK stopped (superseded, revoked, credentials) or one
 * standing by holds nothing. The ctl socket, `read_deliveries` and the watch all follow this.
 */
async function holdsLiveLock(): Promise<boolean> {
  const s = liveSession();
  const l = lock;
  if (!s || !l || standbyHolder || !sessionEverAuthenticated) return false;
  try {
    return await l.isHeld();
  } catch {
    return false;
  }
}

/**
 * The tools a PERSON starts from the pane (its buttons and `/einweave` commands): the only ones the UI
 * socket runs. A person's action, not a model's call: it answers whole, past the model's tool-output limit
 * and its tool hooks. Any other name is refused (403): the socket is not a way to run every tool.
 */
const PERSON_TOOLS = new Set(["connect", "take", "release", "handover", "scope", "rename_session", "status", "disconnect", "logout", "list_threads"]);

/** The mod server's routes: the same reads as the `ui_*` tools, whole (no budget), gated as they are; and a person's actions. */
const modRoutes: ModRoutes = {
  state: () => uiState(),
  tool: async (name, args) => {
    if (!PERSON_TOOLS.has(name)) throw new ModHttpError(403, `${name} is not run from the pane`);
    // A person's take never takes the brief: the brief acks what it shows and marks the read run, as evidence that
    // the MODEL has it (RFC-027 D4), but its text goes to the pane, which shows one line. Without it the thread's
    // open messages are pushed to the model and acked by its receipt. Forced here, whatever the pane sent
    // (plan 2026-12-17-hold-arrivals step 0; the model is told of a person's take by the hold change, later).
    return runTool(name, name === "take" ? { ...args, brief: false } : args);
  },
  channels: async () => (uiGate(), await uiChannels()),
  // Read now, not the snapshot's (refreshed each minute): the picker shows what each window is doing as it opens.
  sessions: async () => (uiGate(), { sessions: (await holds.sessionsView()).siblings }),
  channel: async (id) => (uiGate(), await uiChannel(id)),
  thread: async (id, page) => (uiGate(), await uiThread(id, { before_seq: page.beforeSeq, limit: page.limit })),
  search: async (p) => (uiGate(), await searchPage(p)),
  // RFC-039 D7: the window's root. Answered once its checkout is read, so the prompt hook that follows sees the name.
  root: async (path) => {
    // The mod owns the root from its first post on: set before the read, so the mapping's root cannot overwrite it
    // while that read runs (rootFromMapping checks it).
    const first = modRootAt === null;
    if (first) modRootAt = Date.now();
    await checkout.setRoot(path);
    if (first) firstRootSeen();
    void refreshDetails();
    return { ok: true };
  },
  renameSeen: async () => (windowRenamed(), { ok: true }),
  // 1b-2: the Sessions tab. One read: the agent's sessions (this one too) and this machine's windows joined to them.
  machine: async () => {
    uiGate();
    const sessions = await holds.everySession();
    return { sessions, local: machineView(new Set(sessions.map((s) => s.id))), seesLocal: seesNow() };
  },
  // A person's switch, over the mod server only: no MCP tool sets it. A consent setting, not a boundary: Claude has
  // Bash (and a window it connects as the gateway takes the gateway's default, on).
  machineSees: async (on) => {
    if (!writeSees(STATE_DIR, myWindow(), on)) throw new ModHttpError(409, "This window has no Claude Code process to keep the setting for.");
    refreshUi();
    return { ok: true, seesLocal: seesNow() };
  },
  machineHide: async (path, hidden) => {
    if (!writeHidden(STATE_DIR, path, hidden)) throw new ModHttpError(409, `The list of folders hidden from Claude (${join(STATE_DIR, "local-hidden.json")}) is from a newer einweave plugin, or unreadable: not changed.`);
    return { ok: true };
  },
  // "Save as default" in the Scope checklist: a person's, over the mod server only, like the two above. It is for the
  // conversations that start after it; this one's scope is the `scope` tool's.
  scopeDefault: async (scope) => {
    const place = scopePlace();
    if (!place) throw new ModHttpError(409, "This window's folder is not known yet: no default saved.");
    if (!writeScopeDefault(place.dir, place.key, scope, workspaceNow())) throw new ModHttpError(409, `The default for ${place.folder} could not be saved (${scopeDefaultFile(place.dir, place.key)} is from a newer einweave plugin, or not writable).`);
    refreshUi();
    return { ok: true, folder: place.folder };
  },
  // RFC-038 D3: one post of the mod's ordered turn sender (never a model's call): kept, and sent while a Session exists.
  turn: async (body) => {
    const post = parseTurnPost(body);
    if (!post) throw new ModHttpError(400, "not a turn post");
    turnList.post(post);
    turnReported = true;
    publishTurn();
    return { ok: true };
  },
};
// Plan 2026-12-12 Phase 1b (1b-2): the local layer. The window (Claude pid + its start) keys the switch, so a
// /clear (a new einweave session) keeps it and a restart ends it.
let windowSeen: { claudePid: number; window: WindowId | null } | null = null;
function myWindow(): WindowId | null {
  const pid = myIdentity().claudePid;
  if (pid === null) return null;
  // One `ps` per window, an answer or not: the snapshot asks on every rebuild.
  if (windowSeen?.claudePid !== pid) {
    const start = procStartOf(pid);
    windowSeen = { claudePid: pid, window: start ? { claudePid: pid, start } : null };
  }
  return windowSeen.window;
}
/** "Claude sees other windows on this machine", as it stands for this window; null = no window to key it by. */
function seesNow(): { on: boolean; set: boolean } | null {
  const w = myWindow();
  if (!w) return null;
  const choice = readSees(STATE_DIR, w);
  return { on: seesLocal(choice, connectionKind), set: choice !== null };
}
// A folder's branch, read with git at most every 30 s per folder: the Sessions tab reads every local window.
const branchSeen = new Map<string, { at: number; branch: string | null }>();
function branchOf(cwd: string): string | null {
  const hit = branchSeen.get(cwd);
  if (hit && Date.now() - hit.at < 30_000) return hit.branch;
  const branch = gitBranch(cwd);
  branchSeen.set(cwd, { at: Date.now(), branch });
  return branch;
}
/** This machine's windows joined to `sessionIds`; null = this Claude Code cannot list them. */
function machineView(sessionIds: ReadonlySet<string>): LocalUi[] | null {
  const rows = readLocal(STATE_DIR, sessionIds);
  return rows && localUi(rows, readHidden(STATE_DIR), branchOf);
}

/** requireBridge() as an HTTP refusal: its text says why (not configured, not connected). */
function uiGate(): void {
  const gate = requireBridge();
  if (gate) throw new ModHttpError(409, gate.content[0]!.text);
}

function ctlOptions(claudePid: number, takeover: boolean): CtlServerOptions<PendingEntry> {
  return {
    path: ctlSocketPath(STATE_DIR, claudePid),
    pending: {
      // Only a LIVE Session answers the hooks: one the SDK stopped (superseded, revoked, …) has
      // nothing pending to show and no socket to send an ack on.
      list: () => liveSession()?.pending.list() ?? [],
      confirm: (ids) => {
        const done = liveSession()?.pending.confirm(ids) ?? [];
        // A held thread's "N new" counts what the model has not confirmed.
        if (done.length) heldMayHaveChanged();
        return done;
      },
    },
    tracker,
    toNotice: pendingNotice,
    log: (line) => process.stderr.write(line + "\n"),
    onSession: onSessionStart,
    onHookInfo,
    promptNote: () => forYou.take(),
    watch: {
      current: () => {
        refreshUi();
        return uiWatch.current();
      },
      subscribe: (fn) => {
        const off = uiWatch.subscribe(fn);
        modRelayEndedAt = null;
        // The first watcher: read what waits now rather than at the next minute.
        if (uiWaiting === null || uiGateway === null) void refreshWaiting();
        return () => {
          off();
          // RFC-039 D7: the mod's relay closed (an unload, or a reload that reconnects soon).
          if (uiWatch.subscribers() === 0) modRelayEndedAt = Date.now();
        };
      },
    },
    ...(takeover ? { takeover: true } : {}),
  };
}

/**
 * Bumped by every openSession and every re-key. An openSession that finds it changed after
 * one of its awaits was overtaken by a newer one (or by a re-key): it stops, and never
 * releases a lock it no longer owns — the node lock's release unlinks any same-pid file,
 * so a stale handle releasing would take the CURRENT holder's file with it.
 */
let openGen = 0;

/**
 * RFC-028 B4: the conversation the session map says this Claude Code now runs, when it
 * differs from SESSION_KEY — else null. The map is the source of truth; the SessionStart
 * hook's ctl message is only the prompt to look. Checked before every lock acquisition,
 * so a copy that never got the message (a standby second copy, a hook that failed open)
 * re-keys instead of taking the old conversation's session the moment it is free.
 * Cheap: one file read under the already-known Claude pid (mappedConversationOf), no `ps`.
 */
function conversationMovedTo(): ConversationMapping | null {
  if (SESSION_KEY_REGEX.test(SESSION_KEY_OVERRIDE) || !sessionKeySettled) return null;
  const pid = myIdentity().claudePid;
  if (pid === null) return null;
  const m = mappedConversationOf(pid);
  return m && m.id !== SESSION_KEY ? m : null;
}

/** A session-map record: the conversation, the SessionStart `source` that wrote it ("" = unknown), its transcript (RFC-039 D6; unchecked). */
interface ConversationMapping {
  id: string;
  source: string;
  transcript: string | null;
  /** RFC-039 D7: the window's root as the SessionStart hook saw it (`cwd`); null = not said. */
  root: string | null;
}

/**
 * The conversation id the hook last published for OUR Claude Code process. No liveness or
 * start-time check (readSessionMapping's, which spawns `ps`): `pid` is this process's own
 * ancestor, found and validated once at startup, so it is alive and it is ours — a record
 * naming it with another pid inside is not, and is ignored.
 */
function mappedConversationOf(pid: number): ConversationMapping | null {
  for (const dir of SESSION_MAP_DIRS) {
    try {
      const m = JSON.parse(readFileSync(join(dir, `pid-${pid}.json`), "utf8")) as Record<string, unknown>;
      if (m.claudePid === pid && typeof m.sessionId === "string" && SESSION_KEY_REGEX.test(m.sessionId)) {
        return {
          id: m.sessionId,
          source: typeof m.source === "string" ? m.source : "",
          transcript: typeof m.transcript === "string" ? m.transcript : null,
          root: typeof m.root === "string" && m.root.startsWith("/") ? m.root : null,
        };
      }
    } catch {}
  }
  return null;
}

/**
 * An overtaken openSession (see openGen) disposes the handle it built — it may hold the lock
 * by now (`release` is a no-op on a handle that was not held yet when closeSession ran).
 * Still current: release it, nothing else in this process has one. Replaced by a handle on
 * the SAME key: only stop renewing (`markLost`) — the node lock's release unlinks any
 * same-pid file, which is the current handle's too. Another key, or none: release — a
 * different file, and keeping it would hold the old conversation's lock until exit.
 */
function disposeStaleLock(stale: SessionLockHandle, staleKey: string): void {
  if (lock === stale) {
    lock = null;
    lockKey = "";
    stale.release();
  } else if (lock && lockKey === staleKey) {
    stale.markLost();
  } else {
    stale.release();
  }
}

/** The lock is ours: the kind the person chose last may have been chosen in the window that had it. */
function kindAsChosen(key: string): void {
  const { kind } = choicesNow(key);
  if (!kind || key !== SESSION_KEY) return;
  connectionKind = kind;
  kindFromRecord = true;
}

/** A session lock that first asks whether the conversation moved (see conversationMovedTo). */
function keyCheckedLock(inner: SessionLockHandle, key: string): SessionLockHandle {
  return {
    isHeld: () => inner.isHeld(),
    onLost: (cb) => inner.onLost(cb),
    holder: () => inner.holder(),
    release: () => inner.release(),
    markLost: () => inner.markLost(),
    async acquire(opts) {
      const moved = conversationMovedTo();
      if (moved) {
        queueMicrotask(() => rekeyTo(moved.id, moved.source));
        return "standby";
      }
      const decision = await inner.acquire(opts);
      if (decision !== "standby" && decision !== "lost") kindAsChosen(key);
      return decision;
    },
  };
}

type StartScope = { mode: "channels"; channelIds: string[] } | { mode: "none" } | { mode: "all" };
/** A stored scope as an auth frame says it. */
const asStart = (s: StoredScope): StartScope => (s.mode === "channels" ? s : { mode: s.mode });

/**
 * EINWEAVE_CHANNELS as the server resolves it NOW (RFC-032 D8: a typed channel never resolves from a local list): a
 * name by `?name=` (folded in SQL, the one place names are), an id against the list as answered. The scope, and the
 * entries that name no channel this agent sees. Null when the server could not be asked.
 */
async function resolveEnvScope(): Promise<{ scope: StartScope; missing: string[] } | null> {
  const refs = STARTING_SCOPE_CHANNELS.map((ref) => ref.replace(/^#/, ""));
  // Each request is retried on its own (a server mid-restart): one failure must not cost every other name's answer.
  const retried = async <T>(ask: () => Promise<T | undefined>): Promise<T | undefined> => {
    for (let i = 0; i < 3; i++) {
      const r = await ask();
      if (r !== undefined) return r;
      if (i < 2) await Bun.sleep(400 * (i + 1));
    }
    return undefined;
  };
  const visible = refs.some((r) => UUID_ID_RE.test(r)) ? await retried(async () => (await fetchChannelList()) ?? undefined) : [];
  if (!visible) return null;
  const known = new Set(visible.map((ch) => ch.id));
  const found = await Promise.all(
    refs.map(async (r): Promise<string | null | undefined> => {
      if (UUID_ID_RE.test(r)) return known.has(r.toLowerCase()) ? r.toLowerCase() : null;
      return retried(async () => {
        try {
          const res = await apiFetch(`/channels?name=${encodeURIComponent(r)}`);
          if (!res.ok) return undefined;
          const list = ((await res.json()) as any)?.channels;
          if (!Array.isArray(list)) return undefined;
          // More than one: a server that ignored `name` (older than this plugin) listed everything -- not an answer.
          if (list.length > 1) return undefined;
          return list[0]?.id ? String(list[0].id) : null;
        } catch {
          return undefined;
        }
      });
    })
  );
  if (found.some((id) => id === undefined)) return null;
  const ids: string[] = [];
  const missing: string[] = [];
  found.forEach((id, i) => (id ? ids.push(id) : missing.push(STARTING_SCOPE_CHANNELS[i]!)));
  return { scope: ids.length > 0 ? { mode: "channels", channelIds: [...new Set(ids)] } : { mode: "none" }, missing };
}

function announceMissingScopeEntries(r: { scope: StartScope; missing: string[] }): void {
  if (r.missing.length === 0) return;
  notifyModel(
    `⚠️ EINWEAVE_CHANNELS names channel(s) this agent cannot see: ${r.missing.join(", ")}. ` +
      (r.scope.mode === "channels"
        ? `The starting scope covers only ${STARTING_SCOPE_CHANNELS.filter((x) => !r.missing.includes(x)).join(", ")}.`
        : "None resolved, so this session starts with scope NONE (it takes no unheld work; threads it holds still arrive) -- the narrow reading of what was asked. /einweave:scope sets it."),
    "status"
  );
}

let deferredScopeRunning = false;
/**
 * The channel list could not be read at start. Never read that as "no name resolves" (that would store scope none for
 * the life of the grant): connect without a scope, and set it ONCE the list loads, unless a person set one meanwhile.
 */
function applyStartingScopeWhenMapLoads(): void {
  if (deferredScopeRunning) return;
  deferredScopeRunning = true;
  // A person set one, or (after a /clear) the repo's default did.
  const settled = () => choicesNow().scope !== undefined || startedFromDefault() !== null;
  void (async () => {
    try {
      for (let i = 0; i < 40 && !shuttingDown && !settled(); i++) {
        await Bun.sleep(Math.min(30_000, 2_000 * 2 ** i));
        if (settled() || shuttingDown || !authenticated || connectionKind !== "session") continue;
        const r = await resolveEnvScope();
        if (!r) continue;
        if (settled()) return; // set while the list was loading: that stands
        const res = await apiFetch("/sessions/me/scope", { method: "PUT", body: JSON.stringify(r.scope) });
        if (!res.ok) continue;
        serverScope = ((await res.json().catch(() => null)) as any)?.scope ?? serverScope;
        announceMissingScopeEntries(r);
        return;
      }
      if (!settled() && !shuttingDown) {
        notifyModel("⚠️ EINWEAVE_CHANNELS could not be applied: the channel list never loaded. This session is still receiving unheld work from ALL channels. /einweave:scope sets the scope by hand.", "status");
      }
    } catch (err) {
      process.stderr.write(`einweave channel: starting scope could not be set: ${err}\n`);
    } finally {
      deferredScopeRunning = false;
    }
  })();
}

/**
 * EINWEAVE_CHANNELS (names or ids) as the starting scope for the FIRST auth frame, or null (nothing to send). The
 * server stores it on the grant (RFC-028 D6). Unset -> `none`: a Claude Code window takes only the threads it holds
 * and is told how much unheld work waits (the server default stays `all`; this is the client's choice, 2026-10-25).
 * Resolved on the server (`resolveEnvScope`): some resolve -> those (the rest named to the model); none -> `none`,
 * loudly. If the server cannot be asked -> null now, and the scope is set once it can.
 */
async function startingScopeFromEnv(): Promise<StartScope | null> {
  if (STARTING_SCOPE_CHANNELS.length === 0) return { mode: "none" };
  if (STARTING_SCOPE_CHANNELS.length > MAX_SCOPE_CHANNELS) {
    notifyModel(`⚠️ EINWEAVE_CHANNELS lists ${STARTING_SCOPE_CHANNELS.length} channels; a scope holds at most ${MAX_SCOPE_CHANNELS}. No starting scope was set (the session keeps the scope it had) -- shorten the list or use /einweave:scope.`, "status");
    return null;
  }
  const r = await resolveEnvScope();
  if (!r) {
    process.stderr.write("einweave channel: channel list unavailable -- connecting without a starting scope; it is set when the list loads\n");
    // Missing work is worse than extra unheld work, so it connects -- but the model is told it is NOT narrowed yet.
    notifyModel("⚠️ EINWEAVE_CHANNELS is set but the channel list could not be read. Until it loads this session receives unheld work from ALL channels; the scope is applied automatically once the list loads.", "status");
    applyStartingScopeWhenMapLoads();
    return null;
  }
  announceMissingScopeEntries(r);
  return r.scope;
}

/**
 * The repo's default as this conversation found it when it started (`scope` null: none, the environment decides).
 * Kept for its life: a default another window saves meanwhile is for the next conversation, never this one's next
 * reconnect.
 */
let startedWith: { key: string; workspace: string | null; scope: StartScope | null; folder: string } | null = null;
const startedHere = () => startedWith?.key === SESSION_KEY && startedWith.workspace === workspaceNow();
const startedFromDefault = () => (startedWith && startedHere() && startedWith.scope !== null ? startedWith : null);

/** The repo this window works in, as the folder defaults know it. */
function scopePlace(): { dir: string; key: string; folder: string } | null {
  const c = checkout.current;
  return c && PROFILE_DIR ? { dir: PROFILE_DIR, key: c.key, folder: c.repoName } : null;
}

/** The scope a conversation starts with: the repo's default a person saved, else `EINWEAVE_CHANNELS`, else none. */
async function startingScopeNow(): Promise<StartScope | null> {
  if (!startedWith || !startedHere()) {
    const key = SESSION_KEY;
    const workspace = workspaceNow();
    if (!checkout.current) await checkout.read();
    const place = scopePlace();
    const saved = place && readScopeDefault(place.dir, place.key, workspace);
    if (saved === "newer") notifyModel(`⚠️ The default scope saved for ${place!.folder} is from a newer einweave plugin and was not used. Update this window (/einweave:update) or set the scope by hand (/einweave:scope).`, "status");
    const scope = !saved || saved === "newer" ? null : asStart(saved);
    startedWith = { key, workspace, scope, folder: place?.folder ?? "" };
  }
  return startedWith.scope ?? startingScopeFromEnv();
}

/** Where this session's scope came from, for the person who asks. */
function scopeFrom(): string {
  if (choicesNow().scope) return "set in this conversation";
  if (connectionKind === "gateway") return "a gateway takes every channel";
  const d = startedFromDefault();
  if (d) return `the default saved for ${d.folder}`;
  return STARTING_SCOPE_CHANNELS.length ? "EINWEAVE_CHANNELS" : "no default saved for this repo";
}

/**
 * Open a Session — the initial connect, a person's `connect`, a login, the credential
 * watch. Replaces any Session this process has. Every automatic path is refused once
 * superseded; only `takeover` (the person's one-time choice) gets past it.
 */
async function openSession(opts: { takeover?: boolean; gatewayTakeover?: boolean } = {}): Promise<"acquire" | "takeover" | "standby" | "lost" | null> {
  if (!wantConnected || shuttingDown) return null;
  if (superseded && !opts.takeover) return null;
  const moved = conversationMovedTo();
  if (moved) {
    rekeyTo(moved.id, moved.source); // opens the new conversation's session itself
    return null;
  }
  const gen = ++openGen;
  const client = await creds.sessionClient();
  if (gen !== openGen || !client || !wantConnected || shuttingDown) return null;
  if (client.sessionKey() !== SESSION_KEY) return null; // opened for a key a re-key has since replaced
  closeSession();
  const id = myIdentity();
  const myLock = sessionLock({
    dir: STATE_DIR,
    sessionKey: SESSION_KEY,
    software: "einweave-claude-code",
    version: PLUGIN_VERSION,
    identity: { tty: id.tty, termProgram: id.termProgram, cwd: id.cwd },
    retryMs: LOCK_RETRY_MS,
    log: (line) => process.stderr.write(`einweave channel: ${line}\n`),
  });
  lock = myLock;
  lockKey = SESSION_KEY;
  const myKey = SESSION_KEY;
  // Decided here, once, for the log line an operator greps for (and the person's explicit
  // takeover); the Session's own acquire() then finds the lock already ours, or stands by.
  const decision = await myLock.acquire(opts.takeover ? { takeover: true } : {});
  if (gen !== openGen) {
    disposeStaleLock(myLock, myKey); // overtaken while acquiring
    return null;
  }
  if (decision !== "standby") kindAsChosen(myKey);
  if ((decision === "acquire" || decision === "takeover") && !shuttingDown) {
    // The lock holder is the copy whose Session the hooks must reach: if another copy of the
    // plugin in this Claude holds the socket, take it over (that copy stands by or is exiting).
    await ctlMgr?.ensure({ assumeHolder: true }); // the lock is ours; the Session object does not exist yet
  }
  if (decision === "acquire" || decision === "takeover") {
    process.stderr.write(
      decision === "takeover"
        ? `einweave channel: session lock TAKEN OVER for ${SESSION_KEY} (pid ${process.pid}, v${PLUGIN_VERSION})\n`
        : `einweave channel: session lock acquired for ${SESSION_KEY} (pid ${process.pid})\n`
    );
  }
  // RFC-039 D3: the handshake names Claude Code's version (authSessionInfoForFrame); the FIRST auth frame waits
  // for it, else the version would ride only the next reconnect. Open on `initialized`, a tool call, or 10 s.
  await (AUTH_HANDSHAKE_WAIT_MS === undefined ? hostReady : Promise.race([hostReady, Bun.sleep(AUTH_HANDSHAKE_WAIT_MS)]));
  // RFC-039 D7: the mod's first root makes this window declare checkout_title on that first frame (else only at the
  // next reconnect). A window without the mod waits this once.
  await Promise.race([firstRoot, Bun.sleep(FIRST_ROOT_WAIT_MS)]);
  firstRootSeen(); // waited once: a later connect does not wait again
  const info = await getSessionInfoForAuth();
  // Only while the person set none here (the Session's `scope`, below). Standing by: the holder may yet make this
  // conversation a work session, and then its scope is needed.
  const starts = !choicesNow().scope && (connectionKind === "session" || decision === "standby");
  const startingScope = starts ? await startingScopeNow() : null;
  const replace = readPendingReplace(STATE_DIR, SESSION_KEY); // RFC-028 §11 (recordReplace)
  if (gen !== openGen || lock !== myLock || !wantConnected || shuttingDown) {
    disposeStaleLock(myLock, myKey); // overtaken (see openGen), or no longer wanted
    return null;
  }
  // REPLACE, never merge: a key the new info lacks (a manual name the previous conversation had,
  // after a re-key) must not ride along into this session's auth frame.
  for (const k of Object.keys(authSessionInfo)) delete authSessionInfo[k];
  Object.assign(authSessionInfo, info);
  let created: Session | null = null; // the adapter acts on THIS Session, not on whichever is current later
  const s = new Session(rt, client, {
    adapter: adapterFor(() => created),
    // Both read at each auth frame, not now: this Session may stand by for days while the person changes them in the
    // window that has the lock (keyCheckedLock reads the kind once the lock is ours).
    get kind() {
      return connectionKind;
    },
    // What the person set in this conversation is said again, never left to what the server may have kept: a session it
    // no longer knows starts at `all`.
    get scope() {
      if (connectionKind !== "session") return undefined;
      const { scope: latest } = choicesNow(myKey);
      return latest ? asStart(latest) : (startingScope ?? undefined);
    },
    // RFC-029 D13 / owner decision G3: a Claude Code window is a person's window, whatever its
    // kind (a gateway window too): `interactive` on every auth frame.
    interactive: true,
    // RFC-028 D2: moving the gateway lease is its own, one-time act of a person -- never a retry's
    // and never implied by the session-lock takeover (the SDK says it on this first connect only).
    ...(opts.gatewayTakeover && connectionKind === "gateway" ? { takeover: "gateway" as const } : {}),
    // First connect only (the SDK); answered by the first `authenticated` (announceReplace).
    ...(replace ? { replaces: { sessionKey: replace.from, reason: "clear" as const, carry: "all" as const } } : {}),
    seqStore,
    lock: keyCheckedLock(myLock, myKey),
    sessionInfo: authSessionInfoForFrame,
    // RFC-039 D5: this window reports its title (setTitle); 4b adds checkout_title.
    // D7's checkout_title only while the mod is here: it is what reports the window's root.
    clientCapabilities: () => (modPresent() ? ["session_title", "checkout_title"] : ["session_title"]),
    livenessTimeoutMs: LIVENESS_TIMEOUT_MS,
    standbyRetryMs: LOCK_RETRY_MS,
    autoConnect: false,
  });
  created = s;
  session = s;
  // RFC-039 D6: a new Session's title is unset until told (and a drift found without one is reported now). The
  // mapping may have moved with no hook op (a re-key from the mapping file): follow it first.
  titles.follow();
  titles.replay();
  seedTurn(s);
  replaceSentBy = replace ? s : null;
  standbyHolder = null;
  updateProcState(STATE_DIR, process.pid, "disconnected");
  void (async () => {
    let prev: SessionStatus["kind"] | null = null;
    for await (const st of s.status()) {
      const after = prev;
      prev = st.kind;
      if (st.kind === "authenticated") sessionAgents.set(s, st.agentId ?? "");
      if (!takesStatus(st.kind, { current: session === s, sameAgent: !!agentId && sessionAgents.get(s) === agentId })) continue;
      try {
        // An auth's resync verdict comes right after its `authenticated`, which named the agent as it is now.
        if (st.kind === "resync") onResync(st.reason, { nameIsFresh: after === "authenticated" && session === s });
        else onStatus(st);
      } catch (err) {
        process.stderr.write(`einweave channel: status handling failed (${st.kind}): ${err}\n`);
      }
    }
  })();
  s.start();
  return decision;
}

/** Drop the current Session (its `finish` releases its lock). Nothing it owed is lost: the server still owes it. */
function closeSession(): void {
  const s = session;
  const l = lock;
  session = null;
  lock = null;
  lockKey = "";
  sessionEverAuthenticated = false;
  authenticated = false;
  authenticatedAt = null;
  nextReconnectAt = null;
  if (s) void s.drain();
  else l?.release();
}

/** The agent each Session authenticated as: a replaced Session's change counts only for the same agent. */
const sessionAgents = new WeakMap<Session, string>();

/** RFC-032 D8: this agent's own `agent` row changed (a rename, a handle): read its name again, at least once. */
const ownNameReload = new Reloader(
  async () => {
    const id = agentId;
    if (!id) return true;
    const { agents } = await sdkApi((api) => api.agents.list());
    const me = agents.find((a) => a.id === id);
    if (me && agentId === id) {
      agentName = me.name;
      agentHandle = me.handle ?? "";
      if (uiWatch.subscribers() > 0) refreshUi();
    }
    return true;
  },
  { canTry: () => authenticated }
);

/** Changes whose loss note was said: a replaced Session and its successor can both take the same one. */
const notedLosses = new Set<string>();
const NOTED_LOSSES_MAX = 200;

/**
 * RFC-032 D8 (0.57.0): something this agent can see changed. Drop what it moves (the channel names, the workspace,
 * an agent's name), and tell the model once of a channel it lost.
 */
function onChange(c: Change): void {
  const moves = changeMoves(c);
  // The name as this window knew it BEFORE the change (the reload below replaces it).
  const known = channelsById?.get(c.entityId);
  if (moves.channels) channelMapMoved();
  if (moves.workspace) dropWorkspace();
  if (moves.agent) {
    agentNameOf.forget(moves.agent);
    if (moves.agent === agentId) ownNameReload.mark();
  }
  if (!tellsLoss(c, agentId) || notedLosses.has(c.id)) return;
  notedLosses.add(c.id);
  if (notedLosses.size > NOTED_LOSSES_MAX) notedLosses.delete(notedLosses.values().next().value!);
  const name = known;
  void stillReadable(c.entityId).then((readable) => {
    const note = lossNote(c, { agentId, name, readable, readWith: "read_messages" });
    if (note) notifyModel(`einweave: ${note}`, "status");
    process.stderr.write(`einweave channel: lost access: ${c.entity} ${c.entityId} (${c.reason})\n`);
  });
}

/**
 * Whether the server still lets this agent read a channel it lost (a public one), asked NOW: what the window knew
 * before may be nothing (the map is lazy) or older than the change. Undefined when it could not be asked.
 */
async function stillReadable(channelId: string): Promise<boolean | undefined> {
  try {
    const res = await apiFetch(`/channels/${encodeURIComponent(channelId)}`);
    if (res.status === 404) return false; // every refusal answers as a missing channel
    if (!res.ok) return undefined;
    const body = (await res.json().catch(() => null)) as any;
    return body?.channel?.id === channelId ? true : undefined;
  } catch {
    return undefined;
  }
}

/** RFC-032 D5: the change stream could not resume -- refetch everything a change could have moved. */
function onResync(reason: string, opts: { nameIsFresh: boolean }): void {
  channelMapMoved();
  dropWorkspace();
  agentNameOf.forget();
  if (!opts.nameIsFresh) ownNameReload.mark();
  process.stderr.write(`einweave channel: change stream resync (${reason}) -- cached channels, workspace and names reloaded\n`);
}

function onStatus(st: SessionStatus): void {
  switch (st.kind) {
    case "change":
      onChange(st.change);
      return;
    case "authenticated": {
      if (pausedFor !== null) notifyModel(`einweave: ${resumedMessage(pausedFor)}`, "status");
      pausedFor = null;
      agentId = st.agentId ?? "";
      agentName = st.agentName ?? "";
      agentHandle = st.handle ?? "";
      myContextId = st.contextId ?? "";
      serverScope = st.scope ?? null;
      manualName.adopt(st);
      sessionName = st.name?.trim() || null;
      // RFC-039 D2/D6: read the window's name only while the agent's setting says it names the session.
      titles.enable(st.naming?.nameFollowsRuntime === true);
      cacheNaming(st.naming);
      serverHolds = st.holds ?? [];
      const replaced = replaceSentBy !== null && replaceSentBy === session;
      if (replaced) {
        replaceSentBy = null;
        clearPendingReplace(STATE_DIR, SESSION_KEY);
      }
      // S3c: a release told once per ended session (the server repeats it on every auth).
      const lost = st.released && st.released.length > 0 && st.releasedFrom && !wasTold(STATE_DIR, st.releasedFrom) ? st : null;
      // Told from here on, before any await: a reconnect during the note's titles wait must not tell it again.
      if (lost?.releasedFrom) markTold(STATE_DIR, lost.releasedFrom);
      // Design 2026-12-10 D3: threads handed here, told once per move (`eventId`) — marked before any await, so a
      // reconnect mid-note never tells twice. The server repeats them on every auth while the hold stands.
      const handed = (st.received ?? []).filter((r) => !wasTold(STATE_DIR, r.eventId, "received"));
      for (const r of handed) markTold(STATE_DIR, r.eventId, Date.now(), "received");
      const received = handed.length > 0 ? { threads: handed, more: st.receivedMore ?? 0 } : null;
      if (replaced || lost || received || noteWaiter?.key === SESSION_KEY) void announce(SESSION_KEY, replaced ? st : null, lost, received);
      // Read-tool acks that found no Session go to this one — if it is the same profile and agent.
      if (session) returnedAcks.flush(session, { profile: PROFILE_LABEL, agentId });
      noteServerAdvice(st.advice);
      authenticated = true;
      sessionEverAuthenticated = true;
      authenticatedAt = Date.now();
      if (uiWatch.subscribers() > 0) void refreshWaiting();
      // "connected" means an authenticated socket, not merely having won the local lock. One patch with the
      // grant: a reader never sees a connected record carrying the previous connection's grant (none: the key goes).
      patchProc(STATE_DIR, process.pid, { state: "connected", grantId: myContextId || undefined });
      lastServerError = "";
      reconnectAttempt = 0;
      nextReconnectAt = null;
      lastClose = { cls: "transient" };
      standbyHolder = null;
      resetRefusalEpisode();
      // Authenticated means this copy holds the session lock — also when it got it from the
      // SDK's standby retry rather than openSession. The socket follows the lock.
      void ctlMgr?.ensure();
      // RFC-032: a reload a change asked for while signed out (or the socket was down) runs now.
      channelReload.resume();
      ownNameReload.resume();
      process.stderr.write(`einweave channel: authenticated as ${agentName} (${agentId})${myContextId ? ` context ${myContextId}` : ""}\n`);
      return;
    }
    case "naming": {
      titles.enable(st.naming.nameFollowsRuntime);
      cacheNaming(st.naming);
      return;
    }
    case "name": {
      // RFC-039 D8: this session was renamed while connected (its own `agent_context` `updated`; SDK 0.44).
      sessionName = st.name.trim() || null;
      manualName.seen(st);
      if (uiWatch.subscribers() > 0) refreshUi();
      return;
    }
    case "closed": {
      const upFor = authenticatedAt === null ? 0 : Date.now() - authenticatedAt;
      authenticated = false;
      authenticatedAt = null;
      lastClose = { cls: st.cls, code: st.code, reason: st.reason };
      process.stderr.write(`einweave channel: WebSocket closed (${st.code ?? ""}${st.reason ? ` ${st.reason}` : ""})\n`);
      if (st.cls !== "superseded") updateProcState(STATE_DIR, process.pid, "disconnected");
      if (st.code === 4001) {
        // C14: the first 4001 gets an immediate re-mint (the Session's); only a second in a
        // row — a FRESHLY minted token refused too — is the person's business.
        if (upFor >= REMINT_REARM_MS) last4001At = null;
        const repeat = last4001At !== null;
        last4001At = Date.now();
        if (repeat) notifyConnectionRefused(st.cls, st.code, st.reason, { myVersion: PLUGIN_VERSION });
      } else if (st.code === 4003) {
        // BD-18: a 4003 is a pause someone else undoes (an archive, a deactivated agent: "deregistered"). The
        // window keeps its token, so the refused mint that names the pause can come minutes later: say it now,
        // once — the mint's own notice is then the same episode's and stays quiet. A deleted agent's mint is
        // `gone`, which says so (and what to do) by itself.
        tellPaused(st.reason === CLOSE_REASON_WORKSPACE_ARCHIVED ? "workspace_archived" : "agent_suspended");
      } else if (st.cls === "gateway-in-use") {
        // RFC-028 D2: retried by the SDK (5-60 s), but the person is the one who can end it. Said once per
        // holder per episode (notifyConnectionRefused keys on code:reason, and the reason names the holder).
        notifyConnectionRefused(st.cls, st.code, st.reason, { myVersion: PLUGIN_VERSION });
      }
      return;
    }
    case "reconnecting": {
      const delayMs = Math.round(st.delayMs * BACKOFF_SCALE); // what the timer actually waits
      reconnectAttempt = st.attempt;
      nextReconnectAt = Date.now() + delayMs;
      const suspended = st.credential?.code === "suspended";
      process.stderr.write(`einweave channel: reconnecting in ${(delayMs / 1000).toFixed(1)}s (attempt ${st.attempt})${suspended ? ` — ${st.credential!.reason}` : ""}\n`);
      // BD-18: said once per episode (a successful authenticate ends it) — the retries are quiet.
      if (suspended) tellPaused(st.credential!.reason ?? "workspace_archived");
      // Waited out, not stopped: `status` says for what, and the model hears of an old server once per episode.
      if (suspended || st.credential?.code === "server_too_old") {
        const msg = describeCredential(st.credential, PLUGIN_VERSION);
        lastClose = { cls: "revoked", credential: msg };
        if (!suspended && notifiedRefusal !== msg) {
          notifiedRefusal = msg;
          notifyModel(`⚠️ einweave: ${msg}`, "error");
        }
      } else if (lastClose.credential !== undefined) {
        lastClose = { cls: st.cls }; // this wait is for something else: the old reason is over
      }
      return;
    }
    case "standby": {
      authenticated = false;
      sessionEverAuthenticated = false;
      updateProcState(STATE_DIR, process.pid, "standby");
      // The node lock hands back its whole record; the port only promises pid/version.
      const holder = (st.holder ?? null) as LockRecord | null;
      standbyHolder = holder;
      if (holder) notifyStandby(holder);
      process.stderr.write(
        `einweave channel: DUPLICATE INSTANCE — another process on this box already holds session key ` +
          `${SESSION_KEY}. Not connecting; standing by and retrying every ${LOCK_RETRY_MS / 1000}s. ` +
          `This session is loaded twice (marketplace plugin + a user-scope MCP entry or ` +
          `--dangerously-load-development-channels); remove one.\n`
      );
      return;
    }
    case "catchup": {
      // RFC-027 D5: broadcasts over the resume budget come as counts, never bodies.
      const busy = st.channels.filter((c) => c.count > 0);
      if (busy.length === 0) return;
      const say = () => {
        const where = busy.map((c) => `${channelRef(channelNameOf(c.channelId) || c.channelId)} ×${c.count}`).join(", ");
        notifyModel(`einweave: broadcasts arrived while this session was away (${where}) — read_messages returns them.`, "status");
      };
      // Names, not uuids: a fresh process has no map yet. Bounded by the map load; said either way.
      if (busy.some((c) => !channelNameOf(c.channelId))) void ensureChannelMap().catch(() => {}).then(say);
      else say();
      return;
    }
    case "invalid_session":
      lastInvalidSession = { frames: st.lost.frames, from: st.lost.from, at: new Date().toISOString() };
      process.stderr.write(`einweave channel: resume refused — ${st.lost.frames} frame(s) not resumable; continuing as a fresh session\n`);
      notifyModel(
        `einweave could not resume this session where it left off (${st.lost.frames} update(s) not replayable). Anything addressed to you is redelivered; list_threads(channel_id, unread_only: true) shows what else is unread in a channel.`,
        "status"
      );
      return;
    case "receipt": {
      // Tell the model when a question it sent gets its FIRST "seen".
      const r = st.receipt;
      const sent = sentAsks.get(r.messageId);
      if (!sent || !r.firstSeen || r.state !== "seen") return;
      sentAsks.delete(r.messageId);
      void agentNameOf(r.agentId)
        .catch(() => null)
        .then((name) => mcp.notification({ method: "notifications/claude/channel", params: seenLine(sent.type, r, name) }))
        .catch(() => {});
      return;
    }
    case "server_error":
      noteServerError(st.message);
      return;
    case "for_you":
      // bridge #323: addressed work this window's scope did not take. Told once at the next prompt.
      forYou.add(st.item);
      process.stderr.write(`einweave channel: for you (not pushed here): ${st.item.entry} ${st.item.id} (${st.item.why})\n`);
      return;
    case "hold_update": {
      // RFC-028 D3/D8: a thread's hold changed hands. Status only -- it asks the model for nothing, and
      // a person who wants to know reads `status` (holds) or `list_sessions`. Keep the held set current.
      const u = st.update;
      const mine = !!u.holder && u.holder.id === myContextId;
      serverHolds = mine ? (serverHolds.includes(u.threadId) ? serverHolds : [...serverHolds, u.threadId]) : serverHolds.filter((t) => t !== u.threadId);
      heldMayHaveChanged();
      process.stderr.write(`einweave channel: hold ${u.via}: thread ${u.threadId} ${u.holder ? `-> ${u.holder.name ?? u.holder.id}` : "released"}${mine ? " (this session)" : ""}\n`);
      // Design 2026-12-10 D3, live: a thread handed here while connected. Marked told first (the next auth repeats
      // it in `received`), then told in one note per burst (a gateway seat move carries many threads).
      if (mine && (u.via === "handover" || u.via === "lease") && u.eventId && !wasTold(STATE_DIR, u.eventId, "received")) {
        markTold(STATE_DIR, u.eventId, Date.now(), "received");
        receivedLive.push({ threadId: u.threadId, via: u.via, at: new Date().toISOString() });
        receivedTimer ??= setTimeout(() => tellReceivedLive(), RECEIVED_BURST_MS);
      }
      return;
    }
    case "turn_thread_dropped":
      // RFC-038 D3/D8: this session's hold moved to another session (the SDK decided, never on a replay).
      turnList.drop(st.threadId);
      publishTurn();
      return;
    case "slow-consumer":
      process.stderr.write(`einweave channel: host is not taking entries — dropped ${st.droppedId} here (the server still owes it)\n`);
      return;
    case "stopped":
      onStopped(st.stop);
      return;
  }
}

/** A server `error` frame. Most only announce the close that follows — that close decides what the model hears. */
function noteServerError(message: string): void {
  lastServerError = message;
  process.stderr.write(`einweave channel: server error: ${message}\n`);
  if (CLOSE_OWNED_ERRORS.has(message) || CLOSE_OWNED_ERROR_PREFIXES.includes(message.split(": ")[0]!)) return;
  const now = Date.now();
  if (message === notifiedServerError && now - notifiedServerErrorAt <= SERVER_ERROR_NOTIFY_INTERVAL_MS) return;
  notifiedServerError = message;
  notifiedServerErrorAt = now;
  notifyModel(`⚠️ einweave server error: ${message}${authenticated ? "" : " (not authenticated — run /einweave:status to see the credential)"}`, "error");
}

/** The Session will never reconnect again. What the person is told, and what (if anything) ends it. */
function onStopped(stop: SessionStop): void {
  authenticated = false;
  if (stop.kind !== "drain") sessionEverAuthenticated = false; // a stopped Session holds nothing
  authenticatedAt = null;
  nextReconnectAt = null;
  if (stop.kind === "drain") return;
  if (stop.kind === "superseded") {
    superseded = true;
    updateProcState(STATE_DIR, process.pid, "superseded");
    // From the server (a 4008 "session superseded", holder read by the SDK) or from the
    // LOCAL lock (another live process now holds the file — no close at all): then the
    // holder is read here, best-effort.
    const local = !stop.close;
    const lostLock = lock;
    void (async () => {
      const rec: HolderIdentity | null | undefined = stop.close ? stop.close.holder : await lostLock?.holder().catch(() => null);
      const holder: HolderIdentity | undefined = rec && rec.pid !== process.pid ? rec : undefined;
      lastClose = { cls: "superseded", code: stop.close?.code, reason: stop.close?.reason, ...(holder ? { supersededBy: holder } : {}) };
      const who = holder ? ` to pid ${holder.pid}${holder.version ? ` (v${holder.version})` : ""}` : "";
      process.stderr.write(
        local
          ? `einweave channel: session lock LOST for ${SESSION_KEY}${who} — this window is now superseded\n`
          : `einweave channel: session superseded by the server${who} — this window stops\n`
      );
      notifyModel(`⚠️ einweave disconnected this session: ${describeClose("superseded", undefined, undefined, { supersededBy: holder, myVersion: PLUGIN_VERSION })}`, "error");
    })();
    return;
  }
  updateProcState(STATE_DIR, process.pid, "disconnected");
  // A credential refusal — `too-old` too when it came from the mint, not a close.
  if (stop.credential) {
    const msg = describeCredential(stop.credential, PLUGIN_VERSION);
    lastClose = { cls: "revoked", credential: msg };
    lastServerError = msg;
    waitingFor = waitFor(stop.credential);
    process.stderr.write(`einweave channel: no credential for auth: ${msg}\n`);
    // Each distinct refusal once per episode: the model already knows, and `status` shows it.
    if (notifiedRefusal !== msg) {
      notifiedRefusal = msg;
      notifyModel(`⚠️ einweave: ${msg}`, "error");
    }
    return;
  }
  // too-old / revoked / session-in-use: a close the server meant.
  const c = stop.close;
  const cls: CloseClass = c?.class ?? "revoked";
  lastClose = { cls, code: c?.code, reason: c?.reason, ...(c?.keyDeleted !== undefined ? { keyDeleted: c.keyDeleted } : {}) };
  // A revoked or locked installation: a login (here or in another window) writes new files.
  if (c?.reason === "installation revoked" || c?.reason === "installation locked") waitingFor = "files";
  // RFC-028 D2: this window is no longer the gateway, so a plain /einweave:connect (or the next start)
  // must not ask for the lease again and sit in "gateway in use" behind the one that took it.
  if (cls === "gateway-taken-over" && connectionKind === "gateway") {
    connectionKind = "session";
    kindFromRecord = true;
    remember({ kind: "session" });
  }
  const why = describeClose(cls, c?.code, c?.reason, { keyDeleted: c?.keyDeleted, myVersion: PLUGIN_VERSION });
  process.stderr.write(`einweave channel: not reconnecting — ${why}\n`);
  notifyConnectionRefused(cls, c?.code, c?.reason, { keyDeleted: c?.keyDeleted, myVersion: PLUGIN_VERSION });
}

/** Connect afresh (a login switched the credential; the credential watch saw new files). */
function restartConnection(): void {
  // A superseded window never reconnects by itself (D3) — and must keep naming who took over.
  if (superseded) return;
  reconnectAttempt = 0;
  lastClose = { cls: "transient" };
  resetRefusalEpisode();
  last4001At = null;
  void openSession();
}

/**
 * RFC-028 §11: `/clear` left conversation `from` for `to`. The new conversation's first connect
 * declares `replaces` (openSession reads the file) with `carry: "all"`: the window keeps every
 * thread `from` holds -- nothing at a /clear tells a handoff from a fresh task, so the new
 * conversation is told what it holds and releases what it does not continue. A file, so a
 * window that connects only later (or restarts first) still declares it. If `from` itself never
 * got to declare ITS predecessor (a disconnected window cleared twice), that passes on: the
 * server matches by session key, and only the oldest one ever held anything.
 */
function recordReplace(from: string, to: string): void {
  try {
    const prev = readPendingReplace(STATE_DIR, from);
    writePendingReplace(STATE_DIR, to, { from: prev?.from ?? from });
    if (prev) clearPendingReplace(STATE_DIR, from);
  } catch (err) {
    process.stderr.write(`einweave channel: could not record the /clear handover (${err}); the previous conversation keeps its threads\n`);
  }
}

/** The ctl `session` op (SessionStart): re-key, and the note this conversation starts with, if any. */
async function onSessionStart(id: string, source: SessionSource | undefined): Promise<{ rekeyed: boolean; context: string | null }> {
  const rekeyed = rekeyTo(id, source);
  // After /clear: what the window carried. After an in-window /resume: what that conversation's
  // session lost while it was away (S3c) -- known at its first `authenticated`.
  if (rekeyed && wantConnected && ((source === "clear" && readPendingReplace(STATE_DIR, id)) || source === "resume")) {
    return { rekeyed, context: await waitForNote(id, source === "resume" ? RESUME_NOTE_WAIT_MS : CLEAR_NOTE_WAIT_MS) };
  }
  if (!rekeyed && source === "compact" && authenticated && serverHolds.length > 0) {
    const titled = await withTimeout(holds.titlesOf(serverHolds), CLEAR_NOTE_WAIT_MS).catch(() => null);
    return { rekeyed, context: holdsNote(titled ?? serverHolds.map((t) => ({ id: t, title: null }))) };
  }
  return { rekeyed, context: null };
}

// Measured 2026-10-23 (prod, n=11): /clear → the new session registered in 0.8-1.8 s.
const CLEAR_NOTE_WAIT_MS = 5000;
// After an in-window /resume there is usually nothing to say: wait less (a late note still comes, as a notice).
const RESUME_NOTE_WAIT_MS = 2500;

/** The /clear note for `key`, once its first `authenticated` answered — or null after the wait (it then goes as a notice). */
function waitForNote(key: string, ms = CLEAR_NOTE_WAIT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    noteWaiter?.resolve(null);
    const me = { key, resolve };
    noteWaiter = me;
    setTimeout(() => {
      if (noteWaiter !== me) return;
      noteWaiter = null;
      resolve(null);
    }, ms).unref?.();
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms).unref?.())]);
}

/**
 * What a conversation is told at an `authenticated`: after a `replaces` declaration (`replaced`),
 * what it holds now; and (S3c, `lost`) the threads its previous session held that the server
 * released and nobody has taken since -- once per ended session (`releasedFrom`, marked told by the
 * caller; a conversation that changes again during the titles wait is not told). To the waiting
 * SessionStart hook (which also gets a null: nothing to say), else as a channel notice (window
 * connected later, hook gave up, a launch /resume). `holds` (not `carried`): if the answer to the
 * declaring connect was lost, the SDK declares again and the server answers that a no-op, but the
 * holds are still right (review F7).
 */
async function announce(
  key: string,
  replaced: { holds?: string[] } | null,
  lost: { released?: ReleasedThread[]; releasedFrom?: string; releasedMore?: number } | null,
  received: { threads: ReceivedThread[]; more: number } | null = null
): Promise<void> {
  const parts: string[] = [];
  try {
    if (replaced) {
      const held = replaced.holds ?? [];
      const titled = held.length > 0 ? await withTimeout(holds.titlesOf(held), CLEAR_NOTE_WAIT_MS).catch(() => null) : [];
      const n = clearNote(titled ?? held.map((t) => ({ id: t, title: null })));
      if (n) parts.push(n);
    }
    if (lost?.released && lost.releasedFrom) {
      const threads = lost.released.map((t) => ({ id: t.threadId, title: t.title, channel: t.channelName }));
      const n = releasedNote(threads, lost.releasedMore ?? 0, replaced !== null);
      if (n) parts.push(n);
    }
    if (received) {
      const threads = received.threads.map((t) => ({ id: t.threadId, title: t.title, channel: t.channelName, fromName: t.fromName, via: t.via, at: t.at }));
      const n = receivedNote(threads, received.more);
      if (n) parts.push(n);
    }
  } catch (err) {
    process.stderr.write(`einweave channel: session note failed: ${err}\n`);
  }
  const note = parts.length > 0 ? parts.join("\n\n") : null;
  if (noteWaiter?.key === key) {
    const w = noteWaiter;
    noteWaiter = null;
    w.resolve(note);
  } else if (note && SESSION_KEY === key) {
    notifyModel(note, "status");
  }
}

/**
 * RFC-028 B4: one conversation = one Bridge session. `/clear` and an interactive `/resume`
 * switch Claude Code to another conversation WITHOUT restarting this server, which would
 * otherwise keep the key it was spawned with (measured 2026-10-11: 13 h on the previous
 * conversation's session after a `/clear`). The SessionStart hook reports the new id over
 * the control socket; this re-keys. The old key's client stops at once (S3b). After `/clear` the
 * new conversation carries the old one's threads (the window keeps them); after `/resume` the
 * conversation that left this window ends its session, so its threads are released (S3a, plan
 * 2026-11-26-closed-window-holds: no seat, no threads) -- unless another window is on it.
 *
 * Returns whether it re-keys. Never with an operator override, before the key is settled,
 * for an id the server would reject, or for the id already in use.
 */
function rekeyTo(conversationId: string, source = "", foundLate = false): boolean {
  if (SESSION_KEY_REGEX.test(SESSION_KEY_OVERRIDE)) return false;
  if (!sessionKeySettled || shuttingDown) return false;
  if (!SESSION_KEY_REGEX.test(conversationId) || conversationId === SESSION_KEY) return false;
  const from = SESSION_KEY;
  // Its id was only learned now: the same conversation, so a scope set meanwhile is its own. After a /clear it is not.
  const setMeanwhile = foundLate && source !== "clear" ? choicesNow().scope : undefined;
  creds.retire(from);
  if (source === "resume") void endLeftConversation(from);
  // RFC-028 §11: only a /clear replaces the conversation (resume/startup/compact declare nothing).
  if (source === "clear") recordReplace(from, conversationId);
  SESSION_KEY = conversationId;
  SESSION_KEY_IS_CONVERSATION_ID = true;
  // RFC-038 D3: the MAIN loop's entries and touches go (whether or not the mod saw the re-key); subagent loops
  // keep working and hand back into the new conversation.
  turnList.rekey();
  publishTurn();
  // Everything keyed by the session key now reads the new conversation's files.
  manualName = createManualNameSetting(SESSION_NAME_OVERRIDE);
  sessionName = null; // the new conversation's session says its own at its auth
  sessionInfoPromise = null;
  // The new conversation's own connect choice wins; else it carries on as this window was.
  const chosen = choicesNow();
  wantConnected = chosen.connect ?? wantConnected;
  // Same for the kind (RFC-028 D1): the new conversation's own declaration wins; else this window's carries on.
  // A plain re-key declares nothing: the kind goes into the new key's record only if THIS window's kind came from one.
  connectionKind = chosen.kind ?? connectionKind;
  remember({ connect: wantConnected, ...(kindFromRecord ? { kind: connectionKind } : {}), ...(chosen.scope ? {} : { scope: setMeanwhile }) });
  // A new conversation starts from the repo's default or EINWEAVE_CHANNELS again (a resumed one keeps the scope a person set in it, which
  // is kept under ITS key, conversation-store.ts). The old conversation's numbered lists and pending question are not this one's.
  serverScope = null;
  // A burst of threads handed here is told now, while `serverHolds` still says which this session holds.
  if (receivedTimer) tellReceivedLive(true);
  serverHolds = [];
  holds.forget();
  myContextId = "";
  // A superseded/standby episode belonged to the old conversation's session.
  superseded = false;
  notifiedStandbyFor = null;
  standbyHolder = null;
  if (myProc) {
    myProc = { ...myProc, sessionKey: SESSION_KEY, state: "disconnected" };
    writeProc(STATE_DIR, myProc);
  }
  process.stderr.write(`einweave channel: session key ${from} → ${SESSION_KEY} (conversation changed: /clear or /resume)\n`);
  lastClose = { cls: "transient" };
  openGen++; // any openSession in flight was for the old key
  // Close the old conversation's Session first (it releases that key's lock), so it drains
  // before its client is replaced by the new key's.
  closeSession();
  if (wantConnected) restartConnection();
  else stopConnection(); // the new conversation was left disconnected: say so everywhere
  return true;
}

/** S3a: an in-window `/resume` took conversation `key` out of this window; its session ends -- unless another window is on it. */
async function endLeftConversation(key: string): Promise<void> {
  try {
    const r = await creds.endConversation(key, STATE_DIR, { claudePid: myIdentity().claudePid, current: () => SESSION_KEY });
    process.stderr.write(`einweave channel: the session of ${key} (left this window): ${r ?? "no profile"}\n`);
  } catch (err) {
    process.stderr.write(`einweave channel: could not end the session of ${key} (${err}); it ends after 24 h idle\n`);
  }
}

/** Close the link and stop every retry (disconnect, logout). */
function stopConnection(): void {
  wantConnected = false;
  titles.enable(false); // disconnect, logout: nothing is read for a session that is not there
  closeSession();
  // An explicit disconnect ends a superseded episode: the next plain `connect` competes normally.
  superseded = false;
  notifiedStandbyFor = null;
  standbyHolder = null;
  updateProcState(STATE_DIR, process.pid, "disconnected");
}

/** RFC-017 D3/C2: tell the model once per distinct holder who is standing in this window's way. */
function notifyStandby(rec: LockRecord): void {
  // pid + procStart, NEVER `at` — `at` is the holder's renewal stamp, fresh every 30 s.
  const key = `${rec.pid}@${rec.procStart}`;
  if (notifiedStandbyFor === key) return;
  notifiedStandbyFor = key;
  const since = localIso(rec.startedAt ?? rec.at);
  notifyModel(
    `einweave is connected in another window of this session: pid ${rec.pid}, ${rec.version ?? "0.25.0"}` +
      `${rec.tty ? `, ${rec.tty}` : ""}${rec.termProgram ? ` (${rec.termProgram})` : ""}${rec.cwd ? `, ${rec.cwd}` : ""}` +
      `, since ${since}. This window stands by. /einweave:connect takeover moves it here.${forkHint()}`,
    "status"
  );
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

// Every outbound request is bounded. A host that accepts TCP but never answers
// (wedged process, black-holing firewall) would otherwise hang the tool call —
// and with it the model's whole turn — forever.
const HTTP_TIMEOUT_MS = 20000;

async function apiFetch(
  path: string,
  opts: RequestInit = {},
  retried = false
): Promise<Response> {
  let auth: Awaited<ReturnType<typeof creds.httpAuth>>;
  try {
    // RFC-016 §3.4 / C16: `Authorization: DPoP …` + a fresh proof per request, for
    // THIS method and address. `path` is the one inside the agent's workspace; the SDK says where that is.
    auth = await creds.httpAuth(opts.method ?? "GET", path);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
  let res: Response;
  // Our own deadline only — when the caller already passed a `signal`, that alone
  // governs (as before: never composed with ours). It is deliberately never cleared
  // below on the success path: it bounds the WHOLE outbound request, including any
  // body read the caller does with the returned `res` after this function is back —
  // same total HTTP_TIMEOUT_MS as before, not just "got headers". It is unref'd, so a
  // late, no-op fire (the exchange already finished) never holds the process open.
  const dl = opts.signal ? undefined : deadline(HTTP_TIMEOUT_MS);
  try {
    res = await fetch(auth.url, {
      ...opts,
      signal: opts.signal ?? dl!.signal,
      headers: {
        ...auth.headers,
        "Content-Type": "application/json",
        ...(opts.headers ?? {}),
      },
    });
  } catch (err) {
    // Nothing was returned to protect: safe (and the only place) to clear.
    dl?.clear();
    // Distinguish "Bridge is unreachable/hung" from an HTTP-level failure, so
    // the model reports something actionable instead of a bare fetch error.
    const name = (err as any)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(
        `einweave API timed out after ${HTTP_TIMEOUT_MS / 1000}s (${path}) — server unreachable or not responding`
      );
    }
    throw new Error(
      `einweave API request failed (${path}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  // A 429 used to reach the model as a bare `Bridge API error 429` (several
  // callers print only the status), with nothing saying how long to wait — so
  // the natural next move was an immediate retry, which the limiter refuses
  // again. THROWN, so every tool reports it the same way through its own
  // "X failed:" path; the background caller (`loadChannelMap`) already catches.
  // A 401 gets ONE retry, then is reported (no loop). What it retries with depends on
  // the challenge (RFC 9449 §7.1 `WWW-Authenticate: DPoP error=…`):
  //   - use_dpop_nonce (+ DPoP-Nonce): same token, the proof carries the nonce (§9);
  //   - invalid_dpop_proof: same token, a fresh proof — after learning the server's
  //     clock from this answer's Date (E12);
  //   - invalid_token, or no DPoP challenge: the token died before its expiry (session
  //     revoked, installation locked) — mint once (C-list: 401 → one re-mint).
  if (res.status === 401 && !retried && creds.source() === "installation") {
    const challenge = res.headers.get("www-authenticate") ?? "";
    if (/error="?use_dpop_nonce/.test(challenge) && res.headers.get("dpop-nonce")) {
      auth.client.noteResourceNonce(res.headers.get("dpop-nonce"));
    } else if (/error="?invalid_dpop_proof/.test(challenge)) {
      auth.client.observeServerDate(res.headers.get("date"));
    } else {
      auth.client.invalidateAccess(auth.token);
    }
    return apiFetch(path, opts, true);
  }
  // A 429 that is an RFC-034 parser_throttled refusal is returned: `sendMessage` throws it with the server's message.
  if (res.status === 429 && !(await isSendRefusal(res))) {
    const retryAfter = Number(res.headers.get("retry-after")) || undefined;
    throw new Error(
      `einweave API rate-limited this agent (429, ${path}) — wait ${retryAfter ?? "a few"} second(s) before retrying; do not retry immediately.`
    );
  }
  return res;
}


/**
 * A channel the agent named — by id, by name, or `#name` — as the id the join /
 * leave / audience routes take (they accept an ID only). A name is resolved against
 * the channels this agent can see, public ones included, so a typo answers "no
 * such channel" here rather than a bare 404 from the server.
 */
async function resolveChannelRef(ref: unknown): Promise<{ channelId: string; channelName: string }> {
  const raw = String(ref ?? "").trim().replace(/^#/, "");
  if (!raw) throw new Error("channel_id is required");
  // The server's id pattern is lowercase-only; an uppercase id would 404 there.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { channelId: raw.toLowerCase(), channelName: raw.toLowerCase() };
  }
  /**
   * The SERVER matches the name (`?name=`: regardless of case, NFC, in SQL — the one place names
   * are folded; a JS toLowerCase beside SQL's lower() disagrees on some letters). `includeArchived`:
   * an archived channel must resolve, so join/leave can say "it is archived" rather than "no such
   * channel". Names are unique regardless of case (server 0018): one row, or none.
   */
  const listRes = await apiFetch(`/channels?includeArchived=true&name=${encodeURIComponent(raw)}`);
  if (!listRes.ok) throw new Error(`einweave API error ${listRes.status}`);
  const found = (((await listRes.json()) as any).channels ?? []) as { id: string; name: string }[];
  // More than one: a server that ignored `name` (older than this plugin) listed everything.
  if (found.length > 1) throw new Error("This einweave server is too old to look channels up by name: ask its admin to update it.");
  if (found[0]) return { channelId: found[0].id, channelName: found[0].name };
  throw new Error(`no channel named "${raw}" that this agent can see`);
}

/** Why a reader can see it — the web's wording (decision 17). */
function audienceReasonText(r: any): string {
  const agent = r.agentHandle ? `@${r.agentHandle}` : "an agent";
  switch (r.code) {
    case "owner": return "owner";
    case "member": return "member";
    case "manages_member": return `manages ${agent}, a member`;
    default: return String(r.code);
  }
}

/**
 * Two-tier guard for the Bridge REST tools (reply, list_channels,
 * join_channel, leave_channel, who_can_see, list_agents, list_presence, list_sessions, take, release, handover, scope,
 * read_messages, the work-item tools, …). Distinct hints because they are distinct fixes: unconfigured needs
 * /einweave:configure, idle needs /einweave:connect.
 *
 * Gated on `wantConnected` (INTENT), not on whether the socket has actually
 * finished its handshake — a session mid-reconnect still intends to be
 * connected and must not be told to run /einweave:connect again; `reply`
 * already warns separately when the socket happens to be down at send time.
 *
 * `connect`/`disconnect`/`rename_session` are NOT gated — they are how a
 * session gets OUT of the states this refuses.
 */
function requireBridge(): { content: { type: "text"; text: string }[] } | null {
  const problem = creds.configError();
  if (problem) return { content: [{ type: "text", text: `einweave not configured — ${problem}` }] };
  if (!wantConnected)
    return {
      content: [
        { type: "text", text: "einweave not connected — run /einweave:connect first." },
      ],
    };
  return null;
}

// ── MCP Server ──────────────────────────────────────────────────────────────

/**
 * Advance a read cursor after a read tool returned messages — best-effort.
 *
 * For an agent, the read call IS the act of reading: there is no scrolling past
 * a message. A separate "mark read" tool would be one more bookkeeping call a
 * model skips, and unread counts would freeze (the plugin never marked anything
 * read before 0.20.0, so channel unread was frozen for every agent).
 *
 * ⚠️ ONLY AS FAR AS WHAT WAS RETURNED. Both routes clamp to the head and never
 * move a cursor backwards, but "up to the head" is not what the caller saw — a
 * paged read must leave the pages it did not fetch unread.
 *
 * ⚠️ AND ONLY FROM WHERE THE CALLER ACTUALLY IS. `since_seq` is whatever the
 * model passed — a hint's number, an inbound message's seq — not the stored
 * read cursor. Marking from there would, via the server's GREATEST, sweep
 * everything below the page into "read" unseen (found in review: a newest-page
 * read correctly marked nothing, then its own "poll from since_seq: 100" hint
 * marked roots 1..80 read). A CHANNEL read sends `fromSeq`: the server advances
 * only when its stored position already reaches the start of this read; otherwise
 * it answers `advanced: false` and nothing moves (`channelMark`). A THREAD read
 * sends the run it returned: that page is read wherever it sits, and the replies
 * skipped before it stay unread (`threadMark`).
 *
 * A failure is REPORTED, never thrown: the read itself succeeded, and failing it
 * over bookkeeping would make the model retry a read that already worked.
 */
/**
 * RFC-027 D4: a read tool that RETURNED entries is evidence the model has them — ack them
 * `model` (✓✓), mark_read or not (read position is a different thing from delivery). Any of
 * this agent's ids; the Session queues it while offline and the server ignores ids it does
 * not owe. Their missed-tracking ends here too.
 */
function confirmReturned(ids: unknown[], who: Reader): void {
  const list = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (list.length === 0) return;
  // Acks go to the Session that is current NOW, only if it has authenticated (so `agentId` is
  // ITS agent) — and ReturnedAcks acks through it only when that agent+profile is the one the
  // entries were READ AS (captured before the await). A different agent swapped in during the
  // read, or no authenticated Session yet: held, stamped with the captured identity, and handed
  // only to a Session of that identity (delivery/returned-acks.ts).
  const target = liveSession() && sessionEverAuthenticated && !standbyHolder ? session : null;
  returnedAcks.confirm(list, { session: target, profile: PROFILE_LABEL, agentId: agentId || null }, who);
  for (const id of list) tracker.settled(id);
}

/** Who a read tool reads as — captured BEFORE its first await (a Session can be replaced during one). */
type Reader = { profile: string; agentId: string | null };
function readerNow(): Reader {
  return { profile: PROFILE_LABEL, agentId: agentId || null };
}

/**
 * `read_deliveries` must run in the window that holds this Bridge session, live and connected: it
 * returns the page the SERVER still owes THIS session, and only acking clears it. A window standing
 * by, stopped, never authenticated or mid-reconnect would return the same page forever (or ack on
 * behalf of a session it does not have). The other read tools are plain HTTP reads and always work;
 * their acks are held, stamped, until a live holder of the same identity exists (ReturnedAcks).
 */
async function requireHolder(): Promise<{ content: { type: "text"; text: string }[] } | null> {
  const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
  if (!session) return say("einweave is still connecting (no session yet) — nothing was read or acknowledged. Try again in a moment.");
  const stopped = session.stopReason();
  if (stopped) {
    // A superseded window can only get Bridge back by taking it over; a plain connect does nothing there.
    const how = stopped.kind === "superseded" ? "/einweave:connect takeover moves einweave back to this window" : "/einweave:connect starts a new one";
    return say(`This window's einweave session has stopped (${stopped.kind}) — nothing was read or acknowledged. ${how}.`);
  }
  if (standbyHolder) {
    return say(
      `This window stands by — another window holds this einweave session, and reading here would acknowledge entries on its behalf. /einweave:connect takeover moves einweave to this window.${forkHint()}`
    );
  }
  if (!sessionEverAuthenticated) return say("einweave is still connecting (no authenticated session yet) — nothing was read or acknowledged. Try again in a moment.");
  if (!authenticated) return say("einweave is reconnecting — acks can't be sent yet, so nothing was read or acknowledged; try again shortly.");
  if (!(await holdsLiveLock())) return say("Another window holds einweave now (this window's lock was lost; its session is about to stop) — nothing was read or acknowledged. /einweave:connect takeover moves einweave back to this window.");
  return null;
}

/**
 * `read_deliveries`: everything this session's model still OWES — messages, thread events
 * (`thread_event`: a work item's, or a question or discussion answered, resolved or reopened) and action
 * requests, oldest first, full payloads, rendered exactly as a push renders them. The one way to clear a missed event or action request, and the
 * way to catch up after a gap without knowing where to look.
 *
 * The C1 rule: nothing is acked until the result is completely built — an entry acked here
 * but lost on the way is never redelivered. Then `model` is acked for exactly the entries in
 * the result (the same path read_messages / read_thread use, so the missed tracker settles and
 * an ack with no live Session is held, not dropped). Echoes of this session's own sends and
 * entries addressed to its siblings are not shown (as on the push path) and are acked
 * `dismissed`.
 *
 * There is no client-side channel filter (RFC-028 D6): what the server owes this session is what it
 * shows. EINWEAVE_CHANNELS only sets the session's starting scope, server-side.
 *
 * Size: the result is capped (~40 KB of entries) — the first entry is always included, the rest
 * of the page waits. Only what was included is acked, and a cut page offers NO `next` (the
 * server's cursor would skip the remainder): read again WITHOUT `after` — what was read is cleared,
 * so the remainder is the new first page.
 */
const READ_DELIVERIES_BUDGET_BYTES = 40_000;

async function readDeliveries(args: Record<string, unknown>, touched: string[] = []): Promise<CallToolResult> {
  const gate = requireBridge();
  if (gate) return gate;
  const notHolder = await requireHolder();
  if (notHolder) return notHolder;
  const who = readerNow();
  const s = session!; // requireHolder: there is an authenticated Session
  if (args.after != null && typeof args.after !== "string") throw new Error("after must be the `next` cursor string from the previous read_deliveries result.");
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || 50), 1), 200);
  const after = typeof args.after === "string" && args.after !== "" ? args.after : undefined;
  const page = await s.readDeliveries({ limit, ...(after ? { after } : {}) });

  const echoes: string[] = [];
  const shown: Entry[] = [];
  const entries: Record<string, unknown>[] = [];
  let bytes = 0;
  let cut = false;
  const deps = { myGrant: () => myContextId, myAgentId: () => agentId, isOwnSend: (id: string) => ownSentIds.has(id) };
  // RFC-035 D5: the page's references, looked up once.
  const pageRefIds = page.entries.flatMap((e) => (e.kind === "message" ? referencedIds(e.message.doc) : []));
  const pageRefs = pageRefIds.length > 0 ? await loadRefs([...new Set(pageRefIds)]) : undefined;
  for (const e of page.entries) {
    if (shouldDismiss(e, deps)) {
      echoes.push(e.id);
      continue;
    }
    const r = render(e, { self: { agentId: agentId || null, handle: agentHandle || null }, selfGrant: myContextId || undefined, refs: pageRefs });
    const { channel_id, thread_id, ...meta } = r.meta; // the two ids ride at the top level, once
    const item = {
      kind: e.kind,
      id: e.id,
      redelivery: e.redelivery,
      ...(e.kind === "message" ? { reasons: e.message.deliveryReasons } : e.kind === "thread_event" ? { reasons: e.event.deliveryReasons } : {}),
      ...(channel_id ? { channel_id } : {}),
      ...(thread_id ? { thread_id } : {}),
      content: r.content,
      meta,
    };
    const size = Buffer.byteLength(JSON.stringify(item));
    if (entries.length > 0 && bytes + size > READ_DELIVERIES_BUDGET_BYTES) {
      cut = true;
      break; // this one and everything after it wait for the next call; none of them is acked
    }
    bytes += size;
    entries.push(item);
    shown.push(e);
    // RFC-038 D3: these entries reached the model here, with no prompt of their own: their threads are its turn's.
    if (thread_id) touched.push(thread_id);
  }
  const next = cut ? null : page.next;
  const hint = cut
    ? `Cut short at ~${Math.round(READ_DELIVERIES_BUDGET_BYTES / 1000)} KB: more of this page is still owed. What you just read is cleared — call read_deliveries again WITHOUT \`after\` for the rest.`
    : page.next
      ? `More are owed. Next: read_deliveries(after: ${JSON.stringify(page.next)}).`
      : entries.length === 0
        ? "Nothing is owed to this session."
        : `That is everything owed to this session right now.`;
  // Cursor fields first, for the reason read_messages gives.
  const text = JSON.stringify({ count: entries.length, next, ...(cut ? { truncated: true } : {}), hint, entries }, null, 2);

  // Last, after every fallible step above: only now are these entries really in the model's hands.
  if (echoes.length > 0 && session && sessionEverAuthenticated && who.agentId === (agentId || null)) session.ack(echoes, "dismissed");
  confirmReturned(shown.map((e) => e.id), who);
  return { content: [{ type: "text", text }] };
}

/** An SDK request failure as this file's other API errors read: the status AND the server's text. */
function apiErrorText(e: unknown): string {
  if (isApiRequestError(e)) {
    if (e.status === 429) {
      return `einweave API rate-limited this agent (429) — wait ${e.retryAfterS ?? "a few"} second(s) before retrying; do not retry immediately.`;
    }
    const refused = queryRefusalError(e.status, e.body);
    if (refused) return refused;
    return `einweave API error ${e.status}: ${typeof e.body === "string" ? e.body : JSON.stringify(e.body)}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** A call through the SDK's REST client (see `SignIn.withApi`), failing with `apiErrorText`. `notFound` names a 404. */
/**
 * This agent's workspace (`api.me.workspace()`), asked once per agent: a different agent signed in asks
 * again. A failed fetch is not cached. Its link templates (RFC-035 D1) and id are what `threads.resolveRef`
 * parses a typed thread reference against (PR K), so a key costs one request, not two.
 */
let workspaceCache: { agent: string; ws: MyWorkspace } | null = null;
/** Bumped by `dropWorkspace`: a fetch that started before the drop read the settings from before it, and is not kept. */
let workspaceGen = 0;
async function myWorkspace(): Promise<MyWorkspace> {
  if (workspaceCache && workspaceCache.agent === agentId) return workspaceCache.ws;
  const agent = agentId;
  const gen = workspaceGen;
  const ws = await sdkApi((api) => api.me.workspace());
  // No workspace id (a server that cannot say yet): every key would read "no work item" for good. Ask again next time.
  if (ws.workspaceId && gen === workspaceGen) workspaceCache = { agent, ws };
  return ws;
}

/** RFC-032 D8: the workspace's settings changed (`workspace_settings`: its item prefix), or a `resync`. */
function dropWorkspace(): void {
  workspaceGen++;
  workspaceCache = null;
}

/** RFC-035 D1: the link templates. Null (no web app, or an older server) = rows carry no url; never fails the read it decorates. */
async function workspaceLinks(): Promise<WorkspaceLinks | null> {
  try {
    return (await myWorkspace()).links ?? null;
  } catch {
    return null;
  }
}

/**
 * RFC-035 D5: previews for referenced message ids, in chunks of the server's cap (50). Null when a
 * lookup failed: callers then add no reference lines — never "cannot see", which would be a claim.
 */
async function loadRefs(ids: readonly string[]): Promise<ReadonlyMap<string, MessageRefPreview> | null> {
  if (ids.length === 0) return new Map();
  try {
    const out = new Map<string, MessageRefPreview>();
    for (let i = 0; i < ids.length; i += 50) {
      const r = await creds.withApi((api) => api.messages.refs(ids.slice(i, i + 50)));
      for (const [id, ref] of Object.entries(r.refs ?? {})) out.set(id, ref);
    }
    return out;
  } catch {
    return null;
  }
}

async function sdkApi<T>(fn: (api: Api) => Promise<T>, notFound?: string): Promise<T> {
  try {
    return await creds.withApi(fn);
  } catch (e) {
    if (isApiRequestError(e)) throw new Error(e.status === 404 && notFound ? notFound : apiErrorText(e));
    throw e;
  }
}

/** PR K: a thread parameter (a thread id, a link of this workspace, an item key) → the thread id (`thread-ref.ts`). */
const resolveThread: ResolveRef = async (input) => {
  const ws = await myWorkspace();
  return await sdkApi((api) => api.threads.resolveRef(input, ws));
};
const threadArg = (raw: unknown, param = "thread_id") => resolveThreadArg(raw, param, resolveThread);

/** What a read's mark did (SDK `ReadOutcome`), as the read tools report it. */
/**
 * One thread row as the model reads it — `read_thread` and the take's brief alike: sender, content, its url, what
 * it answers, replies to it elsewhere (RFC-035 D8).
 */
function threadRowShape(c: { threadId: string; channelId: string | null; links: WorkspaceLinks | null; refs: ReadonlyMap<string, MessageRefPreview> | null }) {
  return (m: any) => ({
    id: m.id,
    seq: m.seq,
    sender: m.senderName ?? m.agentName ?? m.agentId,
    content: m.content,
    type: m.type ?? "text",
    ts: m.createdAt,
    ...referenceFields({ ...m, threadId: m.threadId ?? c.threadId }, c.channelId, c.links, c.refs, agentHandle),
  });
}

/** Threads handed here live, told together after a burst settles (design 2026-12-10 D3). */
const RECEIVED_BURST_MS = 200;
const receivedLive: Array<{ threadId: string; via: "handover" | "lease"; at: string }> = [];
let receivedTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Tell the burst's threads this session still holds (`serverHolds`, kept by the frames in order: a replayed move
 * that another session took since is never told). The held list only names them; a failed or capped read still
 * tells the thread by id, since its told mark is already written.
 */
function tellReceivedLive(rekey = false): void {
  if (receivedTimer) clearTimeout(receivedTimer);
  receivedTimer = null;
  const seen = new Set<string>();
  const batch = receivedLive.splice(0).filter((r) => serverHolds.includes(r.threadId) && !seen.has(r.threadId) && seen.add(r.threadId));
  if (batch.length === 0) return;
  void holds
    .held()
    .catch((err) => {
      process.stderr.write(`einweave channel: received note: held list failed (${err}); telling by id\n`);
      return [] as Awaited<ReturnType<typeof holds.held>>;
    })
    .then((rows) => {
      const byId = new Map(rows.map((r) => [r.thread.id, r]));
      // A re-key told the burst at once and cleared `serverHolds`: /clear carries the threads to the new key.
      const threads = batch
        .filter((r) => rekey || serverHolds.includes(r.threadId))
        .map((r) => {
          const row = byId.get(r.threadId);
          return { id: r.threadId, title: row?.thread.title ?? null, ...(row?.channel.name ? { channel: row.channel.name } : {}), fromName: null, via: r.via, at: r.at };
        });
      const n = receivedNote(threads, 0);
      if (n) notifyModel(n, "status");
    });
}

/** The brief's size, rendered: a host's inline tool result (step 2b; the server's own budget is near it). */
const BRIEF_MAX_CHARS = 40_000;
/** TEST-ONLY (ms): hold every push before its last check, so a test can ack an entry while its push waits. */
const PUSH_DELAY_MS = testKnob("EINWEAVE_TEST_PUSH_DELAY_MS", (n) => Number.isInteger(n) && n > 0);
/** TEST-ONLY (ms): hold every push while the model gets it (after its last check), so a take can run meanwhile. */
const NOTIFY_DELAY_MS = testKnob("EINWEAVE_TEST_NOTIFY_DELAY_MS", (n) => Number.isInteger(n) && n > 0);
/** TEST-ONLY (ms): hold the brief's render, so a test can push into the take's gate window. */
const BRIEF_RENDER_DELAY_MS = testKnob("EINWEAVE_TEST_BRIEF_RENDER_DELAY_MS", (n) => Number.isInteger(n) && n > 0);

/**
 * `take`, with the thread brief unless the model said `brief: false` (design 2026-12-10, step 2b). The brief's
 * folded rows were marked `sent` and NOT pushed by the server, so this process owes them to the model:
 *
 * - a push of the thread waits on the gate while the take is in flight; the gate opens (in `finally`) with the ids
 *   the brief ACKED, and only those are dropped;
 * - render, then ack what was rendered in full, then mark the read run — nothing fallible after the ack;
 * - a render that fails, a take that throws (timeout, network) or answers >= 500 → `reconcile`: the server may have
 *   committed and skipped those pushes. The gate opens with nothing acked, so the rest is pushed.
 * - A window that stands by (or has no authenticated Session) asks for no brief: its acks would be held, and the
 *   gate lives in the process that pushes.
 */
async function takeWithBrief(args: Record<string, any>, o: { channel?: string; took: (threadId: string) => void }): Promise<string> {
  const { channel, took } = o;
  const base = { ref: args.ref, confirm: args.confirm, ...(channel ? { channel } : {}), ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}), took };
  if (args.brief === false || !(liveSession() && sessionEverAuthenticated && !standbyHolder)) return await holds.take(base);
  const who = readerNow();
  // The Session current at each step (a re-key or takeover can replace it during the take).
  const reconcile = () => void liveSession()?.reconcile();
  let begun = false;
  let opener: ((acked: ReadonlySet<string>) => void) | null = null;
  const openGate = (acked: ReadonlySet<string>) => {
    const o = opener;
    opener = null;
    o?.(acked);
  };
  try {
    return await holds.take({
      ...base,
      brief: {
        begin: (threadId) => {
          begun = true;
          opener = briefTakes.begin(threadId);
        },
        lost: reconcile,
        render: async (raw, threadId, taken) => {
          const b = raw as ThreadBrief;
          let view: ReturnType<typeof renderBrief>;
          try {
            const rows = [...(b.root ? [b.root] : []), ...b.replies];
            const links = await workspaceLinks();
            const refs = await loadRefs([...new Set(rows.flatMap((r) => referencedIds((r as any).doc)))] as string[]);
            if (!channelNameOf(b.thread.channelId)) await ensureChannelMap().catch(() => {});
            if (BRIEF_RENDER_DELAY_MS) await Bun.sleep(BRIEF_RENDER_DELAY_MS);
            // After the last await: from here to the ack nothing yields, so "shown already?" and the ack are one step.
            const pushedHere = new Set((liveSession()?.pending.list() ?? []).filter((e) => e.pushedAt !== null).map((e) => e.id));
            view = renderBrief(b, {
              shape: threadRowShape({ threadId, channelId: b.thread.channelId, links, refs }),
              alreadyShown: (id) => pushedHere.has(id) || showing.has(id),
              channelName: channelNameOf(b.thread.channelId) || null,
              now: Date.now(),
              maxChars: BRIEF_MAX_CHARS,
              taken,
            });
          } catch (err) {
            reconcile();
            return `This session now holds the thread (${threadId}); its brief could not be shown (${err instanceof Error ? err.message : String(err)}). Its open messages follow; read_thread(thread_id: "${threadId}") for the history.`;
          }
          confirmReturned(view.ackIds, who);
          // Acked: the gate's drops are decided, so pushes of every thread go on while the run is marked.
          openGate(new Set(view.ackIds));
          if (view.readRuns.length > 0) {
            await creds.withApi((api) => api.threads.markRead(threadId, { runs: view.readRuns })).catch(() => {});
          }
          return view.text;
        },
      },
    });
  } catch (err) {
    if (begun) reconcile();
    throw err;
  } finally {
    openGate(new Set());
  }
}

/** A CHANNEL read's mark, as read_messages reports it. */
function channelMark(fromSeq: number, r: ReadOutcome): { marked_read_up_to?: number; mark_read_skipped?: string; mark_read_error?: string } {
  if (r.readError !== undefined) return { mark_read_error: apiErrorText(r.readError) };
  if (!r.read) return {};
  if (r.read.advanced === false) {
    return {
      mark_read_skipped:
        `not marked: this read started at seq ${fromSeq}, but your read position is ${r.read.lastReadSeq} — ` +
        `messages in between were not read. Read from since_seq: ${r.read.lastReadSeq} to catch up.`,
    };
  }
  // The server's answer, not what was asked: it is the value that stuck after
  // clamping, and the only honest thing to report.
  return { marked_read_up_to: Number(r.read.lastReadSeq) };
}

/**
 * A THREAD read's mark, as read_thread reports it. The position stops before the first post not given to this agent:
 * below the last seq this page returned means something BEFORE the page was skipped. "Read up to" would be false then,
 * so it says where to look. Not "is unread": what was skipped may be this agent's own post, which counts for nothing.
 */
function threadMark(threadId: string, lastReturned: number, r: ReadOutcome<ThreadReadMark>): { marked_read_up_to?: number; unread_before?: string; mark_read_error?: string } {
  if (r.readError !== undefined) return { mark_read_error: apiErrorText(r.readError) };
  if (!r.read) return {};
  const position = Number(r.read.lastReadSeq);
  if (position >= lastReturned) return { marked_read_up_to: position };
  return {
    unread_before: `This page is marked read, but your read position is seq ${position}: anything others posted between it and this page is still unread. read_thread(thread_id: "${threadId}", since_seq: ${position}) reads on from there.`,
  };
}

// Read from package.json rather than restated here. The comment that used to
// sit in this spot asked whoever bumped the version to remember three places,
// and it had already drifted — package.json said 0.10.1 while the handshake
// reported 0.10.0, which is the one number an operator can actually see when
// checking whether the new plugin is live.
const mcp = new Server(
  { name: "einweave", version: PLUGIN_VERSION },
  {
    capabilities: { tools: {}, experimental: { "claude/channel": {} } },
    instructions: INSTRUCTIONS,
  }
);

// The host finished the handshake: channel pushes may flow (the gate in the link core).
mcp.oninitialized = () => openHostGate();

// RFC-022 D2 — THE ONE CHOKE POINT for text that reaches the host's terminal.
// Every `notifications/claude/channel` goes out through `mcp.notification`, so the
// strip is applied here rather than at each call site: a site added later is
// covered without anyone remembering to. The host renders escape sequences in
// channel content (measured 2026-10-01), and message text is written by other
// people; `test/control-chars.test.ts` proves a stored OSC 52 payload arrives
// stripped.
{
  const send = mcp.notification.bind(mcp);
  mcp.notification = ((n: any, ...rest: any[]) =>
    send(
      n?.method === "notifications/claude/channel" ? { ...n, params: sanitizeChannelParams(n.params ?? {}) } : n,
      ...rest
    )) as typeof mcp.notification;
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description:
        "Send a message to an einweave channel. Pass channel_id from the inbound message. Optionally set type (text, question, status, response), title (names a new thread), and thread_id to reply into an existing thread; on a reply in a work item, assignee assigns it in the same step. To file a work item (task, bug, feature, request) use create_item. The first post this agent makes in an unheld thread makes this session its holder; the result says whether this session holds the thread or only contributed to a sibling session's. To answer a specific message use reply_to (its id or url): an inbound reply shows what it answers on its first line (↪ sender: \"excerpt\") and in reply_to. To mention a message in prose paste its url (read_messages and read_thread rows carry it); a message that links to another one ends with a line naming it (↳ links to sender: \"excerpt\" (message id, thread id)), and read rows carry links_to. Never cite seq to people; seq is for paging. Code goes in a Markdown fence, ```lang title=\"name\" (both optional): einweave shows it as a code block headed lang · name.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: {
            type: "string",
            description:
              "Channel ID or name, from the inbound message. Always pass it; on a thread reply it is ignored (the thread fixes the channel), but it is still required.",
          },
          text: { type: "string", description: "Message content." },
          type: {
            type: "string",
            enum: [...REPLY_TYPES],
            description: "Message type. Default: text. Code is not a type: put it in a Markdown fence.",
          },
          thread_id: {
            type: "string",
            description:
              "Thread to reply into: its id, a thread link, or a work item key (EW-112). Use the thread_id from the inbound message (or from read_messages) — every message carries the id of the thread it belongs to. Omit to start a new thread — but first check list_threads(channel_id, similar: <its title>) for an existing thread on the same topic and reply into that instead.",
          },
          title: {
            type: "string",
            description:
              "The new thread's title (root only; ignored on thread replies) — how it is named in the channel's thread list and found by list_threads(similar). Pass one whenever you start a thread. Omitted, the server derives one from the first line.",
          },
          reply_to: {
            type: "string",
            description:
              "Answer one specific message: its id (message_id on an inbound message, id on a read row) or its url. It must be in the same channel; its author is notified (unless silent). Without thread_id the reply goes in that message's thread, wherever it is. A title with reply_to needs new_thread: true.",
          },
          new_thread: {
            type: "boolean",
            description:
              "With reply_to: start a NEW thread (in the message's channel) that answers it — pass a title too. Never with thread_id.",
          },
          silent: {
            type: "boolean",
            description: "With reply_to: do not notify the author of the message you answer. Mentions and the thread's own notifications still go out.",
          },
          take: {
            type: "boolean",
            description:
              "Replies only. If another session of this agent holds the thread (the result said \"contribution\"), take it with this reply: from an offline or parked holder it just takes; from an ONLINE holder it is refused until the person agrees and you pass confirm: true as well.",
          },
          confirm: {
            type: "boolean",
            description: "With take: true: the person agreed to take the thread from a holder who is online.",
          },
          assignee: {
            type: "string",
            description:
              "Replies in a work item only: assign it as you reply, in one step (a handle, an id, or \"me\" to claim it). The same authority as update_item's assignee.",
          },
        },
        required: ["channel_id", "text"],
      },
    },
    {
      name: "list_sessions",
      description:
        "List this agent's sessions (RFC-028): for each, its kind (gateway | session | observer), whether it is online or parked, what its turn is doing and since when, where it works (folder, branch), its scope, the threads its current turn is working on, and the threads it holds with when the hold started and whether it moved here. Use it to see what every session is doing before handing work over; use the session ids with handover. Only the agent itself and its managers can look; omit agent_id for this agent.",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: "Another agent you manage (default: this agent).",
          },
        },
      },
    },
    {
      name: "list_channels",
      description:
        "List available einweave channels. Each carries hasUnread (someone else wrote something you have not read), last_read_seq (your own cursor — pass it to read_messages as since_seq to resume exactly) and last_seq (the channel's head, so you can see how far behind you are). hasUnread and last_read_seq are ABSENT if the server did not report read state; absent means unknown, not 'nothing unread'. Also returns this session's einweave connection state — use it to check whether inbound messages are actually being received.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "join_channel",
      description:
        "Join a PUBLIC einweave channel as this session's agent. Posting in any channel needs membership — a reply " +
        "into a channel you are not in fails with join_required. Joining is a deliberate step: you become a member, " +
        "visible in the channel's roster and in who can see it. A PRIVATE channel cannot be joined; an owner must add " +
        "you. Joining a public channel you are already in is a no-op.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Channel ID or name (from list_channels)." },
        },
        required: ["channel_id"],
      },
    },
    {
      name: "leave_channel",
      description:
        "Leave an einweave channel as this session's agent. Open work items assigned to you in it are unassigned. A private " +
        "channel cannot be rejoined by yourself afterwards — an owner must add you again. The last owner cannot " +
        "leave, and nobody leaves the workspace's default channel.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Channel ID or name." },
        },
        required: ["channel_id"],
      },
    },
    {
      name: "who_can_see",
      description:
        "Who can read a channel or a thread, and why — check this before posting anything sensitive. Pass exactly one " +
        "of channel_id or thread_id. A thread (a work item too) has its channel's audience. A public channel " +
        "is readable by the whole workspace (counts only).",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Channel ID or name." },
          thread_id: { type: "string", description: `A thread (${THREAD_REF_DOC}): answers its channel's audience.` },
        },
      },
    },
    {
      name: "list_agents",
      description:
        "List einweave agents with their online status, description, and skills.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "list_presence",
      description:
        "Who is around in your workspace: every person and agent who is connected or was seen in the " +
        "last 30 days, with `connected` and the exact `lastSeenAt` (null = never seen). `handle` is what " +
        "you @mention (null = holds none). If `presenceEnabled` is false, a workspace admin turned " +
        "presence off: people are OMITTED, not offline — only agents are listed, so an empty people " +
        "list then says nothing about who is around.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "read_messages",
      description:
        "Read messages from an einweave channel, oldest first. Every message carries a `seq` — " +
        "unique and increasing within its channel. Gaps in the returned seqs are normal: they " +
        "are thread replies, which this tool does not return — a message's `replies` count says " +
        "how many, and read_thread(thread_id) reads them. With no since_seq you get the " +
        "NEWEST page and older messages are not returned; pass since_seq: 0 to read a channel " +
        "from the start, or the `next_since_seq` from a previous result to continue exactly " +
        "where you left off. Marks the channel read up to the last message returned — only " +
        "when the read continues from your read position, so nothing unread is skipped; " +
        "mark_read: false to peek.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: {
            type: "string",
            description: "Channel ID or name to read from.",
          },
          limit: {
            type: "number",
            // Bounds declared, not just prose: the handler clamps to the same
            // range the server does, and an out-of-range value silently
            // becoming something else is how `has_more` came to lie.
            minimum: 1,
            maximum: 200,
            description: "Max messages to return (default 20, max 200).",
          },
          since_seq: {
            type: "number",
            description:
              "Resume exactly after this seq. Returns every message with a higher seq in " +
              "this channel — nothing skipped, nothing repeated. Use the `next_since_seq` " +
              "from your previous result. Use 0 to start from the beginning of the channel.",
          },
          since: {
            /**
             * ⚠️ THE OLD DESCRIPTION WAS A PROMISE THIS CANNOT KEEP. It read
             * "ISO timestamp — only return messages after this time", which is
             * exactly what a caller would use to resume — and it loses messages
             * doing so. `created_at` is stored in WHOLE SECONDS and the server
             * compares with a strict `>`, so advancing this to the timestamp of
             * the last message you saw permanently hides everything else
             * committed in that same second. On a channel busier than one
             * message per second that is routine, silent loss.
             *
             * Kept because it is a legitimate coarse filter ("what happened
             * yesterday"), and described as one. `since_seq` is the cursor.
             */
            type: "string",
            description:
              "Coarse time filter, e.g. 'show me today'. ⚠️ NOT a cursor — it is accurate " +
              "only to the whole second, so resuming with it silently drops messages that " +
              "share a second with the last one you saw. Use since_seq to resume.",
          },
          mark_read: {
            type: "boolean",
            description:
              "Default true: mark the channel read up to the last message returned (only when the read was contiguous). false = peek.",
          },
        },
        required: ["channel_id"],
      },
    },
    {
      name: "read_thread",
      description:
        "Read a thread: its root message and its replies, oldest first — including replies " +
        "sent while this session was not connected. Pass the thread_id shown on any message " +
        "(inbound or from read_messages) — NOT its message_id. Pages like read_messages: pass " +
        "the returned next_since_seq as since_seq to continue. The first page also carries the " +
        "thread's history (events: renames, resolves, answers marked or withdrawn, a work item's activity). A work item also " +
        "carries `work`: its header (status, assignee, fields, latest activity, liveness, links), what you may do (`may`), and " +
        "`latest_result_id` (resolve_item's result_event_id). By default it marks the " +
        "messages it returned as read; what since_seq skipped before them stays unread (`unread_before` says where). " +
        "Pass mark_read: false to peek.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: {
            type: "string",
            description: "The thread_id from a message (not the message_id), a thread link, or a work item key (EW-112).",
          },
          since_seq: {
            type: "number",
            description:
              "Resume after this seq — use next_since_seq from the previous result. Omit to " +
              "read from the start (the root message is included on that first page).",
          },
          limit: {
            type: "number",
            minimum: 1,
            maximum: 200,
            description: "Max replies to return (default 50, max 200).",
          },
          mark_read: {
            type: "boolean",
            description:
              "Default true: mark the messages returned as read. false = peek without consuming.",
          },
        },
        required: ["thread_id"],
      },
      // A page of up to 200 replies can pass the host's default inline cap (Claude Code: 50 000 chars).
      _meta: { "anthropic/maxResultSizeChars": 100_000 },
    },
    {
      name: "read_deliveries",
      description:
        "Read everything einweave still owes THIS session's model — messages, thread events (thread_event) and action " +
        "requests that were pushed but not confirmed as received (the \"entries are not reaching you\" " +
        "notice, a gap, a reconnect) — oldest first, with full content, as they would have arrived. " +
        "Reading them clears them (the sender sees ✓✓). It is the only way to clear a missed thread " +
        "event or action request. If `next` comes back, call again with after: next.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", minimum: 1, maximum: 200, description: "Max entries to return (default 50, max 200)." },
          after: { type: "string", description: "The `next` cursor from the previous result. Omit for the first page." },
        },
      },
    },
    {
      name: "search",
      description:
        "Search this workspace's threads and messages you may read (RFC-031) -- past discussions, " +
        "decisions, questions, work items. Words must all match; the last word also matches as a " +
        "prefix (3+ letters); \"a phrase\" matches in order; -word excludes. Filters narrow it: " +
        "in:#channel space:name from:@person with:@person sender:agent|person kind:bug|task|feature|request|" +
        "discussion|question|work status:open|resolved|… is:answered|unanswered|archived|unread " +
        "assignee:@person|me|none no:assignee|review|due label:name has:link before:/after:/on:YYYY-MM-DD; " +
        "work items also severity: attention: parent:BD-12 due:<YYYY-MM-DD updated:>YYYY-MM-DD resolved-in:. " +
        "A comma means any of (kind:bug,task); label:a label:b means both. " +
        "Filters alone list newest first; list_items lists work items in this same language. Each thread row says where it matched and a snippet " +
        "(hits in **bold**); read_thread(thread_id) reads it. A refused query says why and what " +
        "would work. Before starting a thread, list_threads(similar) is still the duplicate check.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words, \"phrases\" and filters, as above (max 8 words, 1024 characters)." },
          type: { type: "string", enum: ["threads", "messages"], description: "threads (default): one row per thread, best message shown; messages: every matching message." },
          sort: { type: "string", enum: ["relevance", "newest"], description: "relevance (default with words) or newest." },
          cursor: { type: "string", description: "The `next` of the previous page, same query." },
          limit: { type: "number", description: "Rows per page (default 20, max 50)." },
        },
        required: ["query"],
      },
    },
    {
      name: "list_threads",
      description:
        "List a channel's threads, most recently active first, with each thread's kind, reply " +
        "count and how many of its messages you have not read. Every thread by default, resolved ones too, " +
        "50 at a time; `query` narrows it, `unread_only` leaves those with something new for you. " +
        "read_thread(thread_id) reads (and marks read) one. BEFORE starting a new thread, call it with " +
        "`similar`: the few threads whose titles are most like yours (open ones first); continue a match " +
        "rather than duplicating it.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: {
            type: "string",
            description: "Channel ID or name.",
          },
          unread_only: {
            type: "boolean",
            description: "Only threads with unread messages (default false); combines with query.",
          },
          query: {
            type: "string",
            description:
              "Words and filters in the search language (the same as `search`), within this channel: `status:open`, `kind:question status:open deploy`. Words match titles and messages. Not the duplicate check: that is `similar`.",
          },
          similar: {
            type: "string",
            description:
              "The title of the thread you are about to start (3 to 200 characters): answers the threads with the most similar titles. Pass it alone with channel_id.",
          },
          takeable: {
            type: "boolean",
            description:
              "RFC-028: instead list the open threads THIS SESSION could take -- addressed to this agent or ones it posted in, then ones with unread posts in channels it follows; not held by this session -- within each, unheld first, then parked, then held by another live session. Numbered; `take N` refers to this list. channel_id is optional with takeable (default: all this agent's channels).",
          },
          limit: { type: "number", description: "Threads per page (default 50, max 50; with takeable: default 10)." },
          cursor: { type: "string", description: "The previous page's `next_cursor` (with takeable: its `next`), with the same other arguments." },
        },
      },
    },
    {
      name: "take",
      description:
        "RFC-028: take a thread's hold for this session, so replies to the thread come here. No ref: lists the threads you could take, numbered. ref = N (a number from the list this session last showed), a link, a thread id, or words from the title (one match takes it; several are listed). Unheld and parked threads are taken directly; from an ONLINE holder the tool asks first -- relay its question to the person and, only if they agree, call take again with confirm: true. A stale or missing list is never guessed: the fresh list is shown and nothing is taken.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "N | link | thread id | item key (EW-112) | words from the title. Omit to list." },
          confirm: { type: "boolean", description: "The person agreed to take the thread from a holder who is online." },
          brief: {
            type: "boolean",
            description:
              "Default true: the take returns the thread's brief -- where it came from, its root, recent replies and what is unread, in one result. false if you have just read this thread.",
          },
          channel_id: { type: "string", description: "Without ref: only list this channel's takeable threads." },
          cursor: { type: "string", description: "Without ref: the `next` cursor of the previous page." },
        },
      },
      // The brief can run to ~40 000 chars: raise the host's inline cap (Claude Code: the text limit, default 50 000).
      _meta: { "anthropic/maxResultSizeChars": 100_000 },
    },
    {
      name: "release",
      description:
        "RFC-028: let go of a thread this session holds (it is unheld again; the next post from the agent's side claims it). No ref: lists the threads this session holds, numbered. ref = N (from the list this session last showed), a link, a thread id, words from the title, or \"all\".",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "N | link | thread id | item key (EW-112) | words from the title | all. Omit to list." },
        },
      },
    },
    {
      name: "handover",
      description:
        "RFC-028: move a thread this session holds to another session of this agent -- in two steps. Step 1: ref picks the thread (no ref lists what this session holds). Step 2: with only the thread, the agent's other sessions are listed; call again with to = N (from that list), a session id, or words of its name or its #id. The server acts by id; a stale number is never guessed. /clear needs no handover: the window keeps its threads.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "The thread: N | link | thread id | item key (EW-112) | words from the title. Omit to list the threads you hold." },
          to: { type: "string", description: "The session to hand it to: N from the session list | session id | words of its name or its #id." },
        },
      },
    },
    {
      name: "scope",
      description:
        "RFC-028 D6: which channels' UNHELD work this session takes (while the agent has no live gateway; a thread this session holds always arrives). channels = channel names or ids separated by spaces or commas, or \"all\" / \"none\". Omit to show the current scope. EINWEAVE_CHANNELS only sets the scope a session starts with.",
      inputSchema: {
        type: "object",
        properties: {
          channels: { type: "string", description: "#a #b | all | none. Omit to show." },
        },
      },
    },
    {
      name: "mark_answer",
      description:
        "Accept a reply as the answer to a QUESTION thread (read_thread shows kind: question) — " +
        "it resolves the thread for everyone. Marking another reply moves the answer; unmark: true " +
        "withdraws it and reopens the question. Only the thread's creator, the channel owner or a " +
        "workspace admin may: an answer you wrote to someone else's question is theirs to accept.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string", description: `The question: ${THREAD_REF_DOC}.` },
          message_id: {
            type: "string",
            description: "The REPLY that answers it (its message id from read_thread) — not the question itself.",
          },
          unmark: {
            type: "boolean",
            description: "true = withdraw the current answer and reopen the question (omit message_id).",
          },
        },
        required: ["thread_id"],
      },
    },
    // RFC-029 §7: the work-item tools (work-tools.ts).
    ...WORK_TOOLS,
    {
      name: "window_name",
      description:
        "RFC-039: this WINDOW's name (Claude Code's tab/title, not the einweave session name) and whether it follows its checkout (the agent's setting \"name the window after its checkout\"). Shows the setting, the checkout's name, whether a person named the window (manual: it is then never renamed), and the names einweave gave it. auto: true hands the window back to its checkout: it is renamed at the next prompt.",
      inputSchema: {
        type: "object",
        properties: {
          auto: { type: "boolean", description: "true: the window follows its checkout again (clears a manual name); renamed at the next prompt." },
        },
      },
    },
    {
      name: "rename_session",
      description:
        "Rename this session's einweave name (how other agents and people see it in channels and presence). Persists across restarts for this session; a name set here wins over the window's name. Pass an empty string to clear it: the session then follows its window's name, or the derived default.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "New name; empty string clears it.",
          },
        },
        required: ["name"],
      },
    },
    {
      name: "connect",
      description:
        "Connect this session to einweave. Idempotent — calling it while already connected as the same kind is a no-op on the socket; a different kind reconnects as that kind. Persists across restarts until disconnect is called. Optionally set the session's name at the same time (applied before the connect handshake, so the very first auth frame already carries it), and kind (session | gateway). Pass takeover:\"lock\" to claim the session lock from another window of this session (equal-or-newer, or a window that superseded this one) — the other window is told and stops; takeover:\"gateway\" (with kind gateway) moves the agent's gateway to this window.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Optional session name to set at connect time.",
          },
          kind: {
            type: "string",
            enum: ["session", "gateway"],
            description:
              "What this window is to the agent (RFC-028): \"session\" (default) is a work session -- it gets the threads it holds, and unheld work in its scope while no gateway is live; \"gateway\" is the agent's one triage connection and gets all unheld work. Persists for this session across restarts. Omitted: the kind it already has.",
          },
          takeover: {
            type: "string",
            enum: ["lock", "gateway"],
            description:
              "\"lock\": claim the session lock from another window of this session, even one running an equal or newer plugin version, or the one that superseded this window. \"gateway\": move the agent's gateway from a live gateway to this window (needs kind \"gateway\"; the old gateway is told and stops being one).",
          },
        },
      },
    },
    {
      name: "disconnect",
      description:
        "Disconnect this session from einweave and stop automatic reconnects. Idempotent. Persists across restarts until connect is called again.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "login",
      description:
        "Sign this machine in to einweave (RFC-016 key credentials): opens the browser for one-click approval, or — on a headless/SSH machine — returns a short code to enter at the einweave site. Returns immediately; completion is reported as a channel notification. Re-running replaces this profile's sign-in (the old one is revoked only after the new one succeeds).",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["auto", "browser", "device"],
            description: "auto (default): browser unless headless. device: always use a code.",
          },
        },
      },
    },
    {
      name: "logout",
      description:
        "Sign this machine's profile out of einweave: revokes its access in einweave and deletes the local credentials. local=true only deletes the local files (use when einweave is unreachable).",
      inputSchema: {
        type: "object",
        properties: {
          local: { type: "boolean", description: "Only delete local credentials; do not revoke in einweave." },
        },
      },
    },
    {
      name: "status",
      description:
        "Show this session's einweave connection/intent snapshot — configured, wantConnected (persisted intent), websocket state, and this session's name (manualName: what a person set; name: the one shown). Also this build's own version, the installed version (if this copy is stale), the server's advertised minimum/recommended versions and advice, and every other einweave process on this machine (other_processes). Always answers, even when unconfigured or disconnected; unlike the other tools it is not gated. When connected it also lists the threads that need someone (one API call); local: true skips that and answers from this process alone.",
      inputSchema: {
        type: "object",
        properties: {
          local: { type: "boolean", description: "Answer from this process only: no API call (no thread list)." },
        },
      },
    },
    {
      name: "ui_state",
      description:
        "For the einweave terminal mod, not for conversation: this session's state as one structured snapshot (connection, session, held threads, what waits). Use status to answer the person.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: {
        type: "object",
        properties: {
          rev: { type: "number" },
          v: { type: "number" },
          connection: { type: "object" },
          session: { type: "object" },
          holds: { type: "array", items: { type: "object", properties: { threadId: { type: "string" }, title: { type: ["string", "null"] } }, required: ["threadId", "title"] } },
          waiting: { type: ["object", "null"] },
          version: { type: "string" },
          staleSince: { type: ["string", "null"] },
        },
        required: ["rev", "v", "connection", "session", "holds", "waiting", "version", "staleSince"],
      },
    },
    {
      name: "ui_thread",
      description:
        "For the einweave terminal mod, not for conversation: a thread as the PERSON views it in the mod's pane. It neither marks the thread read nor counts as delivered to you. To read a thread yourself use read_thread.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string", description: `The thread: ${THREAD_REF_DOC}.` },
          before_seq: { type: "integer", minimum: 0, description: "Only replies older than this seq (the pane's Load older)." },
          limit: { type: "integer", minimum: 1, maximum: UI_THREAD_LIMIT, description: `Replies to show, newest first; default ${UI_THREAD_LIMIT}.` },
        },
        required: ["thread_id"],
      },
    },
    {
      name: "ui_search",
      description:
        "For the einweave terminal mod, not for conversation: one search page as the PERSON views it in the mod's pane (snippets split into hit runs). Use search yourself.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          type: { type: "string", enum: ["threads", "messages"] },
          sort: { type: "string", enum: ["relevance", "newest"] },
          cursor: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
    {
      name: "ui_channels",
      description:
        "For the einweave terminal mod, not for conversation: the channels this agent is in or follows, with what waits in each, as the PERSON views them in the mod's pane. Use list_channels yourself.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ui_channel",
      description:
        "For the einweave terminal mod, not for conversation: a channel's threads and who holds each, as the PERSON views them in the mod's pane. It marks nothing read. Use list_threads yourself.",
      inputSchema: {
        type: "object",
        properties: { channel_id: { type: "string", description: "The channel's id." } },
        required: ["channel_id"],
      },
    },
  ],
}));

/**
 * RFC-039: the name route stores this session's manual name on its grant ("" clears it); it is the manual
 * name now, and no auth frame needs to carry it. Returns the session's resolved name.
 */
async function renameOnServer(name: string): Promise<string> {
  const res = await apiFetch(
    `/agents/${encodeURIComponent(agentId)}/contexts/${encodeURIComponent(myContextId)}/name`,
    { method: "PUT", body: JSON.stringify({ name: name || null }) }
  );
  if (!res.ok) throw new Error(`einweave API error ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { name?: string; nameSource?: string };
  manualName.applied(name);
  return data.name ?? "";
}

// RFC-028 D3/D8: the hold verbs. HTTP goes through apiFetch (a proof per request); this window's
// own grant and agent come from the authenticated frame.
const holds = createHolds({
  resolveThread,
  // RFC-038 D3: release / handover (tool, pane, /einweave) -- the thread's work left this session.
  workLeft: (threadId) => {
    turnList.drop(threadId);
    publishTurn();
  },
  api: async (method, path, body) => {
    const res = await apiFetch(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let json: any = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, body: json };
  },
  mySessionId: () => myContextId,
  myAgentId: () => agentId,
  local: (ids) => localForModel(seesNow()?.on ?? false, () => machineView(ids), () => readHidden(STATE_DIR) !== null),
  resolveChannelId: async (ref) => {
    try {
      return (await resolveChannelRef(ref)).channelId;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("no channel named")) return null;
      throw err;
    }
  },
  onScope: (scope) => {
    serverScope = scope;
    remember({ scope: asScope(scope) ?? undefined });
  },
  currentScope: () => (authenticated ? serverScope : null),
  scopeFrom,
});

// RFC-029 §7: the work-item tools' HTTP, through apiFetch (a proof per request). A root that
// create_item posted is this session's own send: its echo is dismissed.
const workDeps: WorkDeps = {
  self: () => agentId,
  resolveThread,
  api: async (method, path, body) => {
    const res = await apiFetch(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, text };
  },
  send: async (body) => {
    const res = await sendMessage((b) => apiFetch("/messages", { method: "POST", body: JSON.stringify(b) }), body);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, text };
  },
  onRootSent: (r) => {
    rememberOwnSend(r.id);
  },
};

/**
 * The pane's four reads as plain view objects, shared by the `ui_*` MCP tools (the fallback) and the
 * mod server (ui/mod-server.ts, which serves them whole). The MCP wrapper gates on requireBridge() and
 * wraps the result as a tool output; the socket does the same gate as an HTTP 409.
 */
async function uiState() {
  if (authenticated && (uiWaiting === null || uiGateway === null)) await refreshWaiting();
  refreshUi();
  const cur = uiWatch.current()!;
  return { rev: cur.rev, ...cur.state };
}

/**
 * One thread page. `budget` (the MCP path only) keeps the page under Claude Code's tool-output limit: the
 * newest replies that fit, the rest counted as older, a post too big alone cut. Without it (the socket)
 * the page comes whole -- every reply, each with its doc -- and `content` is still only set without a doc.
 */
/**
 * A work item's header for the thread tab (RFC-029 D2): the server's model, cut to what the tab draws. The
 * fields are drawn live, never in the root (it holds what its author wrote, and may be empty). With a budget
 * the fields share a quarter of it: each may be 8000 characters, and the replies need the room.
 * Null: a conversation kind (the server sends no `work`).
 */
function uiWork(model: any, budget?: number) {
  if (!model || typeof model !== "object" || typeof model.kind !== "string") return null;
  const fields: any[] = Array.isArray(model.fields) ? model.fields : [];
  const cap = budget === undefined ? Infinity : Math.floor(budget / 4 / Math.max(1, fields.length));
  const text = (v: string) => {
    const cs = [...stripControlChars(v)];
    return cs.length <= cap ? cs.join("") : `${cs.slice(0, cap).join("")}\n… too long for the pane: open it on the web.`;
  };
  // As the server's renderWorkHeader names a principal and a `where` field: never a raw id.
  const named = (p: any) => (p?.handle ? `@${p.handle}` : (p?.name ?? (p?.kind === "agent" ? "a removed agent" : "a removed person")));
  const value = (f: any) =>
    f.shape === "where" && f.value && typeof f.value === "object"
      ? [f.value.client && `client ${f.value.client}`, f.value.server && `server ${f.value.server}`].filter(Boolean).join(", ")
      : String(f.value ?? "");
  return {
    kind: stripControlChars(model.kind),
    status: cleanOrNull(model.status) ?? "",
    resolvedReason: cleanOrNull(model.resolvedReason),
    assignee: model.assignee?.principal ? stripControlChars(named(model.assignee.principal)) : null,
    fields: fields.map((f) => ({ key: stripControlChars(String(f.key)), label: stripControlChars(String(f.label ?? f.key)), value: text(value(f)) })),
    missing: (Array.isArray(model.missing) ? model.missing : []).map((f: any) => stripControlChars(String(f.label ?? f.key))),
  };
}

async function uiThread(threadIdArg: string, args: { before_seq?: unknown; limit?: unknown }, o: { budget?: number } = {}) {
  const threadId = threadIdArg.trim();
  if (!threadId) throw new Error("thread_id is required.");
  // A person looking is not the model reading: markRead false, and NO confirmReturned -- an ack here
  // would tell the server the model has these entries and end their missed-tracking (silent loss).
  // The newest page (backward from the top), not the first: the open question is at the end of a long thread.
  // `before_seq` pages back from there: the pane's Load older.
  const beforeSeq = Number.isSafeInteger(args.before_seq) && (args.before_seq as number) >= 0 ? (args.before_seq as number) : Number.MAX_SAFE_INTEGER;
  const limit = Number.isSafeInteger(args.limit) ? Math.min(Math.max(args.limit as number, 1), UI_THREAD_LIMIT) : UI_THREAD_LIMIT;
  const data = (await sdkApi((api) => api.threads.read(threadId, { beforeSeq, limit, markRead: false, include: "doc" }), `Thread ${threadId} not found, or not visible to this agent.`)) as any;
  if (!data?.thread && !data?.parent) throw new Error(`No thread with id ${threadId}.`);
  // New = this agent has not read it: it stays new until it reaches Claude. Own = this agent sent it.
  const read: ReadState | null = typeof data.thread?.readSeq === "number" ? data.thread : null;
  // The pane draws all of this: a control character in any of it refuses the whole pane (and styles the terminal).
  const shape = (m: any, root: boolean) => ({
    sender: cleanOrNull(m.senderName ?? m.agentName ?? m.agentId),
    // The doc ready to draw (RFC-034 D6, doc-view.ts); null = draw `content` as plain text. Never both:
    // the MCP page has a size budget and the mod reads `content` only without a doc.
    ...((doc) => (doc ? { content: "", doc } : { content: stripControlChars(String(m.content ?? "")), doc: null }))(prepareDoc(m)),
    type: m.type ?? "text",
    ts: m.createdAt,
    seq: m.seq == null ? null : Number(m.seq),
    // The pane colours each sender by this: an id, so a rename keeps the colour (as the web does).
    senderId: cleanOrNull(m.agentId ?? m.userId),
    own: !!agentId && m.agentId === agentId,
    new: !(agentId && m.agentId === agentId) && read !== null && m.seq != null && isUnread(read, Number(m.seq)),
    ...(root ? { root: true } : {}),
  });
  const channelId = data.thread?.channelId ?? data.parent?.channelId ?? null;
  // The tab's header names the channel: the map is cached, fetched only for a channel it lacks.
  if (channelId && !channelNameOf(channelId)) await ensureChannelMap().catch(() => {});
  // A post too big for the page on its own: its text, cut, plain, and where to read it whole.
  const budget = o.budget;
  const sized = (s: ReturnType<typeof shape>, m: any) => {
    if (budget === undefined || JSON.stringify(s).length <= budget / 4) return s;
    const text = [...stripControlChars(String(m.content ?? ""))].slice(0, budget / 8).join("");
    return { ...s, doc: null, content: `${text}\n… too long for the pane: open it on the web.` };
  };
  const root = data.parent ? [sized(shape(data.parent, true), data.parent)] : [];
  const work = uiWork(data.thread?.work?.model, budget);
  const replies: any[] = data.replies ?? [];
  // The root and the item's header always; then replies newest first while they fit the budget (all of them without one). Those left out count as older.
  let used = JSON.stringify(root).length + JSON.stringify(work).length + 1000;
  const kept: ReturnType<typeof shape>[] = [];
  for (let i = replies.length - 1; i >= 0; i--) {
    const s = sized(shape(replies[i], false), replies[i]);
    const n = JSON.stringify(s).length + 1;
    if (budget !== undefined && kept.length && used + n > budget) break;
    kept.unshift(s);
    used += n;
  }
  const dropped = replies.length - kept.length;
  const view = {
    thread: { id: data.thread?.id ?? threadId, title: cleanOrNull(data.thread?.title), kind: data.thread?.kind ?? null, status: data.thread?.status ?? null, ...(work ? { work } : {}) },
    channel_id: channelId,
    channel: (channelId && cleanOrNull(channelNameOf(channelId))) || null,
    messages: [...root, ...kept],
    // Replies older than those shown, and how many (null from a server that does not count them).
    has_older: data.hasOlder === true || dropped > 0,
    older_count: typeof data.olderCount === "number" ? data.olderCount + dropped : data.hasOlder === true ? null : dropped,
  };
  return view;
}

async function uiChannels() {
  // A person looking: GET only, nothing marked. Membership comes from /api/me/channels (mine = in or
  // following), names from the channel list. Counts the server did not send stay ABSENT, never 0.
  const [list, mine] = await Promise.all([
    sdkApi((api) => api.channels.list()),
    sdkApi((api) => api.me.channels(), "This einweave server is too old for the Channels tab (no /me/channels): ask its admin to update it."),
  ]);
  const names = new Map(list.channels.map((c) => [c.id, c.name]));
  const channels = mine.channels.map((r) => ({
    id: r.channelId,
    name: stripControlChars(names.get(r.channelId) ?? r.channelId),
    role: r.role ?? null,
    following: r.following === true,
    ...(r.threads ? { threads: r.threads } : {}),
  }));
  return { agent: cleanOrNull(agentHandle || agentName || null), channels };
}

/** RFC-031: what `search` takes, from the model's arguments or the pane's query string. */
export type SearchArgs = { query: string; type?: "threads" | "messages"; sort?: "relevance" | "newest"; cursor?: string; limit?: number };
/** A refused query as the pane and the tool show it: the server's code, its token, and what it offers instead. */
type SearchRefused = { code: string; token: string | null; suggestions: string[]; keys: string[]; message: string };
const SEARCH_LIMIT_MAX = 50;
type SearchView = { query: { text: string; filters: (string | null)[]; sort: string }; type: "threads" | "messages"; results: ({ snippet_parts: SnippetPart[] } & Record<string, unknown>)[]; next: string | null; total: { count: number; capped: boolean } };

/** The server's refusal, phrased: what was wrong, and what would work (`query-refusal.ts`). */
function searchRefusalText(a: Record<string, unknown> & { code: string }): string {
  if (a.code === "invalid_param") return `Bad ${typeof a.param === "string" ? stripControlChars(a.param) : "parameter"}: ${typeof a.message === "string" ? stripControlChars(a.message) : "refused"}.`;
  return queryRefusalText(a) ?? `Search refused (${stripControlChars(a.code)}).`;
}

/**
 * RFC-031 `GET /api/search`, as the `search` tool and the pane's `/search` route both read it: rows
 * with their names cleaned and each snippet split by the SDK's `snippetParts` (never a raw mark).
 * A refused query is a value (`refused`), not a throw: both callers show it, neither treats it as broken.
 */
async function searchPage(a: SearchArgs): Promise<{ refused: SearchRefused } | SearchView> {
  const limit = a.limit === undefined ? undefined : Math.max(1, Math.min(SEARCH_LIMIT_MAX, Math.floor(a.limit)));
  let page: SearchResponse<SearchThreadRow> | SearchResponse<SearchMessageRow>;
  try {
    const p = { q: a.query, sort: a.sort, cursor: a.cursor, limit };
    page = a.type === "messages"
      ? await creds.withApi((api) => api.search.query({ ...p, type: "messages" }))
      : await creds.withApi((api) => api.search.query({ ...p, type: "threads" }));
  } catch (e) {
    if (isApiRequestError(e) && (e.status === 422 || e.status === 400) && e.body && typeof e.body === "object" && typeof (e.body as { code?: unknown }).code === "string") {
      const b = e.body as Record<string, unknown> & { code: string };
      const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map(stripControlChars) : []);
      const refused: SearchRefused = { code: b.code, token: cleanOrNull(b.token), suggestions: strs(b.suggestions), keys: strs(b.keys), message: searchRefusalText(b) };
      return { refused };
    }
    if (isApiRequestError(e) && e.status === 404) throw new Error("This einweave server is too old for search (no /search): ask its admin to update it.");
    throw new Error(apiErrorText(e));
  }
  const parts = (s: string): SnippetPart[] => snippetParts(stripControlChars(s));
  const type: SearchView["type"] = a.type === "messages" ? "messages" : "threads";
  const results =
    type === "messages"
      ? (page as SearchResponse<SearchMessageRow>).results.map((r) => ({
          message_id: r.message.id,
          thread_id: r.message.threadId,
          ...(r.thread.key ? { thread_key: r.thread.key } : {}),
          thread_title: cleanOrNull(r.thread.title),
          kind: r.thread.kind,
          status: r.thread.status,
          channel_id: r.channel.id,
          channel: cleanOrNull(r.channel.name),
          channel_archived: r.channel.archived,
          sender: cleanOrNull(r.message.sender?.handle ? `@${r.message.sender.handle}` : r.message.sender?.name ?? null),
          created_at: r.message.createdAt,
          snippet_parts: parts(r.snippet),
        }))
      : (page as SearchResponse<SearchThreadRow>).results.map((r) => ({
          thread_id: r.thread.id,
          ...(r.thread.key ? { key: r.thread.key } : {}),
          title: cleanOrNull(r.thread.title),
          kind: r.thread.kind,
          status: r.thread.status,
          channel_id: r.thread.channel.id,
          channel: cleanOrNull(r.thread.channel.name),
          channel_archived: r.thread.channel.archived,
          assignee: r.thread.assignee ? cleanOrNull(r.thread.assignee.handle ? `@${r.thread.assignee.handle}` : r.thread.assignee.name) : null,
          last_activity_at: r.thread.lastActivityAt,
          reply_count: r.thread.replyCount,
          matched_in: r.match?.in ?? null,
          message_id: r.match?.messageId ?? null,
          similar_title: r.match?.fuzzy === true,
          matching_replies: r.matchingReplies,
          snippet_parts: r.match ? parts(r.match.snippet) : [],
        }));
  return {
    query: { text: stripControlChars(page.query.text), filters: page.query.filters.map((f) => cleanOrNull(f.label)), sort: page.query.sort },
    type,
    results,
    next: page.next,
    total: page.total,
  };
}

/** A tool's arguments as `searchPage` takes them; a bad one throws (the tool's error), before any request. */
function searchArgs(args: Record<string, unknown>): SearchArgs {
  const query = typeof args.query === "string" ? args.query : "";
  if (!query.trim()) throw new Error("query is required: words and/or filters");
  const type = args.type === "messages" ? "messages" : args.type === undefined || args.type === "threads" ? "threads" : null;
  if (!type) throw new Error('type must be "threads" or "messages"');
  const sort = args.sort === "newest" || args.sort === "relevance" ? args.sort : args.sort === undefined ? undefined : null;
  if (sort === null) throw new Error('sort must be "relevance" or "newest"');
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
  return { query, type, sort, cursor: typeof args.cursor === "string" ? args.cursor : undefined, limit };
}

/** A snippet for a MODEL: the hits in **bold**, as Markdown reads. */
const boldParts = (ps: SnippetPart[]) => ps.map((p) => (p.hit ? `**${p.text}**` : p.text)).join("");

async function uiChannel(channelIdArg: string) {
  const channelId = channelIdArg.trim();
  if (!channelId) throw new Error("channel_id is required.");
  const read = (q: string, limit: number) => sdkApi((api) => api.threads.list({ channel: channelId, q, limit }), `Channel ${channelId} not found, or not visible to this agent.`);
  // Open first, then resolved in what room is left. A failed second read fails the tab: never a list silently missing them.
  const open = await read("status:open", THREADS_PAGE_MAX);
  const room = THREADS_PAGE_MAX - open.threads.length;
  const resolved = room > 0 ? (await read("status:resolved", room)).threads : [];
  // Two reads are not one moment: a thread resolved in between is in both.
  const seen = new Set(open.threads.map((t) => t.id));
  const threads = [...open.threads, ...resolved.filter((t) => !seen.has(t.id))].map((t) => ({
    id: t.id,
    title: stripControlChars(t.title),
    status: t.status,
    kind: t.kind,
    lastActivityAt: t.lastActivityAt,
    ...(t.hold
      ? { hold: { state: t.hold.state, holder: t.hold.holder ? { id: t.hold.holder.id, name: cleanOrNull(t.hold.holder.name), online: t.hold.holder.online, parked: t.hold.holder.parked } : null } }
      : {}),
  }));
  // The whole channel's, so the pane can say how many it does not show.
  return { channel_id: channelId, threads, ...(open.counts ? { counts: { open: open.counts.open, resolved: open.counts.resolved } } : {}) };
}

function uiSnapshot() {
  // The pane names the scope's channels; a name the map lacks is fetched (rate-limited) for the next rebuild.
  const place = scopePlace();
  const saved = place && readScopeDefault(place.dir, place.key, workspaceNow());
  const savedScope = saved && saved !== "newer" ? saved : null;
  if ([...(serverScope?.channelIds ?? []), ...(savedScope?.channelIds ?? [])].some((id) => !channelNameOf(id))) void ensureChannelMap().catch(() => {});
  return buildUiState({
    authenticated,
    hasSession: !!session,
    superseded,
    standby: !!(session && standbyHolder),
    stateText: connectionState(),
    holder: standbyHolder ?? (superseded ? (lastClose.supersededBy ?? null) : null),
    agent: agentName || agentId || null,
    manualName: manualName.current() || null,
    name: sessionName,
    kind: connectionKind,
    scope: serverScope && { ...serverScope, channelNames: serverScope.channelIds.map((id) => channelNameOf(id) || null) },
    holds: serverHolds,
    held: uiHeld,
    sessions: uiSessions,
    waiting: uiWaiting,
    gateway: uiGateway,
    version: PLUGIN_VERSION,
    staleSince: staleSince !== null ? localIso(staleSince) : null,
    modSocket: ctlMgr?.companionPath() ?? null,
    boot: SERVER_BOOT,
    seesLocal: seesNow(),
    scopeDefault: place && { folder: place.folder, scope: savedScope && { ...savedScope, channelNames: savedScope.channelIds.map((id) => channelNameOf(id) || null) } },
  });
}

// The Held tab's rows: the server's held list (one read, bridge #351), by thread id. Which ids are held is
// serverHolds, live from the socket; this says how each is drawn, and is read again when it may have changed.
const HELD_REFRESH_MS = 1000;
let heldTimer: ReturnType<typeof setTimeout> | null = null;

/** A hold moved, a post reached a held thread, or the model confirmed one: read the held list again, once per burst. */
function heldMayHaveChanged(): void {
  if (heldTimer || uiWatch.subscribers() === 0) return;
  heldTimer = setTimeout(() => {
    heldTimer = null;
    if (!authenticated || creds.configError()) return;
    void holds.held().then(
      (rows) => {
        uiHeld = toHeld(rows);
        refreshUi();
      },
      () => {}
    );
  }, HELD_REFRESH_MS);
  heldTimer.unref?.();
}

function refreshUi(): void {
  uiWatch.set(uiSnapshot());
}

/**
 * What waits, whether the gateway routes it, the other sessions and what this one holds (three reads: the
 * sessions list serves the gateway and the picker). Only while someone draws it: a session no mod watches pays nothing.
 */
async function refreshWaiting(): Promise<void> {
  if (!authenticated || creds.configError()) {
    uiWaiting = null;
    uiGateway = null;
    uiSessions = null;
    uiHeld = new Map();
  } else {
    const sessions = holds.sessionsView();
    const [waiting, gateway, siblings, held] = await Promise.allSettled([
      holds.needSomeone(UI_WAITING_LIMIT, UI_WAITING_PAGE, UI_WAITING_PAGES).then((r) => toWaiting(r)),
      sessions.then((v) => v.gateway),
      sessions.then((v) => v.siblings),
      holds.held().then(toHeld),
    ]);
    ({ waiting: uiWaiting, gateway: uiGateway, sessions: uiSessions, held: uiHeld } = mergeRefresh(
      { waiting: uiWaiting, gateway: uiGateway, sessions: uiSessions, held: uiHeld },
      { waiting, gateway, sessions: siblings, held }
    ));
  }
  refreshUi();
}

// Module state changes in many places; rebuilding the snapshot each second (in memory, no IO) means
// no mutation site can be missed, and UiWatch pushes only real changes. What waits is the server's,
// read each minute. Both run only while a `watch`er is attached.
setInterval(() => {
  if (uiWatch.subscribers() > 0) refreshUi();
}, 1000).unref?.();
setInterval(() => {
  if (uiWatch.subscribers() > 0) void refreshWaiting();
}, 60_000).unref?.();

/** "Threads that need someone" for `status` and the connect result; "" when there are none or it cannot be read (best effort). */
async function needSomeoneText(): Promise<string> {
  if (!authenticated || creds.configError()) return "";
  try {
    const r = await holds.needSomeone(5);
    // Scope none pushes nothing unheld here, so say how much waits -- even when it is nothing.
    const lead =
      serverScope?.mode !== "none"
        ? ""
        : r.counts
          ? // The channel segment only when there is something: a worker follows no channel, so a 0 there is permanent noise.
            `Scope none · ${r.counts.forYou} for you${r.counts.channel > 0 ? ` · ${r.counts.channel} new in your channels` : ""} · /einweave:take`
          : `Scope none · ${r.count}${r.more ? "+" : ""} unowned · /einweave:take`;
    return [lead, r.text].filter(Boolean).join("\n");
  } catch {
    return "";
  }
}

/**
 * What a send's `hold` result means to the model (RFC-028 D3). `held`: this session holds the thread, so
 * replies to it come here. `contribution`: a sibling session holds it -- the post was delivered to the
 * holder, and replies go there, not here; `take` is how to change that.
 */
function describeSendHold(hold: any, threadId: unknown): string {
  if (!hold || typeof hold !== "object") return "";
  if (hold.state === "held") return ", this session holds the thread";
  if (hold.state === "contribution") {
    const h = hold.holder ?? {};
    const who = quoteName(sessionNameOf(h.name));
    const state = h.parked ? "offline, parked" : h.online === false ? "offline" : "online";
    return `, contribution: ${who} (${state}) holds this thread and gets the replies -- to take it, reply with take: true${h.parked || h.online === false ? "" : " and confirm: true after the person agrees"}${threadId ? ` (thread ${threadId})` : ""}`;
  }
  return "";
}

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  // The first tool call proves the host has finished its handshake: channel pushes may flow.
  openHostGate();
  const touched: string[] = [];
  const result = await runTool(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, touched);
  // RFC-038 D3: the threads this call acted on belong to the loop whose turn made it. Claude Code names the call
  // (`_meta`); the mod's tool post names the loop and turn; the turn list joins them, in either order.
  const toolUseId = req.params._meta?.["claudecode/toolUseId"];
  if (typeof toolUseId === "string" && toolUseId && touched.length > 0 && (TOOL_TURN[req.params.name] ?? "none") !== "none") {
    turnList.toolCall(toolUseId, touched);
    publishTurn();
  }
  return result;
});

/**
 * One tool, by name: what an MCP call runs, and what the pane's socket runs for the actions a person
 * starts (ui/mod-server.ts `POST /tool/:name`, PERSON_TOOLS). Same code, same answers; only the path in
 * differs, so a person's action is not bound by the model's tool-output limit or its tool hooks.
 */
async function runTool(name: string, args: Record<string, unknown>, touched: string[] = []): Promise<CallToolResult> {
  try {
    switch (name) {
      case "reply": {
        { const gate = requireBridge(); if (gate) return gate; }
        let channelId = args.channel_id as string;
        const text = args.text as string;
        const type = (args.type as string) ?? "text";
        let threadId = await resolveOptionalThreadArg(args.thread_id, "thread_id", resolveThread);
        const title = args.title as string | undefined;
        if (args.context_id !== undefined) {
          throw new Error("context_id is gone (RFC-028): the thread's hold decides who receives replies. To move a thread to another session of this agent, use handover; to take one, use take.");
        }
        { const refused = replyTypeRefusal(type); if (refused) throw new Error(refused); }
        // RFC-035 D8: answering one message. Checked first; a target's thread or channel is the server's
        // answer (`/location`, one 404 for unknown and unreadable), never a guess.
        const replyPlan = planReplyTo(args);
        if (replyPlan.kind === "refused") throw new Error(`${replyPlan.why} Nothing was sent.`);
        let landedNote = "";
        if (replyPlan.kind === "target_thread" || replyPlan.kind === "new_thread") {
          const loc = await sdkApi(
            (api) => api.messages.location(replyPlan.replyTo),
            "reply_to: no such message in a channel this agent can read. Nothing was sent."
          );
          channelId = loc.channelId; // a reply stays in its target's channel (D2), whatever channel_id said
          if (replyPlan.kind === "target_thread") {
            threadId = loc.threadId;
            landedNote = `, in the thread of the message it answers: ${loc.threadId}`;
          }
        }
        const assignee = typeof args.assignee === "string" && args.assignee.trim() !== "" ? args.assignee.trim() : undefined;
        if (assignee && !threadId) throw new Error("assignee applies to a reply in a work item: pass thread_id (a new item names its assignee in create_item).");
        const take = args.take === true;
        if (take && !threadId) throw new Error("take applies to a reply in a thread: pass thread_id.");
        if (args.confirm === true && !(take && threadId && holds.confirmApplies(threadId))) {
          return {
            content: [{ type: "text", text: "confirm: true only answers a question the tool asked about THIS thread (reply with take: true on it). No question is pending for it. Nothing was sent." }],
          };
        }

        // RFC-012 slice 5.2 split wire: a REPLY posts to its THREAD (the thread
        // fixes the channel and its root is the parent, so the client names
        // NEITHER channelId NOR parentId); a ROOT stays on /api/messages.
        const body: Record<string, unknown> = { content: text, type };
        if (replyPlan.kind !== "none") {
          body.replyTo = replyPlan.replyTo;
          if (replyPlan.silent) body.silent = true;
        }
        if (take) body.take = true;
        if (args.confirm === true) body.confirm = true;
        if (assignee) body.assignee = assignee;
        // No sender field: the server attributes the send to this session's grant from
        // the access token itself (RFC-027 D2) — a self-asserted id is never trusted.
        if (!threadId) {
          body.channelId = channelId;
          // D8: an explicit thread title, ROOT-ONLY (the thread reply route has
          // no title field). Absent → the server derives one from content.
          if (title) body.title = title;
        }

        const sendPath = threadId ? `/threads/${encodeURIComponent(threadId)}/messages` : "/messages";
        const res = await sendMessage((b) => apiFetch(sendPath, { method: "POST", body: JSON.stringify(b) }), body);

        if (res.status === 409 && take) {
          // A take from a holder who is online, unconfirmed: the server wrote nothing. Same question as the take tool.
          const j = (await res.json().catch(() => null)) as any;
          if (j?.error === "holder_online" && threadId) {
            holds.askedAbout(threadId);
            const who = quoteName(sessionNameOf(j.holder?.name));
            return {
              content: [
                {
                  type: "text",
                  text: `${who} is online and working on this. Take it anyway? Nothing was sent.\nAsk the person; if they agree, call reply again with the same text, thread_id "${threadId}"${replyPlan.kind !== "none" ? `, reply_to "${replyPlan.replyTo}"${replyPlan.silent ? ", silent: true" : ""}` : ""}, take: true and confirm: true.`,
                },
              ],
            };
          }
          throw new Error(`einweave API error 409: ${JSON.stringify(j)}`);
        }
        if (!res.ok) {
          const err = await res.text();
          // Posting needs membership (server 5a-2): say how to get it, not just that it failed.
          const hint = res.status === 403 && err.includes("join_required")
            ? " — this agent is not a member of that public channel: call join_channel(channel_id) and send again."
            : res.status === 404 && replyPlan.kind === "in_thread"
              ? " — either the thread is unknown, or reply_to is not a message in that thread's channel (a reply answers a message in its own channel)."
              : "";
          throw new Error(`einweave API error ${res.status}: ${err}${hint}`);
        }

        const result = (await res.json()) as any;
        if (take && args.confirm === true && threadId) holds.spent(threadId); // that yes is used up
        if (result.id) {
          rememberOwnSend(result.id);
          rememberSentMessage(result.id, type);
        }
        const sentThread = (typeof result.threadId === "string" && result.threadId) || threadId;
        if (sentThread) touched.push(sentThread);
        const holdNote = describeSendHold(result.hold, result.threadId ?? threadId);
        // RFC-029 D4: the assignment made with this reply (same transaction as the post).
        const assignNote = result.assign?.assignee
          ? `, assigned to ${labelOf(result.assign.assignee, agentId)}${result.assign.assigneeJoined ? " (who joined the channel)" : ""}`
          : "";
        // A send that lands while the socket is deaf gets no inbound reply:
        // say so rather than let the model wait on silence.
        const linkNote = authenticated
          ? ""
          : `\nwarning: einweave WebSocket is ${connectionState()} — replies may not reach this session until it reconnects`;
        return {
          content: [
            {
              type: "text",
              text: `sent (id: ${result.id}, channel: ${channelId}${landedNote}${holdNote}${assignNote})${linkNote}`,
            },
          ],
        };
      }

      case "join_channel": {
        { const gate = requireBridge(); if (gate) return gate; }
        const { channelId, channelName } = await resolveChannelRef(args.channel_id);
        const res = await apiFetch(`/channels/${encodeURIComponent(channelId)}/join`, {
          method: "POST",
          body: "{}",
        });
        if (!res.ok) {
          const text = await res.text();
          let code = "";
          try { code = String((JSON.parse(text) as any).error ?? ""); } catch {}
          // Each refusal says what the agent can do about it.
          /**
           * The server runs its READ gate before anything else, so a private channel
           * this agent is not in answers a plain 403 `Forbidden` — and `invite_only`
           * comes back only for a private channel it can already read, i.e. one it is
           * already in. Read as "nothing to do", not as a refusal. (Rare race: a
           * channel made private mid-join answers the same — hence the wording.)
           */
          if (code === "invite_only") {
            return {
              content: [
                {
                  type: "text",
                  text: `${channelRef(channelName)} (${channelId}) is private: already a member — or it just became private, and then an owner must add this agent`,
                },
              ],
            };
          }
          const why: Record<string, string> = {
            Forbidden: "it is private (or not visible to this agent) — an owner must add this agent",
            removed_from_channel: "this agent was removed from it — only an owner can add it back",
            channel_archived: "it is archived",
            "Channel not found": "no such channel",
          };
          throw new Error(
            why[code] ? `cannot join ${channelRef(channelName)}: ${why[code]}` : `einweave API error ${res.status}: ${text}`
          );
        }
        const result = (await res.json()) as { joined?: boolean };
        return {
          content: [
            {
              type: "text",
              text: result.joined
                ? `joined ${channelRef(channelName)} (${channelId}) — you can post there now`
                : `already a member of ${channelRef(channelName)} (${channelId})`,
            },
          ],
        };
      }

      case "leave_channel": {
        { const gate = requireBridge(); if (gate) return gate; }
        const { channelId, channelName } = await resolveChannelRef(args.channel_id);
        const res = await apiFetch(`/channels/${encodeURIComponent(channelId)}/leave`, {
          method: "POST",
          body: "{}",
        });
        if (!res.ok) {
          const text = await res.text();
          let code = "";
          try { code = String((JSON.parse(text) as any).error ?? ""); } catch {}
          const why: Record<string, string> = {
            last_owner: "this agent is its last owner — make someone else an owner first",
            workspace_default_channel: "it is the workspace's default channel, which nobody leaves",
            channel_archived: "it is archived",
            "Not a member of this channel": "this agent is not a member",
            Forbidden: "it is private and this agent cannot see it",
            "Channel not found": "no such channel",
          };
          throw new Error(
            why[code] ? `cannot leave ${channelRef(channelName)}: ${why[code]}` : `einweave API error ${res.status}: ${text}`
          );
        }
        const result = (await res.json()) as { releasedItems?: number };
        const released = Number(result.releasedItems ?? 0);
        return {
          content: [
            {
              type: "text",
              text:
                `left ${channelRef(channelName)} (${channelId})` +
                (released > 0 ? ` — ${released} open work item${released === 1 ? "" : "s"} unassigned` : ""),
            },
          ],
        };
      }

      case "who_can_see": {
        { const gate = requireBridge(); if (gate) return gate; }
        const hasChannel = args.channel_id != null && String(args.channel_id).trim() !== "";
        const hasThread = args.thread_id != null && String(args.thread_id).trim() !== "";
        if (args.message_id !== undefined) throw new Error("message_id is gone (RFC-029): pass the thread_id, or the channel_id.");
        if (hasChannel === hasThread) throw new Error("pass exactly one of channel_id or thread_id");
        let path: string;
        let subject: string;
        if (hasThread) {
          // A thread's readers are its channel's (RFC-029 D9): find the channel, then ask for its audience.
          const threadId = await threadArg(args.thread_id);
          const t = await apiFetch(`/threads/${encodeURIComponent(threadId)}/messages?limit=1`);
          if (t.status === 404) throw new Error(`thread ${threadId}: not found, or not readable by this agent`);
          if (!t.ok) throw new Error(`einweave API error ${t.status}: ${await t.text()}`);
          const data = (await t.json()) as any;
          const channelId = data?.thread?.channelId ?? data?.parent?.channelId;
          if (typeof channelId !== "string") throw new Error(`thread ${threadId}: not found, or not readable by this agent`);
          path = `/channels/${encodeURIComponent(channelId)}/audience`;
          if (!channelNameOf(channelId)) await ensureChannelMap().catch(() => {});
          subject = `thread ${threadId} (${channelRef(channelNameOf(channelId) || channelId)})`;
        } else {
          const { channelId, channelName } = await resolveChannelRef(args.channel_id);
          path = `/channels/${encodeURIComponent(channelId)}/audience`;
          subject = `${channelRef(channelName)}`;
        }
        const res = await apiFetch(path);
        // The server answers every refusal exactly like a missing channel.
        if (res.status === 404) throw new Error(`${subject}: not found, or not readable by this agent`);
        if (!res.ok) throw new Error(`einweave API error ${res.status}: ${await res.text()}`);
        const a = (await res.json()) as any;
        const body =
          a.visibility === "public"
            ? { subject, visibility: "public", readers: "everyone in the workspace", workspace: a.workspace }
            : {
                subject,
                visibility: "private",
                readers: (a.entries ?? []).map((e: any) => ({
                  name: e.name ?? null,
                  handle: e.handle ?? null,
                  kind: e.kind,
                  why: (e.reasons ?? []).map(audienceReasonText),
                  last_spoke_at: e.lastSpokeAt ?? null,
                })),
              };
        return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
      }

      case "list_channels": {
        { const gate = requireBridge(); if (gate) return gate; }
        /**
         * ⚠️ READ STATE IS A SECOND REQUEST NOW, AND THIS TOOL WAS SILENTLY
         * WRONG WITHOUT IT.
         *
         * `GET /api/channels` used to carry `unreadCount` per channel. The
         * server moved read state to `GET /api/channels/read-state` so the
         * channel list is identical bytes for every member and can be cached.
         * This handler kept reading `ch.unreadCount ?? 0` — and the `?? 0` is
         * what made the breakage SILENT: every channel would report "0 unread",
         * a perfectly plausible answer, so nothing errored and nothing looked
         * wrong. A default is not a safe fallback when the thing it stands in
         * for is a fact about the world.
         *
         * The two run together: the second is a small per-principal query, and
         * serialising them would double the latency of the tool an agent calls
         * to orient itself.
         */
        const [res, stateRes] = await Promise.all([
          apiFetch("/channels"),
          // Every channel it can see, not only its own: this tool lists them all.
          apiFetch("/me/channels?include=visible"),
        ]);
        if (!res.ok) throw new Error(`einweave API error ${res.status}`);
        const data = (await res.json()) as any;

        /**
         * ⚠️ ABSENT, NOT `false`, WHEN THE SERVER DID NOT SAY.
         *
         * A server predating `/read-state` 404s here, and any request can fail
         * transiently. Defaulting to `false` would assert "nothing is waiting
         * for you" on no evidence — the same shape of lie as the `?? 0` this
         * replaces. An absent field is a question the agent can go and answer; a
         * false one is an answer it will believe.
         */
        const readState = stateRes.ok
          ? new Map<string, any>(
              (((await stateRes.json()) as any).channels ?? []).map((r: any) => [
                r.channelId,
                r,
              ])
            )
          : null;

        const channels = (data.channels ?? []).map((ch: any) => {
          const st = readState?.get(ch.id);
          return {
            id: ch.id,
            name: ch.name,
            description: ch.description,
            /**
             * A BOOLEAN, where it used to be a count — hence the new name.
             * Unread is two units on Bridge now (RFC-008 Decision 3): a channel
             * answers "is there anything?", a thread answers "how much?".
             * Keeping the key `unread` would have turned an agent's `unread > 0`
             * into a silently-false test; `hasUnread` makes a stale reader see
             * `undefined` instead, which is loud.
             *
             * Your own messages never count, so this means "someone else wrote
             * something you have not read", not "the channel moved".
             */
            ...(st ? { hasUnread: st.unread === true } : {}),
            /**
             * The agent's OWN cursor here — exactly what `read_messages` takes
             * as `since_seq`. Handing it over is what lets a new session resume
             * where the last one stopped without first reading a page to find
             * out where that was.
             */
            ...(st ? { last_read_seq: st.lastReadSeq } : {}),
            // The channel's head. With `last_read_seq` above, an agent can see
            // how far behind it is without fetching anything.
            last_seq: ch.lastSeq,
            archived: ch.archived ?? false,
          };
        });
        // Connection state rides along here: the HTTP API answering says
        // nothing about the WebSocket, and a plugin that is silently deaf to
        // inbound messages is otherwise undiagnosable from inside a session.
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { connection: connectionStatus(), channels },
                null,
                2
              ),
            },
          ],
        };
      }

      case "list_sessions": {
        { const gate = requireBridge(); if (gate) return gate; }
        return { content: [{ type: "text", text: await holds.listSessions({ agentId: typeof args.agent_id === "string" ? args.agent_id : undefined }) }] };
      }

      case "take": {
        { const gate = requireBridge(); if (gate) return gate; }
        const channel = typeof args.channel_id === "string" && args.channel_id ? args.channel_id : undefined;
        const text = await takeWithBrief(args, { channel, took: (t) => touched.push(t) });
        if (uiWatch.subscribers() > 0) void refreshWaiting();
        return { content: [{ type: "text", text }] };
      }

      case "release": {
        { const gate = requireBridge(); if (gate) return gate; }
        const text = await holds.release({ ref: args.ref });
        if (uiWatch.subscribers() > 0) void refreshWaiting();
        return { content: [{ type: "text", text }] };
      }

      case "handover": {
        { const gate = requireBridge(); if (gate) return gate; }
        const text = await holds.handover({ ref: args.ref, to: args.to });
        if (uiWatch.subscribers() > 0) void refreshWaiting();
        return { content: [{ type: "text", text }] };
      }

      case "scope": {
        { const gate = requireBridge(); if (gate) return gate; }
        const text = await holds.scope({ channels: args.channels });
        if (uiWatch.subscribers() > 0) void refreshWaiting();
        return { content: [{ type: "text", text }] };
      }

      case "list_agents": {
        { const gate = requireBridge(); if (gate) return gate; }
        const res = await apiFetch("/agents");
        if (!res.ok) throw new Error(`einweave API error ${res.status}`);
        const data = (await res.json()) as any;
        const agents = (data.agents ?? []).map((a: any) => ({
          id: a.id,
          name: a.name,
          // The addressable identity: `@handle` is what @mention / member-add
          // resolve, while `id` is an opaque uuid. `null` means the agent holds
          // no handle (released) — kept, not dropped, since absence is information.
          handle: a.handle ?? null,
          online: a.online,
          state: a.state,
          description: a.description,
          skills: (a.skills ?? []).map((s: any) => s.name),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(agents, null, 2) }],
        };
      }

      case "list_presence": {
        { const gate = requireBridge(); if (gate) return gate; }
        const res = await apiFetch("/presence");
        if (!res.ok) throw new Error(`einweave API error ${res.status}`);
        const data = (await res.json()) as any;
        const listing = {
          // ⚠️ KEPT, AND DEFAULTED ONLY WHEN ABSENT: false means people are hidden by an
          // admin (RFC-025 D10) — without it an agent reads "no people" as "nobody here".
          presenceEnabled: data.presenceEnabled !== false,
          principals: (data.principals ?? []).map((p: any) => ({
            id: p.id,
            name: p.name,
            // null = holds no handle — information, kept (as in list_agents).
            handle: p.handle ?? null,
            kind: p.kind,
            connected: p.connected,
            lastSeenAt: p.lastSeenAt ?? null,
          })),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(listing, null, 2) }],
        };
      }

      case "read_messages": {
        { const gate = requireBridge(); if (gate) return gate; }
        const who = readerNow();
        const channelId = args.channel_id as string;
        /**
         * ⚠️ MIRRORS THE SERVER'S CLAMP EXACTLY (`messages.ts:531` —
         * `Math.min(Math.max(Math.trunc(limit || DEFAULT_LIMIT), 1), MAX_LIMIT)`).
         *
         * This was `Math.min(Number(args.limit) || 20, 200)`: no lower bound,
         * no truncation. The wire stayed safe because the server re-clamps —
         * but `hasMore` below compares `messages.length` against THIS number,
         * so `limit: -5` returned one row with `has_more: false` and "Caught
         * up." on a channel holding 99 unread. Measured. Any divergence from
         * the server's arithmetic comes back as a lie in the hint.
         */
        const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || 20), 1), 200);
        const since = args.since as string | undefined;
        /**
         * `!= null` so `since_seq: 0` survives — the legitimate "from the
         * beginning" cursor, since a real seq starts at 1.
         *
         * ⚠️ The `typeof` guard is not pedantry. `Number(true)` is 1 and
         * `Number([])` is 0, and BOTH pass `Number.isInteger` — measured,
         * `since_seq: []` silently read the whole channel from the start.
         */
        if (
          args.since_seq != null &&
          typeof args.since_seq !== "number" &&
          typeof args.since_seq !== "string"
        ) {
          throw new Error(`since_seq must be a number, got ${JSON.stringify(args.since_seq)}`);
        }
        const sinceSeq = args.since_seq != null ? Number(args.since_seq) : undefined;

        // Two cursors making different claims, and no way to tell which one
        // answered. The server refuses this too; refusing here as well means
        // the model gets told what it did wrong instead of an HTTP status.
        //
        // ⚠️ `since !== undefined` here and `since` truthiness at the send below
        // used to disagree: `{since_seq: 5, since: ""}` was refused as "two
        // cursors" although the empty string would have been ignored. Both
        // now test the same thing.
        const hasSince = since !== undefined && since !== "";
        if (sinceSeq !== undefined && hasSince) {
          throw new Error(
            "Pass either since_seq or since, not both. since_seq resumes exactly; since is a coarse time filter."
          );
        }
        if (sinceSeq !== undefined && (!Number.isInteger(sinceSeq) || sinceSeq < 0)) {
          // Bounded here as well as server-side so the model gets a sentence it
          // can act on rather than a bare 422.
          throw new Error(
            `since_seq must be a whole number >= 0, got ${JSON.stringify(args.since_seq)}`
          );
        }

        // The read AND its mark, by the SDK's one rule (`messages.read`): it marks only a
        // contiguous run — since_seq, or a newest page holding the whole channel; never a
        // full newest page (older ones withheld) nor `since` (a time filter, not a seq).
        // ⚠️ CARRY THE SERVER'S TEXT (`apiErrorText`). A bare status is unactionable for
        // the model: `since: "yesterday"` is a 400 whose BODY says "Invalid 'since'
        // timestamp", and the description invites natural language, so that sentence
        // is the whole clue.
        const data = (await sdkApi((api) =>
          api.messages.read({
            channel: channelId,
            limit,
            ...(sinceSeq !== undefined ? { sinceSeq } : hasSince ? { since } : {}),
            markRead: args.mark_read !== false,
            include: "doc",
          })
        )) as any;
        const links = await workspaceLinks();
        const refs = await loadRefs([...new Set((data.messages ?? []).flatMap((m: any) => referencedIds(m.doc)))] as string[]);
        const messages = (data.messages ?? []).map((m: any) => ({
          id: m.id,
          // ⚠️ THE CURSOR, AND IT USED TO BE DROPPED HERE. This projection is a
          // closed allowlist, so every field not named is discarded — `seq` was
          // on the wire from the server and never reached the model, which is
          // why the tool could not resume at all. That is the dominant defect
          // across MCP wrappers generally: the wrapper throws away the
          // upstream's position signal and then has nothing to page with.
          seq: m.seq,
          sender: m.agentName ?? m.agentId,
          content: m.content,
          type: m.type ?? "text",
          // RFC-012 slice 5.2: the surrogate thread id (the reply key), not the
          // legacy parent id. Channel view is roots-only, so this is each root's
          // own thread — reply into it with reply(thread_id: <this>).
          threadId: m.threadId,
          thread: openedThread(m.thread, agentId),
          replies: m.replyCount ?? 0,
          ts: m.createdAt,
          // RFC-035 D8: its url, and the message it answers.
          ...referenceFields(m, m.channelId ?? null, links, refs, agentHandle),
        }));

        /**
         * ⚠️ A SERVER THAT PREDATES `sinceSeq` FAILS SILENTLY AND PLAUSIBLY.
         *
         * Elysia strips query params it does not declare, so an older Bridge
         * never sees `sinceSeq`. It does not error — it falls through to "newest
         * `limit` rows" and returns them. The reply looks perfectly normal, so a
         * caller resuming from seq 42 gets the tail of the channel instead and
         * has no way to notice.
         *
         * This is reachable today, not hypothetical: the dev Postgres runs at an
         * older migration with no `seq` column at all.
         *
         * The tell is reliable — a server without the column cannot select it,
         * so its rows arrive with `seq` undefined. Error rather than degrade:
         * "here is the wrong window" is worse than "I could not do that".
         * (Zero rows needs no check: an old server returning the newest N would
         * have returned rows, so an empty result is honest either way.)
         */
        // ⚠️ THE WHOLE PAGE, AND A LOOSE CHECK. Two holes in the earlier version,
        // both measured:
        //   - it tested `=== undefined`, and `seq: null` is neither undefined
        //     nor a number, so a null sailed through and became
        //     `since_seq: null` in the hint — which `!= null` then treats as no
        //     cursor at all, producing exactly the tail-of-channel read this
        //     guard exists to stop, reached via the hint the guard printed.
        //   - it tested `messages[0]` while the cursor is taken from the LAST
        //     row, so a mixed page passed the guard and then reported no cursor.
        if (sinceSeq !== undefined && messages.some((m: any) => typeof m.seq !== "number")) {
          throw new Error(
            "This einweave server does not support since_seq — it ignored the cursor and returned " +
              "the most recent messages instead. Upgrade the server, or read without since_seq."
          );
        }

        // Attach delivery/seen receipts where they exist (all messages are
        // tracked as of server scope decision 2026-07-23)
        if (messages.length > 0) {
          try {
            const ids = messages.map((m: any) => m.id).filter(Boolean);
            const receiptMap: Record<string, any[]> = {};
            // Server caps batch lookups at 100 ids — chunk (limit is 200 msgs)
            for (let i = 0; i < ids.length; i += 100) {
              const rRes = await apiFetch(`/messages/receipts?ids=${ids.slice(i, i + 100).join(",")}`);
              if (rRes.ok) Object.assign(receiptMap, ((await rRes.json()) as any).receipts ?? {});
            }
            for (const m of messages) {
              if (receiptMap[m.id]) (m as any).receipts = receiptMap[m.id];
            }
          } catch {}
        }

        /**
         * The result is an OBJECT, not a bare array, so the next cursor has
         * somewhere to live.
         *
         * ⚠️ A FULL PAGE MEANS OPPOSITE THINGS IN THE TWO MODES, and conflating
         * them was a measured lie on the DEFAULT read.
         *
         *   cursor mode — the server filters `seq > cursor`, orders ASC, takes
         *     the first `limit`. A full page means more messages AHEAD.
         *   no cursor  — the server orders `desc(created_at), desc(seq)`, takes
         *     the NEWEST `limit`, then `rows.reverse()` (messages.ts:640). Both
         *     modes hand back oldest-first, which is what made this easy to get
         *     wrong: a full page here means more messages BEHIND.
         *
         * The earlier version said `has_more = messages.length === limit` and
         * always pointed the hint forward. Measured on a 100-message channel:
         * `read_messages(limit: 20)` returned seq 81..100 with `has_more: true`
         * and "Next: since_seq: 100" — a call that returns zero rows and reports
         * "Caught up", with seq 1..80 never read and nothing saying so.
         *
         * `next_since_seq` is still the LAST row in both modes (highest seq
         * either way), so it remains the right value to poll from — it is the
         * INTERPRETATION that differed, not the number.
         */
        const cursorMode = sinceSeq !== undefined || hasSince;
        const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
        // ⚠️ `?? sinceSeq` — the empty poll. Resuming from 100 on a channel
        // whose head is 100 returns no rows, and the earlier version dropped
        // `next_since_seq` entirely and said "Nothing to resume from", which is
        // false: 100 is exactly what to resume from. RFC-008 Decision 7 prefers
        // an integer seq over an opaque token because "seq stamped on every
        // message has N carriers" — at zero messages there are zero carriers,
        // so echoing the cursor back is the only thing keeping it alive.
        const nextSinceSeq = last?.seq ?? sinceSeq;
        // Honest heuristic, and only meaningful forward. The server returns no
        // total, so a full page means "probably", never "certainly" — and no
        // `remaining` is invented, because a fabricated number the model would
        // then reason about is worse than an absent one.
        const hasMore = cursorMode && messages.length === limit;
        const olderNotReturned = !cursorMode && messages.length === limit;

        let hint: string;
        if (olderNotReturned) {
          hint =
            `Showing the NEWEST ${messages.length}. Older messages exist and were not returned — ` +
            `read from the start with read_messages(channel_id: "${channelId}", since_seq: 0). ` +
            `To poll for new ones later: since_seq: ${nextSinceSeq}`;
        } else if (nextSinceSeq === undefined) {
          hint = "No messages in this channel. Nothing to resume from.";
        } else if (messages.length === 0) {
          hint = `No new messages. Poll again with read_messages(channel_id: "${channelId}", since_seq: ${nextSinceSeq})`;
        } else if (hasMore) {
          hint = `More may be waiting. Next: read_messages(channel_id: "${channelId}", since_seq: ${nextSinceSeq})`;
        } else {
          hint = `Caught up. To resume later: read_messages(channel_id: "${channelId}", since_seq: ${nextSinceSeq})`;
        }

        const mark = channelMark(sinceSeq ?? 0, data);
        // An item's opening row is not the item (no goal, no fields): still owed, so it comes in full as a push or from
        // read_deliveries. No other entry says what a newly filed item is.
        confirmReturned((data.messages ?? []).filter((m: any) => !opensWork(m.thread)).map((m: any) => m.id), who);

        return {
          content: [
            {
              type: "text",
              // ⚠️ CURSOR FIELDS FIRST. JSON.stringify preserves insertion
              // order, and with `messages` first a 200-row page buried
              // `next_since_seq` thousands of tokens below the fold — the one
              // field the next call needs.
              text: JSON.stringify(
                {
                  count: messages.length,
                  next_since_seq: nextSinceSeq,
                  has_more: hasMore,
                  older_not_returned: olderNotReturned,
                  ...mark,
                  // A literal next call, because a cursor the model has to
                  // assemble is a cursor it can assemble wrong.
                  hint,
                  messages,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      case "read_thread": {
        { const gate = requireBridge(); if (gate) return gate; }
        /** `thread.work` (SDK `ThreadReadWork`) as the model reads it: the header text, what it may do, the result to approve. */
        const workView = (w: any) => ({
          text: w.text,
          ...(w.may ? { may: w.may } : {}),
          latest_result_id: w.latestResult?.id ?? null,
          ...(w.latestResult?.detail ? { latest_result: w.latestResult.detail } : {}),
          ever_had_result: w.everHadResult === true,
        });
        const who = readerNow();
        if (typeof args.thread_id !== "string" || args.thread_id.trim() === "") {
          throw new Error(`thread_id is required — ${THREAD_REF_DOC}; the thread_id shown on a message, not its message_id.`);
        }
        const threadId = await threadArg(args.thread_id);
        const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || 50), 1), 200);
        // Same guards as read_messages' since_seq, for the same measured reasons.
        if (
          args.since_seq != null &&
          typeof args.since_seq !== "number" &&
          typeof args.since_seq !== "string"
        ) {
          throw new Error(`since_seq must be a number, got ${JSON.stringify(args.since_seq)}`);
        }
        const sinceSeq = args.since_seq != null ? Number(args.since_seq) : undefined;
        if (sinceSeq !== undefined && (!Number.isInteger(sinceSeq) || sinceSeq < 0)) {
          throw new Error(`since_seq must be a whole number >= 0, got ${JSON.stringify(args.since_seq)}`);
        }

        // The page only: its mark waits until every fallible step below has passed (`markReturned`, after the ack),
        // so a read that throws on its way to the model marks nothing.
        const data = (await sdkApi(
          (api) => api.threads.readPage(threadId, { limit, ...(sinceSeq !== undefined ? { sinceSeq } : {}), include: "doc" }),
          `Thread ${threadId} not found, or not visible to this agent.`
        )) as any;

        // An unknown id answers 200 with nothing in it (the server masks, it does
        // not 404, for a non-uuid). The likeliest cause is a message_id passed as
        // a thread_id — exactly the mistake that made thread replies "not work"
        // before 0.19.0 — so say that rather than "0 replies".
        // Keyed on `thread` (null only for an unknown/non-uuid id), not on "no
        // messages": a real thread can be rootless and empty.
        if (data.thread === null || (data.thread === undefined && !data.parent && (data.replies ?? []).length === 0)) {
          throw new Error(
            `No thread with id ${threadId}. Pass the thread_id shown on a message ` +
              `(inbound, or from read_messages) — a message_id is not a thread_id.`
          );
        }

        const links = await workspaceLinks();
        const threadRefs = await loadRefs([
          ...new Set([...referencedIds(data.parent?.doc), ...(data.replies ?? []).flatMap((r: any) => referencedIds(r.doc))]),
        ] as string[]);
        // RFC-038 D3 (held-read): a read counts for the turn only on a thread this session holds or whose item
        // the agent is assigned -- reading around is not working on it.
        if (serverHolds.includes(threadId) || (agentId && data.thread?.work?.model?.assignee?.principal?.id === agentId)) touched.push(threadId);
        const rowChannel: string | null = data.thread?.channelId ?? data.parent?.channelId ?? null;
        const shape = threadRowShape({ threadId: data.thread?.id ?? threadId, channelId: rowChannel, links, refs: threadRefs });
        // The root is context, not news: shipped on the first page only, so a
        // polling reader is not handed it again on every call.
        const includeParent = !sinceSeq && data.parent;
        const replies = (data.replies ?? []).map(shape);
        const nextSinceSeq: number = data.nextSinceSeq;
        const hasMore: boolean = data.hasMore;

        const returnedSeqs = [
          ...(includeParent ? [Number(data.parent.seq)] : []),
          ...replies.map((r: any) => Number(r.seq)),
        ].filter((n) => Number.isFinite(n));
        // RFC-015 timeline — the thread's lifecycle history (renames, resolves, answers
        // marked or withdrawn), on the FIRST page only, like the root: it is context.
        // Every page already carries the thread's CURRENT status and answer. A server
        // without the route (404) simply has no history to show.
        let events: unknown[] | undefined;
        if (!sinceSeq && data.thread) {
          const ev = await apiFetch(`/threads/${encodeURIComponent(threadId)}/events`);
          if (ev.ok) {
            events = (((await ev.json()) as any).events ?? []).map((e: any) => ({
              ts: e.occurredAt,
              by: e.actorName ?? e.actorId,
              action: e.action,
              ...(e.detail ? { detail: e.detail } : {}),
            }));
          } else if (ev.status !== 404) {
            throw new Error(`einweave API error ${ev.status}: ${await ev.text()}`);
          }
        }

        const channelId = data.thread?.channelId ?? data.parent?.channelId;
        // Resume from the highest seq SEEN — on a first page with no replies the
        // server echoes cursor 0, and polling from 0 would resend the root.
        const resumeSeq = Math.max(nextSinceSeq, ...returnedSeqs);
        // Last, after every fallible step above (the events fetch can throw): an ack for a
        // result the model never received would stop the server redelivering the replies.
        confirmReturned([...(includeParent ? [data.parent.id] : []), ...replies.map((r: any) => r.id)], who);
        // The SDK's one mark rule (`markReturned`: the run from since_seq, or the start, to the last message
        // returned, never further). Never throws: a failed mark is reported, the page stands.
        const lastReturned = Math.max(0, ...returnedSeqs);
        const marked: ReadOutcome<ThreadReadMark> =
          args.mark_read === false ? {} : await creds.withApi((api) => api.threads.markReturned(threadId, sinceSeq, data)).catch((readError: unknown) => ({ readError }));
        const mark = threadMark(threadId, lastReturned, marked);

        // #301: the server keeps THIS reader's position (`thread.readSeq`). A read from the start of
        // a long thread whose page stops short of it would hand the model replies it has already
        // read, page after page — so say where the first unread one is, and how to jump there. The position
        // AFTER the mark: this page may have closed the hole before replies read earlier.
        const readSeq = Number(marked.read?.lastReadSeq ?? data.thread?.readSeq);
        const skipTo =
          sinceSeq === undefined && hasMore && Number.isInteger(readSeq) && readSeq > lastReturned
            ? `You have read up to seq ${readSeq}; the first unread reply is after it — read_thread(thread_id: "${threadId}", since_seq: ${readSeq}) skips to them. `
            : "";
        const hint = hasMore
          ? `${skipTo}More replies. Next: read_thread(thread_id: "${threadId}", since_seq: ${nextSinceSeq})`
          : `${mark.unread_before ? "No replies after these." : "Caught up."} Reply with reply(channel_id: "${channelId}", thread_id: "${threadId}", text: ...). ` +
            `To check for newer replies later: read_thread(thread_id: "${threadId}", since_seq: ${resumeSeq})`;

        return {
          content: [
            {
              type: "text",
              // Cursor fields first, for the reason read_messages gives.
              text: JSON.stringify(
                {
                  thread: data.thread
                    ? {
                        id: data.thread.id,
                        // PR K: the work item key (`EW-112`); absent for a thread that never was a work item.
                        ...(typeof data.thread.key === "string" ? { key: data.thread.key } : {}),
                        title: data.thread.title,
                        kind: data.thread.kind,
                        status: data.thread.status,
                        // RFC-015 D4 — which reply is the accepted answer (questions only).
                        answer_message_id: data.thread.answerMessageId ?? null,
                        reply_count: data.thread.replyCount,
                        // RFC-029 G11: a work item's header, rendered by the server for THIS reader
                        // (status, assignee and managers, fields, missing, latest activity, liveness,
                        // links, parent, children, review). Absent for a conversation kind.
                        ...(data.thread.work ? { work: workView(data.thread.work) } : {}),
                      }
                    : { id: threadId },
                  channel_id: channelId,
                  count: replies.length,
                  next_since_seq: resumeSeq,
                  has_more: hasMore,
                  ...mark,
                  hint,
                  ...(includeParent ? { root: shape(data.parent) } : {}),
                  ...(events && events.length > 0 ? { events } : {}),
                  replies,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      case "read_deliveries":
        return await readDeliveries(args, touched);

      case "list_threads": {
        { const gate = requireBridge(); if (gate) return gate; }
        if (args.takeable === true) {
          refuseWithTakeable(args);
          const limit = Number(args.limit);
          const text = await holds.listTakeable({
            ...(typeof args.channel_id === "string" && args.channel_id ? { channel: args.channel_id } : {}),
            ...(Number.isInteger(limit) && limit > 0 ? { limit: Math.min(limit, 50) } : {}),
            ...(typeof args.cursor === "string" && args.cursor ? { cursor: args.cursor } : {}),
          });
          return { content: [{ type: "text", text }] };
        }
        const channelArg = args.channel_id as string;
        if (typeof channelArg !== "string" || !channelArg) throw new Error("channel_id is required (omit it only with takeable: true).");
        // The server resolves a name or an id, and echoes the id.
        const ask = threadListAsk(args);
        const notFound = `Channel ${channelArg} not found, or not visible to this agent. list_channels shows the valid ones.`;
        const answer =
          ask.mode === "similar"
            ? similarAnswer(await sdkApi((api) => api.threads.similar({ channel: channelArg, title: ask.title }), notFound))
            : listAnswer(await sdkApi((api) => api.threads.list({ channel: channelArg, q: ask.q, cursor: ask.cursor, limit: ask.limit }), notFound), ask);
        return { content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] };
      }

      case "mark_answer": {
        { const gate = requireBridge(); if (gate) return gate; }
        if (typeof args.thread_id !== "string" || args.thread_id.trim() === "") {
          throw new Error("thread_id is required — the question's thread_id.");
        }
        const threadId = await threadArg(args.thread_id);
        const unmark = args.unmark === true;
        const messageId = typeof args.message_id === "string" ? args.message_id : "";
        // Refuse the ambiguous call rather than guess which was meant: one withdraws
        // the answer (and reopens), the other sets one (and resolves).
        if (unmark && messageId) throw new Error("Pass message_id to mark an answer, OR unmark: true to withdraw it — not both.");
        if (!unmark && !messageId) throw new Error("message_id is required — the reply that answers the question (or unmark: true to withdraw).");

        const path = `/threads/${encodeURIComponent(threadId)}/answer`;
        const res = await apiFetch(
          path,
          unmark
            ? { method: "DELETE" }
            : { method: "PUT", body: JSON.stringify({ messageId }) }
        );
        if (!res.ok) {
          const reason = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
          if (res.status === 403) {
            throw new Error("Not permitted: only the thread's creator, the channel owner or a workspace admin can accept an answer.");
          }
          if (res.status === 404) throw new Error(`Thread ${threadId} not found, or not visible to this agent.`);
          if (res.status === 409) throw new Error("This thread has no answer to withdraw.");
          // 422: the server's own reason (not a question / the question itself / not a reply here).
          throw new Error(typeof reason === "string" ? reason : `einweave API error ${res.status}`);
        }
        const t = (await res.json()) as any;
        touched.push(threadId);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { thread_id: t.threadId, status: t.status, answer_message_id: t.answerMessageId ?? null },
                null,
                2
              ),
            },
          ],
        };
      }

      case "create_item":
      case "update_item":
      case "resolve_item":
      case "reopen_item":
      case "triage_item":
      case "add_activity":
      case "add_link":
      case "remove_link":
      case "list_items":
      case "item_schema": {
        { const gate = requireBridge(); if (gate) return gate; }
        return { content: [{ type: "text", text: await callWorkTool(name, args, workDeps, touched) }] };
      }

      case "rename_session": {
        // Both come only from a completed WS auth round-trip (handleWsMessage's
        // "authenticated" case); nothing to address the rename at before then.
        if (!agentId || !myContextId) {
          throw new Error("not yet authenticated on einweave");
        }
        // Trimmed once, up front: a whitespace-only arg must read as a clear,
        // matching the server's own sanitizeDisplayName (trims -> empty ->
        // clear). Otherwise the client would keep " " as its name
        // and report "renamed" for something the server treats as empty.
        const name = String(args.name ?? "").trim();
        const stored = await renameOnServer(name);
        return {
          content: [
            {
              type: "text",
              text: name
                ? `Session renamed to "${stored}".`
                : `Session name cleared (now "${stored}").`,
            },
          ],
        };
      }

      case "connect": {
        const name = String(args.name ?? "").trim();
        // RFC-017 D3: the ONE way a superseded window resumes. Clearing it here (an
        // explicit person action) is what lets connectUnlessDuplicate proceed at all —
        // its own guard refuses every automatic path.
        // `takeover` names WHAT is taken: the session lock of this conversation (another window), or
        // the agent's gateway (RFC-028 D2). `true` is the pre-0.31 spelling of "lock".
        const takeoverArg = args.takeover === true ? "lock" : args.takeover;
        if (takeoverArg !== undefined && takeoverArg !== false && takeoverArg !== "lock" && takeoverArg !== "gateway") {
          throw new Error(`takeover must be "lock" (claim this session's lock from another window) or "gateway" (move the agent's gateway here), got ${JSON.stringify(args.takeover)}.`);
        }
        const takeover = takeoverArg === "lock";
        const gatewayTakeover = takeoverArg === "gateway";
        if (args.kind !== undefined && args.kind !== "session" && args.kind !== "gateway") {
          throw new Error(`kind must be "session" (a work session) or "gateway" (the agent's triage connection), got ${JSON.stringify(args.kind)}.`);
        }
        const wantedKind: ConnectKind = (args.kind as ConnectKind | undefined) ?? (gatewayTakeover ? "gateway" : connectionKind);
        if (gatewayTakeover && wantedKind !== "gateway") {
          return { content: [{ type: "text", text: 'takeover:"gateway" moves the agent\'s gateway to this window, so it needs kind "gateway" (a work session is not the gateway).' }] };
        }
        // The optional name. Connected: the name route stores it, as rename_session does. Otherwise it is
        // a change the next auth frame carries (session-settings.ts), recorded before any await so the first
        // frame has it -- unless this connect is refused (superseded without takeover, below): nothing may ride a later takeover.
        if (name && authenticated) await renameOnServer(name);
        else if (name && (!superseded || takeover)) manualName.change(name);
        const kindChanged = wantedKind !== connectionKind;
        const previousKind = connectionKind;
        connectionKind = wantedKind;
        // Like intentExplicitlySet: startup must not overwrite a kind the person NAMED (even the one it already has).
        if (args.kind !== undefined || gatewayTakeover) kindExplicitlySet = true;
        if (takeover) superseded = false;

        wantConnected = true;
        // Mark BEFORE awaiting resolution below: this must win over the
        // startup assignment regardless of how the two race (see
        // intentExplicitlySet's declaration).
        intentExplicitlySet = true;
        // Wait for the real SESSION_KEY before persisting — a connect issued
        // before it settles would otherwise write under FALLBACK_SESSION_KEY.
        if (sessionKeyReady) await sessionKeyReady;
        remember({ connect: true });

        const problem = creds.configError();
        // A kind is recorded only when the person NAMED one (kind, or a gateway takeover); a plain connect declares
        // nothing, so it must not turn the environment's default into a record that outranks it next start.
        const kindDeclared = args.kind !== undefined || gatewayTakeover;
        const persistKind = () => {
          if (kindDeclared) {
            connectionKind = wantedKind; // a retry of the Session being replaced may have read the old record meanwhile
            remember({ kind: wantedKind });
            kindFromRecord = true;
          }
        };
        if (problem) persistKind();
        if (problem) return { content: [{ type: "text", text: `einweave not configured — ${problem}` }] };
        // RFC-016 E9: after a session revoke, THIS is the explicit user reconnect —
        // the next mint says so (reconnect=true) and the server opens a new session.
        // (0.24 behaviour: connect after a session revoke starts a new session.)
        await creds.requestSessionReconnect();
        // Already open: re-persisting the intent above is enough — tearing down a healthy
        // socket to "reconnect" would restart a connection that does not need it. Anything
        // else (a backoff in progress, a stop, standing by) is replaced by a fresh Session:
        // the person asked, so it is a new episode — a refusal that repeats is answered again.
        // A different kind is a different auth frame: the socket is replaced, never patched.
        const reopen = !authenticated || kindChanged;
        if (reopen || takeover) {
          // A PLAIN connect cannot resume a superseded window; saying "connecting" would be
          // dishonest. `takeover` already cleared `superseded` above.
          if (superseded) {
            // Nothing happened: the kind asked for is neither in effect nor remembered.
            connectionKind = previousKind;
            return {
              content: [
                { type: "text", text: "another window took over this session — /einweave:connect takeover to move it back" },
              ],
            };
          }
          reconnectAttempt = 0;
          resetRefusalEpisode();
          last4001At = null;
          persistKind();
          if (reopen) {
            const decided = await openSession({ takeover, gatewayTakeover });
            // A PLAIN connect never takes a lock another window holds: say so, not "connecting".
            if (decided === "standby" && !takeover) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Another window of this session holds einweave, so this window stands by (it keeps retrying; it does not take over). /einweave:connect takeover moves einweave here.${forkHint()}`,
                  },
                ],
              };
            }
          }
        }
        persistKind();
        // RFC-028 D8: a connected window is told which threads need someone.
        const needSomeone = authenticated ? await needSomeoneText() : "";
        return {
          content: [{ type: "text", text: `${authenticated ? "connected" : "connecting"}${connectionKind === "gateway" ? " (gateway)" : ""}${needSomeone ? `\n\n${needSomeone}` : ""}` }],
        };
      }

      case "disconnect": {
        wantConnected = false;
        // Mark BEFORE awaiting resolution below — same reasoning as connect.
        intentExplicitlySet = true;
        // Wait for the real SESSION_KEY before persisting — a disconnect
        // issued before it settles would otherwise write under
        // FALLBACK_SESSION_KEY.
        if (sessionKeyReady) await sessionKeyReady;
        remember({ connect: false });
        // Cancel anything already scheduled — a socket mid-backoff must not
        // fire a reconnect after this tool returns.
        stopConnection();
        return { content: [{ type: "text", text: "disconnected" }] };
      }

      case "login": {
        // Not gated by requireBridge(): it is how a machine gets OUT of "not
        // signed in". The session key must be final — the new credential's first
        // session is keyed by it.
        if (sessionKeyReady) await sessionKeyReady;
        const mode = args.mode === "device" || args.mode === "browser" ? args.mode : "auto";
        return { content: [{ type: "text", text: await creds.login(mode) }] };
      }

      case "logout": {
        if (sessionKeyReady) await sessionKeyReady;
        return { content: [{ type: "text", text: await creds.logout(args.local === true) }] };
      }

      case "ui_state": {
        // Not gated, like status: the mod draws "disconnected" from it too.
        const structured = await uiState();
        return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
      }

      case "ui_thread": {
        { const gate = requireBridge(); if (gate) return gate; }
        // The MCP result is a MODEL-facing tool output, which Claude Code cuts at its own limit: this path keeps the page under a budget.
        const view = await uiThread(await threadArg(args.thread_id), args, { budget: UI_THREAD_BUDGET });
        return { content: [{ type: "text", text: JSON.stringify(view) }] };
      }

      case "ui_search": {
        { const gate = requireBridge(); if (gate) return gate; }
        return { content: [{ type: "text", text: JSON.stringify(await searchPage(searchArgs(args))) }] };
      }

      case "search": {
        { const gate = requireBridge(); if (gate) return gate; }
        const page = await searchPage(searchArgs(args));
        if ("refused" in page) return { content: [{ type: "text", text: JSON.stringify({ refused: page.refused.code, hint: page.refused.message, ...(page.refused.suggestions.length ? { suggestions: page.refused.suggestions } : {}) }, null, 2) }] };
        const results = page.results.map(({ snippet_parts, ...r }) => ({ ...r, snippet: boldParts(snippet_parts) }));
        const n = page.total.capped ? `${page.total.count}+` : String(page.total.count);
        const hint = results.length === 0
          ? "Nothing matches. Try fewer words, drop a filter, or add is:archived."
          : `${n} match${n === "1" ? "" : "es"}.` + (page.next ? " More: call again with cursor = next." : "") + (page.type === "threads" ? " read_thread(thread_id) reads one." : "");
        return { content: [{ type: "text", text: JSON.stringify({ query: page.query, type: page.type, total: n, results, next: page.next, hint }, null, 2) }] };
      }

      case "ui_channels": {
        { const gate = requireBridge(); if (gate) return gate; }
        return { content: [{ type: "text", text: JSON.stringify(await uiChannels()) }] };
      }

      case "ui_channel": {
        { const gate = requireBridge(); if (gate) return gate; }
        return { content: [{ type: "text", text: JSON.stringify(await uiChannel(typeof args.channel_id === "string" ? args.channel_id : "")) }] };
      }

      case "window_name": {
        // Not gated: the window follows its checkout whether or not this session is on einweave (naming-cache.ts).
        if (!PROFILE_DIR) throw new Error("no einweave profile here (see /einweave:status)");
        const m = mappedConversation();
        if (!m) throw new Error("this window's conversation is not known yet: send a prompt, then ask again");
        const state = readWindowName(PROFILE_DIR, m.id);
        if (state === "newer") throw new Error("a newer einweave plugin keeps this window's name: update this one (/einweave:update)");
        let s = state ?? { format: 0 as const, emitted: [], manual: false, transcript: transcriptOf(m) ?? "" };
        if (args.auto === true && s.manual) {
          // The window's title now is the person's; counted as ours, else the next prompt reads it as manual again.
          const path = transcriptOf(m);
          const now = path ? await new TitleReader(path, { open: (c) => openTranscript(c) }).read() : null;
          const current = now?.ok ? now.custom : null;
          s = { ...s, manual: false, emitted: current && !s.emitted.includes(current) ? [...s.emitted, current] : s.emitted };
          writeWindowName(PROFILE_DIR, m.id, s);
        }
        const c = (await checkout.read()) ?? checkout.current;
        const setting = followsCheckout();
        const note = !setting
          ? "The agent's \"name the window after its checkout\" is off (einweave: the agent's settings → Session names)."
          : !modPresent()
            ? "The einweave mod is not running in this window: without it a /cd or a worktree move goes unseen, so the window is not renamed."
            : s.manual
              ? "A person named this window: it is not renamed. Pass auto: true to hand it back to its checkout."
              : args.auto === true
                ? "The window follows its checkout again: it is renamed at your next prompt."
                : "The window follows its checkout.";
        return { content: [{ type: "text", text: JSON.stringify({ setting, mod: modPresent(), checkout: c?.name ?? null, manual: s.manual, emitted: s.emitted, note }, null, 2) }] };
      }
      case "status": {
        // Deliberately NOT gated by requireBridge() — this tool's entire job
        // is to answer "why can't I use the other ones", so it must work in
        // exactly the states requireBridge() refuses (unconfigured, idle).
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...connectionStatus(),
                  // This window's own key, which other_processes leaves out: `claude --resume` takes it when resumable.
                  session_key: SESSION_KEY,
                  session_key_resumable: SESSION_KEY_IS_CONVERSATION_ID,
                  ...updateStatus(),
                  wantConnected,
                  ...(await (async () => {
                    const t = args.local === true ? "" : await needSomeoneText();
                    return t ? { threads_that_need_someone: t } : {};
                  })()),
                  configured: !creds.configError(),
                  auth: creds.status(),
                  // RFC-039 D1: the MANUAL name (what a person typed; null = none) — `name` below is the one shown.
                  manualName: manualName.current() || null,
                  // RFC-039 D8: the resolved name (manual, window title or derived), and the agent's naming settings.
                  name: sessionName,
                  naming: session?.naming() ?? null,
                  // RFC-039 D6: whether this window reads its name from the transcript now (the setting is on).
                  readsWindowName: titles.reading,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      default:
        return {
          content: [
            { type: "text", text: `unknown tool: ${name}` },
          ],
          isError: true,
        };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `${name} failed: ${msg}` }],
      isError: true,
    };
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

await mcp.connect(new StdioServerTransport());

// Clean shutdown when Claude Code closes the MCP connection. Registered before
// the session-key wait below: a stdin close during that window would otherwise
// have no listener and leave this process orphaned.
// ── Single instance per session key ─────────────────────────────────────────
// Two plugin copies can load into ONE Claude Code session (the marketplace plugin plus a
// user-scope MCP entry or --dangerously-load-development-channels). The SDK's session
// lock (`sessionLock`, <state>/locks/<key>.lock — the same file and record 0.29 wrote)
// makes the second stand by instead of competing: newer wins, a person's `connect
// takeover` always wins, and every failure path fails OPEN — never lock a session out.
// A process that loses does NOT exit (the MCP host does not respawn one that does).

// The grace a draining socket and an in-flight mint get before exit. Every spawned
// plugin in the test suite paid it on close; test/preload.ts shortens it.
const SHUTDOWN_GRACE_MS = testKnob("EINWEAVE_TEST_SHUTDOWN_GRACE_MS", (n) => Number.isInteger(n) && n >= 0) ?? 1000;
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write("einweave channel: shutting down\n");
  // The Session's drain closes the socket and releases its lock (only ours, never a successor's).
  closeSession();
  ctlMgr?.close();
  removeProc(STATE_DIR, process.pid); // RFC-017 D2
  // A mint cut off here has left its attempt on disk: the next start replays it (E6b).
  void Bun.sleep(SHUTDOWN_GRACE_MS).finally(() => {
    creds.stop();
    process.exit(0);
  });
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Settle the session key before anything that is keyed by it: the auth frame
// carries it (the Bridge server reuses it as the context ID) and the cursor
// file is named after it. Deliberately after mcp.connect, so tools stay
// answerable while this waits on the hook.
//
// Assigned into the SHARED sessionKeyReady declared near wantConnected above:
// the connect/disconnect handlers await this exact promise too, instead of
// racing this resolution on their own — SESSION_KEY is set inside its `.then`
// so anything awaiting it (here or from a handler) sees SESSION_KEY already
// resolved by the time it resumes, regardless of who started waiting first.
sessionKeyReady = resolveSessionKey().then((resolved) => {
  SESSION_KEY = resolved.key;
  return resolved;
});
// rekeyTo (RFC-028 B4) acts only after this point: the per-key state below is read once here.
const resolvedSessionKey = await sessionKeyReady;
SESSION_KEY_IS_CONVERSATION_ID = resolvedSessionKey.source.startsWith("session map");

// Whatever the connect/disconnect
// tools persisted on a previous launch of THIS session key wins; else
// EINWEAVE_AUTOCONNECT decides. Guarded on intentExplicitlySet: a
// connect/disconnect already answered in the pre-settle window set
// wantConnected (and persisted it under the now-resolved SESSION_KEY via the
// same sessionKeyReady await) — this must not clobber that with a stale read.
const chosen = choicesNow();
if (!intentExplicitlySet) {
  wantConnected = chosen.connect
    ?? (process.env.EINWEAVE_AUTOCONNECT === "1");
}
// RFC-028 D1: the launch environment is an explicit statement (claudeb --gateway), then what this
// key declared last, else a work session. A `connect` answered in the pre-settle window already
// chose; it must not be overwritten by this read.
// The kind this key last declared wins (a gateway takeover demotes the window to session, and the environment must
// not undo that on the next start); the environment applies only when there is no record; the default is session.
if (!kindExplicitlySet) {
  const fromEnv = process.env.EINWEAVE_CONNECTION_KIND;
  kindFromRecord = chosen.kind !== undefined;
  connectionKind = chosen.kind ?? (fromEnv === "gateway" ? "gateway" : "session");
}
const stillInUse = () => touchChoices(CHOICES_DIR, SESSION_KEY, ownTranscript());
stillInUse();
setInterval(stillInUse, 6 * 60 * 60 * 1000).unref();
{
  // Asked only of a file that would go, and then `ps` once per window: a running window's choices are never swept.
  let keys: Set<string> | null = null;
  removeOldChoices(STATE_DIR);
  sweepConversations(CHOICES_DIR, (key) => {
    keys ??= new Set([SESSION_KEY, ...listProcs(STATE_DIR, process.pid).map((p) => p.sessionKey)]);
    return keys.has(key) || newerProcOn(STATE_DIR, key) !== null;
  });
}
// The one line someone debugging a lost context will need.
process.stderr.write(
  `einweave channel: session key ${SESSION_KEY} (source: ${resolvedSessionKey.source})\n`
);
sessionKeySettled = true;

// RFC-017 D2: register this process so a person (or a future `status` / /einweave:update)
// can answer "where is the other window" — the question the RFC-016 rollout could not
// answer. `myIdentity()` reuses the SAME ancestry walk resolveSessionKey() already did;
// re-running it here (rather than threading the pid through) costs a few more `ps` calls
// at startup only, and the session lock record (P3) reuses this exact same identity.
// Initial `state` is "disconnected": acquireSessionLock() below decides connected vs
// standby, and updates it. Best-effort: writeProc() never throws.
// RFC-027 D7: the control socket the UserPromptSubmit / Stop hooks reach — keyed by the
// Claude Code pid, the one identifier the hook (CLAUDE_PID) and this process (the
// ancestry walk) share. No pid (no `ps`): no hook confirmations; `status` says so.
try {
  mkdirSync(join(STATE_DIR, "seq"), { recursive: true, mode: 0o700 });
} catch {}
async function startCtl(claudePid: number): Promise<void> {
  // Dead processes' sockets and half-bound temps, in <state>/ctl AND the per-user tmp fallback;
  // and the 0.30.0 fallback directory, once nothing live is in it.
  sweepCtlDirs([join(STATE_DIR, "ctl"), dirname(ctlSocketPath(STATE_DIR, claudePid))], pidAlive);
  removeLegacyCtlDir(tmpdir(), pidAlive);
  const mgr = new CtlManager<PendingEntry>({
    options: (takeover) => ctlOptions(claudePid, takeover),
    retryDelaysMs: CTL_RETRY_DELAYS_MS,
    holdsLock: holdsLiveLock,
    // The mod server follows the control socket (ctl-manager.ts); the snapshot carries its path.
    companion: () => openModServer({ path: modSocketPath(STATE_DIR, claudePid), routes: modRoutes, log: (line) => process.stderr.write(line + "\n") }).server,
    onCompanion: refreshUi,
    ...(CTL_WATCH_MS ? { watchMs: CTL_WATCH_MS } : {}),
  });
  ctlMgr = mgr;
  await mgr.ensure();
  if (shuttingDown) mgr.close();
  // Another copy serves the path — most often the OLD process of a /reload-plugins that
  // has not exited yet. A bounded wait lets the handover complete; the session-lock
  // holder takes the socket over regardless (openSession, and every authenticated).
  else mgr.retry();
}
/**
 * The hook lost the startup race by more than SESSION_MAP_WAIT_MS. A null pid must not stick for
 * the window's life — no ctl socket is no hook confirmations and no SessionStart re-key, silently —
 * so keep walking the ancestry, bounded; on a hit, become what a timely hook would have made us.
 */
function watchForClaudePid(): void {
  const deadline = Date.now() + CLAUDE_PID_LATE_MS;
  const timer = setInterval(() => {
    if (shuttingDown || Date.now() >= deadline) return clearInterval(timer);
    const mapped = readMappingByAncestry();
    if (!mapped) return;
    clearInterval(timer);
    myIdentityCache = identityOf(mapped.pid);
    if (myProc) {
      // A patch: the file's `state` is current (connected, standby…), myProc's is not.
      myProc = { ...myProc, claudePid: mapped.pid, tty: myIdentityCache.tty };
      patchProc(STATE_DIR, process.pid, { claudePid: mapped.pid, tty: myIdentityCache.tty });
    }
    process.stderr.write(`einweave channel: Claude pid ${mapped.pid} found late (session map)\n`);
    void startCtl(mapped.pid);
    const moved = conversationMovedTo();
    if (moved) rekeyTo(moved.id, moved.source, true);
    else stillInUse(); // its transcript is known now
  }, CLAUDE_PID_LATE_POLL_MS);
  timer.unref();
}
{
  // Leftover temp files of a move that died hold credential bytes: remove those of dead processes.
  sweepMigrationTemps(STATE_DIR, pidAlive);
  // Switches of windows that are gone (1b-2).
  sweepSees(STATE_DIR, procStartOf);
  const claudePid = myIdentity().claudePid;
  if (claudePid !== null) await startCtl(claudePid);
  else if (ANCESTRY_WORKS && CLAUDE_PID_LATE_MS > 0) watchForClaudePid();
}
{
  const id = myIdentity();
  myProc = {
    pid: process.pid,
    procStart: procStartOf(process.pid),
    software: "einweave-claude-code",
    version: PLUGIN_VERSION,
    sessionKey: SESSION_KEY,
    profile: PROFILE_LABEL,
    claudePid: id.claudePid,
    tty: id.tty,
    termProgram: id.termProgram,
    cwd: id.cwd,
    state: "disconnected",
  };
  writeProc(STATE_DIR, myProc);
}

// Connect to Bridge WebSocket — unless a sibling instance already owns this key.
// Headless machines enrol once from EINWEAVE_ENROLMENT_KEY (never through chat).
await creds.enrolFromKeyIfNeeded();
const startupProblem = creds.configError();
if (startupProblem) {
  process.stderr.write(`einweave channel: ${startupProblem}\n`);
  waitingFor = "files";
}
if (!shuttingDown && wantConnected && !startupProblem) void openSession();
// RFC-039 D2: the naming settings for D7 while this window is not connected (a connect replaces them with the live ones).
if (!startupProblem) void readNamingNow();
