#!/usr/bin/env bun
/**
 * Bridge session identity — SessionStart / SessionEnd hook.
 *
 * The MCP server is spawned with a CLAUDE_CODE_SESSION_ID that is per *launch*:
 * it changes on every `claude --continue`, so a resumed conversation would
 * register a brand-new Bridge context and targeted messages would stop
 * following it. Hooks see the *stable* conversation id instead, so this hook
 * publishes it under two keys and the server reads one back:
 *
 * - `pid-<CLAUDE_PID>`: the Claude Code CLI. The server walks its own ancestry
 *   (a wrapper process sits between, so not its ppid) to find it. Where `ps`
 *   runs, this is the ONLY key the server uses.
 * - `sse-<CLAUDE_CODE_SSE_PORT>`: only where the server cannot walk its ancestry
 *   (no `ps`, i.e. Windows). Every window attached to one IDE shares the port,
 *   so it names whichever ran its hook last: a second window read it before its
 *   own hook ran and took the first window's conversation (2026-10-31). The pid
 *   in it is liveness metadata: ports are reused.
 *
 * Invoked as `session-map.ts start|end` from hooks/hooks.json.
 *
 * Writes nothing to stdout but one JSON line: the running server's note for the
 * conversation (RFC-028 §11: after `/clear`, after a compaction), the window's name, and
 * the person's notice that this Claude Code is too old for the mod — a hook's other
 * stdout is injected into the conversation as context. Never throws — a broken
 * mapping must cost a Bridge context, not the user's session start.
 */

import { procStartOf } from "../proc-start";
import { spawn, spawnSync } from "child_process";
import {
  readFileSync,
  writeFileSync,
  writeSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  readdirSync,
  statSync,
} from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { askCtl } from "../delivery/ctl-client";
import { hookInfoFrom, type HookInfo, type SessionSource } from "../delivery/ctl-protocol";
import { ctlSocketPath } from "../delivery/ctl-path";
import { checkPrivateDir } from "../delivery/private-dir";
import { resolveStateDir } from "../state-dir";
import { resolveProfile } from "../auth/profile";
import { readCheckout } from "../checkout";
import { readNamingCache } from "../naming-cache";
import { decide, readState, writeState } from "../window-name";
import { claudeCodeTooOld, oldWords, versionFromAgent } from "../mod/min-claude-code";

// Must match the server's SESSION_KEY_REGEX (server.ts): publishing an id the
// server would reject is the same as publishing nothing.
const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
// The correlation key names a file — keep it to characters that cannot escape
// the directory.
const KEY_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const STDIN_TIMEOUT_MS = 2000;
// SessionEnd: Claude Code kills the hook ~1.4 s after the window closes (measured 2026-11-27,
// CC 2.1.332; hooks.json's timeout does not extend it), and its payload is already piped.
const END_STDIN_TIMEOUT_MS = 500;
// The `session` op answers after the new conversation's first `authenticated` (measured
// 2026-10-23 on prod, n=11: 0.8-1.8 s from /clear). The server waits up to 5 s for it; this
// waits a little longer for the answer itself, all under hooks.json's 10 s (stdin ≤ 2 s first).
const SESSION_OP_TIMEOUT_MS = 6500;
// RFC-039 D7: the start names the window only when the `session` op settled this soon (no server, or one that answered):
// stdin (≤ 2 s) + this + the checkout's git (≤ 3 × 1.5 s) stays under hooks.json's 10 s.
const STARTUP_NAME_AFTER_MS = 1000;
const SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Same rule as the server's SESSION_MAP_DIRS (server.ts). The two must agree,
// or the mapping is written where nothing looks for it. The default is the
// server's default STATE_DIR.
const MAP_DIR = join(
  process.env.CLAUDE_PLUGIN_DATA ||
    join(homedir(), ".einweave"),
  "sessions"
);

// Synchronous by construction: main() exits the process explicitly (the bounded
// stdin read can leave a pending promise behind), and process.exit truncates
// buffered stream writes — which would drop exactly the diagnostic explaining
// why a mapping was skipped.
function log(msg: string): void {
  try {
    writeSync(2, `einweave session-map: ${msg}\n`);
  } catch {}
}

function numericEnv(name: string): number | null {
  const raw = (process.env[name] ?? "").trim();
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function readHookPayload(timeoutMs = STDIN_TIMEOUT_MS): Promise<Record<string, any>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // Bounded read: a hook invoked without a payload on stdin (manual run, a
    // future Claude Code that stops piping) must not hang the session start
    // waiting for EOF.
    const text = await Promise.race([
      Bun.stdin.text(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The CLI process's start time, as the OS reports it.
 *
 * Pids are recycled. A session killed with SIGKILL never runs its SessionEnd
 * hook, so its mapping outlives it, and a later CLI that lands on the same pid
 * would otherwise adopt a dead conversation's identity — worse than having none,
 * because it is wrong rather than absent. Liveness alone cannot catch that: the
 * pid IS alive, it is simply somebody else. The start time distinguishes them.
 *
 * Empty string when it cannot be determined (no `ps`, e.g. Windows); the reader
 * treats that as "cannot verify" and falls back rather than trusting it.
 */
function cliProcStart(pid: number | null): string {
  if (!pid) return "";
  return procStartOf(pid); // normalized TZ/locale — see ../proc-start.ts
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

// The mapping directory is machine-global and nothing else prunes it: every
// session start would otherwise leave one file behind forever. Opportunistic —
// failures here are irrelevant to the mapping itself.
function sweep(): void {
  let names: string[];
  try {
    names = readdirSync(MAP_DIR);
  } catch {
    return;
  }
  const cutoff = Date.now() - SWEEP_MAX_AGE_MS;
  for (const name of names) {
    const path = join(MAP_DIR, name);
    if (name.endsWith(".tmp")) {
      // A staged write whose rename never happened.
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {}
      continue;
    }
    if (!name.endsWith(".json")) continue;
    try {
      const m = JSON.parse(readFileSync(path, "utf8"));
      // A live Claude means a live mapping, however old the file is: a session
      // running for a week must not lose its context to the sweeper.
      if (pidAlive(m?.claudePid)) continue;
      const at = Date.parse(String(m?.updatedAt ?? ""));
      if (Number.isFinite(at) && at >= cutoff) continue;
      unlinkSync(path);
    } catch {
      // Unparseable: reap only once old enough that no starting session could
      // still be polling for it.
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {}
    }
  }
}

function writeMapping(file: string, data: Record<string, unknown>): void {
  mkdirSync(MAP_DIR, { recursive: true, mode: 0o700 });
  // Unique temp name: a session start racing another writer must not clobber
  // the staged file before the rename, and the server must never read a
  // half-written mapping.
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

// `/clear` fires SessionEnd and then SessionStart WITHOUT restarting the MCP
// server, so the mapping is briefly absent and then names the new conversation
// while the running server still uses the pre-/clear id. Accepted and
// documented in resolveSessionKey (server.ts): the file describes the current
// conversation, so the next server start agrees with it again.
function removeMapping(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if ((err as any)?.code !== "ENOENT") {
      log(`failed to remove ${file}: ${err}`);
    }
  }
  sweep();
}

async function main(): Promise<void> {
  /*
   * REMOVED 2026-07-29 — a `CLAUDE_CODE_CHILD_SESSION` guard that made this hook
   * a no-op in EVERY session since it shipped. It read:
   *
   *     if ((process.env.CLAUDE_CODE_CHILD_SESSION ?? "") !== "") return;
   *
   * justified as "a subagent inherits the parent's CLAUDE_PID and SSE port but
   * carries its OWN CLAUDE_CODE_SESSION_ID, so publishing from here would
   * overwrite the real conversation's mapping". Both halves are wrong, and each
   * is independently fatal:
   *
   * 1. `CLAUDE_CODE_CHILD_SESSION` is `1` in EVERY session, top-level included.
   *    Measured by launching `claude` with every CLAUDE_* variable scrubbed from
   *    the environment (`env -u …`): the SessionStart hook still received
   *    `CLAUDE_CODE_CHILD_SESSION=1`. It is undocumented — absent from both the
   *    hooks and plugins references — and does not mean what its name suggests.
   *    So this returned early every single time.
   * 2. The scenario it defends against cannot occur: **SessionStart does not
   *    fire for subagents.** They fire `SubagentStart`, a separate event this
   *    hook is not registered for.
   *
   * Consequence: the mapping directory was empty across every session ever run,
   * the server's 3s wait always timed out, and every session fell back to the
   * per-launch `CLAUDE_CODE_SESSION_ID`. Invisible on a fresh start — where the
   * launch id and the conversation id happen to be equal — and broken on exactly
   * the case this hook exists for: after `--continue` the server registers a
   * context under the launch id while the conversation carries another, so
   * replies targeted at the session stop reaching it.
   *
   * The whole feature rested on an undocumented environment variable whose
   * meaning was inferred from its name, and nothing asserted a mapping had ever
   * been written. The regression test added with this change asserts the FILE
   * EXISTS, which is the only claim that matters.
   */
  const claudePid = numericEnv("CLAUDE_PID");
  const ssePort = numericEnv("CLAUDE_CODE_SSE_PORT");
  // The SSE port is the only identifier the MCP server also has: it sits behind
  // a `bun run` wrapper, so its ppid is the wrapper and CLAUDE_PID is not in
  // its environment. CLAUDE_PID is recorded in the file instead, as the
  // liveness signal the server uses to reject a mapping a killed session left
  // behind on a since-reused port.
  /*
   * ⚠️ KNOWN LIMITATION — this whole mechanism is IDE-only.
   *
   * Measured 2026-07-29. `CLAUDE_CODE_SSE_PORT` is set by the CLI on ITSELF (the
   * VS Code integrated-terminal shell that spawns `claude` does not export it —
   * checked directly on the parent shell's environment), and only when BOTH
   * hold:
   *
   *   1. an IDE is attached — the value is always the port of a
   *      `~/.claude/ide/<port>.lock` whose `workspaceFolders` contains the
   *      session's cwd. Two live sessions matched their workspace's lock
   *      exactly, 2/2, and every lock on this machine carries
   *      `"ideName": "Visual Studio Code"`.
   *   2. the session is interactive — `claude -p` gets no port even when run
   *      from a directory that HAS a matching lock.
   *
   * So a plain-terminal / tmux / ssh session has no correlation key, this hook
   * returns here, and the MCP server falls back to the per-launch
   * CLAUDE_CODE_SESSION_ID. That is harmless on a fresh start (launch id ==
   * conversation id) and wrong after `--continue`/`--resume`, which is exactly
   * the case this hook exists for.
   *
   * ── If you are about to fix this, read the rest of this comment first. ──
   *
   * A two-phase handshake (server announces {project, launch id, pid}; hook
   * claims the newest unclaimed announcement for its project) was designed and
   * REJECTED. It is ambiguous exactly where it matters: several sessions per
   * project is normal, and "newest unclaimed" cannot tell them apart.
   *
   * There is an unambiguous key. Both processes are descendants of the same
   * Claude Code CLI process, so its pid identifies the session uniquely, and
   * each side can derive it alone — measured 2026-07-29:
   *
   *   server: bun server.ts(55353) → bun run wrapper(55346) → claude(55250)
   *   hook:   /bin/sh(72810) → claude(72712)          == CLAUDE_PID (72712)
   *
   * The existing note that "process.ppid is the wrapper, never Claude's pid" is
   * true and stops one level too early. Shape: the hook writes
   * sessions/<cli-pid>.json; the server walks up its own ancestry probing for a
   * mapping at each level and takes the FIRST hit. First-hit is required, not a
   * shortcut — a nested session's chain contains its own CLI *and* the outer
   * one (verified: 72712 then 55250), and the nearest is always correct.
   * Needs a CLI start-time field too, or pid reuse after a SIGKILL adopts a
   * dead conversation.
   *
   * BUILT 2026-07-29, after measuring all three claims in ONE headless session
   * (hook and MCP probe in the same run, fresh then `--continue`):
   *
   *   MCP  [FRESH]  env=0a5efca9  cliPid=23559
   *   HOOK [FRESH]  payload_sid=0a5efca9  CLAUDE_PID=23559  source=startup
   *   MCP  [RESUME] env=45e53e25  cliPid=23805      <- diverged, no transcript
   *   HOOK [RESUME] payload_sid=0a5efca9  CLAUDE_PID=23805  source=resume
   *                              ^ stable, and the ONLY transcript on disk
   *
   * So headless: the hook keeps the true conversation id across a resume, the
   * MCP server does not, and both derive the same CLI pid. The bug is real
   * without an IDE and the pid is a sound key.
   *
   * `~/.claude/sessions/<cli-pid>.json` — Claude Code's own registry — was
   * evaluated as a way to skip this hook entirely. Rejected: on a headless
   * resume its `sessionId` is the SAME per-launch id the MCP env carries
   * (measured), so it cannot supply what the hook can.
   */
  const key = String(ssePort ?? "");
  const haveSseKey = KEY_REGEX.test(key);
  if (!haveSseKey && !claudePid) {
    log("neither CLAUDE_CODE_SSE_PORT nor CLAUDE_PID — cannot correlate with the MCP server");
    return;
  }
  // Keys are namespaced because a pid and a port are both bare integers and
  // would otherwise collide in one directory.
  //
  // BOTH keys are written when both are available, not one or the other. The
  // pid key is the one that works everywhere; the SSE key is kept so an
  // already-running server that only knows how to look up a port still
  // resolves, and as a fallback wherever the ancestry walk cannot run (no
  // `ps`, i.e. Windows). Writing one file costs nothing; guessing which one
  // the reader will use costs a session its identity.
  const files: string[] = [];
  if (claudePid) files.push(join(MAP_DIR, `pid-${claudePid}.json`));
  if (haveSseKey) files.push(join(MAP_DIR, `sse-${key}.json`));

  // argv is authoritative — hooks.json states the intent explicitly, so this is
  // known before stdin is read and the start branch can write immediately.
  const argMode = (process.argv[2] ?? "").toLowerCase();

  if (argMode !== "end" && argMode !== "start") {
    // Unlabelled invocation: the payload is the only way to tell the branches
    // apart, so this one path does pay the stdin wait before acting.
    const payload = await readHookPayload();
    await runStart(files, claudePid, ssePort, payload, {
      ending: payload.hook_event_name === "SessionEnd",
    });
    return;
  }

  if (argMode === "end") {
    for (const f of files) removeMapping(f);
    endWhenClosed(await readHookPayload(END_STDIN_TIMEOUT_MS), claudePid);
    return;
  }

  // Write from the environment FIRST. The server polls for only 3s while the
  // stdin read alone is allowed 2s, so a hook that waited for the payload
  // before writing anything could lose the race and leave the session on a
  // per-launch identity. The payload refines this a moment later.
  const envId = String(process.env.CLAUDE_CODE_SESSION_ID ?? "");
  let written = "";
  if (SESSION_ID_REGEX.test(envId)) {
    const procStart = cliProcStart(claudePid);
    for (const f of files) {
      try {
        writeMapping(f, {
          sessionId: envId,
          source: "",
          claudePid,
          procStart,
          ssePort,
          updatedAt: new Date().toISOString(),
        });
        written = envId;
      } catch (err) {
        log(`failed to write ${f}: ${err}`);
      }
    }
  }

  await runStart(files, claudePid, ssePort, await readHookPayload(), {
    ending: false,
    written,
  });
}

/**
 * A window that EXITS ends its conversation's einweave session, so the threads it held are
 * released now (plan 2026-11-26-closed-window-holds, S3a; same seat keeps its threads, no seat,
 * no threads). Not on `clear` (the window keeps them: the next conversation carries them) nor
 * `resume` (the running server ends the old conversation's session itself when it re-keys).
 *
 * The work is a DETACHED process (hooks/session-end.ts): Claude Code kills this hook and what it
 * started still running ~1.4 s in, but not a detached child of a hook that has already exited.
 */
function endWhenClosed(payload: Record<string, any>, claudePid: number | null): void {
  const reason = String(payload.reason ?? "");
  const key = String(payload.session_id ?? "");
  if (reason === "clear" || reason === "resume") return;
  if (!SESSION_ID_REGEX.test(key) || !claudePid) return;
  try {
    spawn(process.execPath, [join(import.meta.dir, "session-end.ts"), key, String(claudePid)], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    }).unref();
  } catch (err) {
    log(`could not end the session of ${key}: ${err}`);
  }
}

// The start branch's payload half: rewrite the mapping from the documented
// stable id once it arrives. Shared with the unlabelled-invocation path.
async function runStart(
  files: string[],
  claudePid: number | null,
  ssePort: number | null,
  payload: Record<string, any>,
  opts: { ending: boolean; written?: string }
): Promise<void> {
  if (opts.ending) {
    for (const f of files) removeMapping(f);
    return;
  }

  const sessionId = String(payload.session_id ?? "");
  if (!SESSION_ID_REGEX.test(sessionId)) {
    // No payload, no guessing: the env fallback already ran above where it was
    // safe to trust it, and anything else here would be an invention.
    if (!opts.written) {
      log("no usable session id in the hook payload — mapping not written");
    }
    sweep();
    return;
  }
  // RFC-039 D6: the transcript rides the mapping (a fresh server reads it from there: its first hook op may be
  // long after this) and the `session` op; the title only the op (it is this moment's, not the file's).
  const { title, transcript } = hookInfoFrom(payload);
  // RFC-039 D7: the window's root as it starts (the server's until the mod reports one).
  const root = typeof payload.cwd === "string" && payload.cwd.startsWith("/") ? payload.cwd : null;
  const source = typeof payload.source === "string" ? payload.source : "";
  for (const f of files) {
    try {
      writeMapping(f, {
        sessionId,
        source,
        claudePid,
        procStart: cliProcStart(claudePid),
        ssePort,
        ...(transcript ? { transcript } : {}),
        ...(root ? { root } : {}),
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      log(`failed to write ${f}: ${err}`);
    }
  }
  const asked = Date.now();
  const res = await tellRunningServer(claudePid, sessionId, source, {
    ...(transcript ? { transcript } : {}),
    ...(title !== undefined ? { title } : {}),
  });
  // A running server's name wins (it knows the mod's root). At a fresh start none runs yet, or it names nothing (the
  // mod not here yet): this hook names the window, unless a server that held the op left no budget for git.
  const name = res?.title ?? (source === "startup" && root && Date.now() - asked < STARTUP_NAME_AFTER_MS ? await startupName(sessionId, root, title, transcript) : undefined);
  const context = res?.context ? { additionalContext: res.context } : {};
  const named = name ? { sessionTitle: name } : {};
  // Not where the window goes on under the person's eyes. A start with `--fork-session` says `fork`, as `/branch` does.
  const old = source !== "clear" && source !== "compact" ? tooOldNotice() : null;
  // ONE object: Claude Code reads one.
  const said = "additionalContext" in context || "sessionTitle" in named ? { hookSpecificOutput: { hookEventName: "SessionStart", ...context, ...named } } : {};
  if (old || "hookSpecificOutput" in said) writeSync(1, JSON.stringify({ ...said, ...(old ? { systemMessage: old } : {}) }));
  sweep();
}

/**
 * What the person reads (`systemMessage`, never the model) where this Claude Code is too old for the mod. It may
 * refuse the mod whole, so the mod cannot say it (mod/min-claude-code.ts). An unknown version says nothing.
 */
function tooOldNotice(): string | null {
  const version = versionFromAgent(process.env.AI_AGENT);
  return version && claudeCodeTooOld(version) ? oldWords(version).join(" ") : null;
}

/** A git call bounded for a hook's budget: trimmed stdout, or null. */
function gitSync(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 1_500, stdio: ["ignore", "pipe", "ignore"] });
  const out = r.status === 0 ? String(r.stdout ?? "").trim() : "";
  return out || null;
}

/**
 * RFC-039 D7 at a fresh start (`claude -w 4427-x`): the window is named after its checkout before the first prompt,
 * when the profile's cached settings say so (naming-cache.ts; none = off). An input title (`claude -n name`) is a
 * person's: manual, whatever another window was named (a start adopts nothing). Never throws: a name is a nicety.
 */
async function startupName(sessionId: string, root: string, title: string | null | undefined, transcript: string | undefined): Promise<string | undefined> {
  try {
    const profile = resolveProfile(resolveStateDir(), process.env.EINWEAVE_PROFILE);
    if ("error" in profile) return undefined;
    if (readNamingCache(profile.dir)?.naming.runtimeNameFollowsCheckout !== true) return undefined;
    const state = readState(profile.dir, sessionId);
    if (state === "newer") return undefined;
    const checkout = await readCheckout(root, gitSync);
    // At startup an absent title is no title (a fresh conversation), not an unknown one.
    const d = decide({ on: true, name: checkout.name, hookTitle: title ?? null, state, transcript: transcript ?? "" });
    if (d.state) writeState(profile.dir, sessionId, d.state);
    return d.title;
  } catch (err) {
    log(`window name at start: ${err}`);
    return undefined;
  }
}

/**
 * RFC-028 B4: `/clear` and an interactive `/resume` change the conversation WITHOUT
 * restarting the MCP server, which keeps the id it was spawned with. Tell the one already
 * running in this Claude Code (its control socket is keyed by CLAUDE_PID) which
 * conversation it now serves; it re-keys if the id differs. At a fresh start the server
 * is not listening yet or already has this id — either way nothing happens. Fail open.
 */
async function tellRunningServer(claudePid: number | null, sessionId: string, source: string, info: Omit<HookInfo, "sid">): Promise<{ context: string | null; title?: string } | null> {
  if (!claudePid) return null;
  const path = ctlSocketPath(resolveStateDir(), claudePid);
  // What the socket answers goes into the conversation: only from a directory that is ours alone.
  if (!checkPrivateDir(dirname(path)).ok) return null;
  // The server drops a source it does not know; this side sends what Claude Code said.
  const res = await askCtl(path, { op: "session", id: sessionId, ...(source ? { source: source as SessionSource } : {}), ...info, printsTitle: true }, SESSION_OP_TIMEOUT_MS);
  if (res?.ok !== true || res.op !== "session") return null;
  log(res.rekeyed === true ? `server re-keyed to ${sessionId}` : `server already on ${sessionId}`);
  // RFC-039 D7: the window's name after its checkout; the caller prints it with the context in ONE object.
  return {
    context: typeof res.context === "string" && res.context.length > 0 ? res.context : null,
    ...(typeof res.title === "string" && res.title.length > 0 ? { title: res.title } : {}),
  };
}

main()
  .catch((err) => log(`failed: ${err}`))
  // Explicit exit: the bounded stdin read can leave a pending promise behind.
  // Safe for diagnostics because log() writes to fd 2 synchronously.
  .finally(() => process.exit(0));
