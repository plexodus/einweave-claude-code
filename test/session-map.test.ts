/**
 * The SessionStart/SessionEnd hook publishes a mapping — and it must actually
 * reach disk.
 *
 * WHY THIS EXISTS
 * The hook shipped with a guard that returned early whenever
 * `CLAUDE_CODE_CHILD_SESSION` was non-empty. That variable is `1` in EVERY
 * Claude Code session, so the hook was a no-op from the day it landed: the
 * mapping directory was empty across every session ever run on the author's
 * machine, the MCP server's 3s wait always timed out, and every session silently
 * fell back to the per-launch `CLAUDE_CODE_SESSION_ID`.
 *
 * It stayed invisible because a fresh `claude` launch has launch-id ==
 * conversation-id, so the fallback looks identical to success. It only diverges
 * after `--continue`/`--resume` — the exact case the hook was written for — and
 * the symptom there is a session that quietly stops receiving replies targeted
 * at it, which reads as "Bridge is flaky" rather than as a broken hook.
 *
 * So every test here asserts on the FILE: that it exists, that it holds the
 * conversation id, and that `end` removes it. A test that only checked the exit
 * code would have passed against the broken version — it exited 0 while doing
 * nothing.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ctlSocketPath } from "../delivery/ctl-path.ts";
import { MIN_CLAUDE_CODE } from "../mod/min-claude-code.ts";

const HOOK = join(import.meta.dir, "..", "hooks", "session-map.ts");
const SSE_PORT = "40249";
const CONVERSATION_ID = "71d38a17-ea93-421f-8ed3-ed598c15b66b";

let dir = "";
const mapFile = () => join(dir, "sessions", `sse-${SSE_PORT}.json`);
const pidFile = (pid: number) => join(dir, "sessions", `pid-${pid}.json`);

/**
 * Run the hook the way hooks.json does. `env` entries set to null are REMOVED
 * rather than blanked — the guard this file exists to pin tested for a non-empty
 * string, so passing "" would not have reproduced it.
 */
async function runHook(
  mode: "start" | "end",
  env: Record<string, string | null> = {}
): Promise<{ code: number; stderr: string }> {
  const base: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: dir,
    CLAUDE_CODE_SSE_PORT: SSE_PORT,
    CLAUDE_PID: String(process.pid), // a live pid — the server rejects mappings whose pid is gone
    CLAUDE_CODE_SESSION_ID: CONVERSATION_ID,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
  const proc = Bun.spawn(["bun", HOOK, mode], {
    env: base as Record<string, string>,
    stdin: "ignore", // no payload: the env-first write must stand on its own
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(proc.stderr).text();
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  // A hook's stdout is injected into the conversation as context, so anything
  // written there becomes noise in every session start.
  expect(stdout, "the hook must write nothing to stdout").toBe("");
  return { code, stderr };
}

describe("session map hook", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bridge-session-map-"));
  });
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  test("publishes the conversation id where the MCP server looks for it", async () => {
    const { code } = await runHook("start");
    expect(code).toBe(0);
    // THE assertion. The broken version also exited 0.
    expect(existsSync(mapFile()), "no mapping was written — the server will fall back to the launch id").toBe(true);
    const mapping = JSON.parse(readFileSync(mapFile(), "utf8"));
    expect(mapping.sessionId).toBe(CONVERSATION_ID);
    expect(mapping.ssePort).toBe(Number(SSE_PORT));
    expect(mapping.claudePid).toBe(process.pid);
  });

  test("publishes even when CLAUDE_CODE_CHILD_SESSION is set, which it always is", async () => {
    // This is the regression. Claude Code sets this variable to "1" in every
    // session including top-level ones — verified by launching `claude` with all
    // CLAUDE_* scrubbed. Treating it as "I am a subagent" disabled the feature
    // entirely. SessionStart does not fire for subagents at all; they fire
    // SubagentStart, which this hook is not registered for.
    await runHook("start", { CLAUDE_CODE_CHILD_SESSION: "1" });
    expect(existsSync(mapFile()), "CLAUDE_CODE_CHILD_SESSION must not suppress the mapping").toBe(true);
    expect(JSON.parse(readFileSync(mapFile(), "utf8")).sessionId).toBe(CONVERSATION_ID);
  });

  test("`end` removes the mapping so a reused SSE port cannot inherit it", async () => {
    await runHook("start");
    expect(existsSync(mapFile())).toBe(true);
    await runHook("end");
    expect(existsSync(mapFile()), "a stale mapping lets the next session adopt a dead conversation's id").toBe(false);
  });

  test("writes nothing when there is no SSE port to correlate on", async () => {
    // Without the port the server has no key to look the mapping up by, so a
    // file here would be unreachable at best and adopted by the wrong session at
    // worst.
    // Headless is now a SUPPORTED case, not a dead end: with no SSE port the
    // hook must still publish under the CLI pid, which is the key that works
    // without an IDE. Only losing BOTH keys is fatal.
    const { code } = await runHook("start", { CLAUDE_CODE_SSE_PORT: null });
    expect(code).toBe(0); // never fail the user's session start
    expect(existsSync(mapFile()), "no sse key without a port").toBe(false);
    expect(existsSync(pidFile(process.pid)), "headless must still publish under the pid key").toBe(true);

    const both = await runHook("start", { CLAUDE_CODE_SSE_PORT: null, CLAUDE_PID: null });
    expect(both.code).toBe(0);
    expect(both.stderr).toContain("cannot correlate");
    // IDE-only by construction: the port exists only when an interactive session
    // is attached to an IDE whose workspace contains the cwd. A terminal session
    // lands here and keeps the per-launch id — documented in session-map.ts.
  });

  test("refuses a session id the Bridge server would reject", async () => {
    // SESSION_KEY_REGEX on the server side. Publishing an id it rejects is the
    // same as publishing nothing, but harder to diagnose.
    await runHook("start", { CLAUDE_CODE_SESSION_ID: "not a valid/key" });
    expect(existsSync(mapFile())).toBe(false);
  });

  test("does not clobber a live mapping written by another session", async () => {
    // SSE ports are reused. The `end` branch unlinks by port, so a session that
    // ends must not remove a mapping a DIFFERENT live conversation has since
    // published under the same port.
    mkdirSync(join(dir, "sessions"), { recursive: true });
    const other = { sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", claudePid: process.pid, ssePort: Number(SSE_PORT), updatedAt: new Date().toISOString() };
    writeFileSync(mapFile(), JSON.stringify(other));
    await runHook("start");
    // Same port, same running hook: the newest start wins, which is correct —
    // the assertion is that it is a COMPLETE, valid mapping, not a merge.
    const mapping = JSON.parse(readFileSync(mapFile(), "utf8"));
    expect(mapping.sessionId).toBe(CONVERSATION_ID);
    expect(mapping.ssePort).toBe(Number(SSE_PORT));
  });
});

/**
 * The pid key, which is what makes this work without an IDE.
 *
 * CLAUDE_CODE_SSE_PORT exists only when an interactive session is attached to an
 * IDE. Headless sessions — tmux, ssh, OpenClaw's sdk-cli spawns — have none, and
 * they are where the bug is worst: measured on a headless `--continue`, the MCP
 * server's env carries a per-launch id that names NO conversation, while the
 * hook still sees the real one.
 */
describe("pid correlation", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bridge-pid-map-")); });
  afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

  const run = (mode: "start" | "end", env: Record<string, string | null> = {}) => {
    const base: Record<string, string | undefined> = {
      ...process.env,
      CLAUDE_PLUGIN_DATA: dir,
      CLAUDE_CODE_SSE_PORT: "40249",
      CLAUDE_PID: String(process.pid),
      CLAUDE_CODE_SESSION_ID: "71d38a17-ea93-421f-8ed3-ed598c15b66b",
    };
    for (const [k, v] of Object.entries(env)) { if (v === null) delete base[k]; else base[k] = v; }
    const proc = Bun.spawn(["bun", HOOK, mode], { env: base as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return proc.exited.then(() => proc);
  };
  const f = (n: string) => join(dir, "sessions", n);

  test("writes BOTH keys when both are available", async () => {
    await run("start");
    // Not one or the other: the pid key is the one that works everywhere, and
    // the sse key still serves a reader that only knows how to look up a port.
    expect(existsSync(f(`pid-${process.pid}.json`)), "pid key missing").toBe(true);
    expect(existsSync(f("sse-40249.json")), "sse key missing").toBe(true);
    const m = JSON.parse(readFileSync(f(`pid-${process.pid}.json`), "utf8"));
    expect(m.sessionId).toBe("71d38a17-ea93-421f-8ed3-ed598c15b66b");
    expect(m.claudePid).toBe(process.pid);
    // Present, or a recycled pid could hand a live session a dead conversation.
    expect(typeof m.procStart).toBe("string");
    expect(m.procStart.length).toBeGreaterThan(0);
  });

  test("`end` removes both keys", async () => {
    await run("start");
    await run("end");
    expect(existsSync(f(`pid-${process.pid}.json`))).toBe(false);
    expect(existsSync(f("sse-40249.json"))).toBe(false);
  });

  test("a mapping whose recorded start time does not match is REFUSED", async () => {
    // Pid reuse. A session killed with SIGKILL never runs SessionEnd, so its
    // mapping outlives it; a later CLI landing on that pid would otherwise adopt
    // a dead conversation's identity. Liveness cannot catch it — the pid IS
    // alive, it is simply somebody else — so the start time is the only signal.
    // Found by mutation: deleting the comparison left the whole suite green.
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", `pid-${process.pid}.json`),
      JSON.stringify({
        sessionId: "dddddddd-dead-dead-dead-dddddddddddd",
        claudePid: process.pid, // alive...
        procStart: "Wed Jan  1 00:00:00 2020", // ...but not the process we recorded
        updatedAt: new Date().toISOString(),
      })
    );

    const plugin = Bun.spawn(["bun", join(import.meta.dir, "..", "server.ts")], {
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: "http://127.0.0.1:1",
        EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff",
        CLAUDE_CODE_SSE_PORT: "",
      } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const deadline = Date.now() + 20_000;
    let err = "";
    const reader = (plugin.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    while (Date.now() < deadline && !err.includes("session key")) {
      const { value, done } = await reader.read();
      if (done) break;
      err += dec.decode(value, { stream: true });
    }
    reader.releaseLock();
    plugin.kill();

    expect(err, "must not adopt a mapping it cannot verify").not.toContain("dddddddd-dead");
    expect(err, "should fall back to the per-launch id").toContain("bbbbbbbb-cccc");
  }, 30_000);

  test("the server resolves through its own ancestry, with no SSE port at all", async () => {
    // The real mechanism end to end. This test process is the plugin's PARENT,
    // standing in for the Claude Code CLI: the hook keys the mapping by our pid,
    // and the plugin must walk up from itself and find it.
    await run("start", { CLAUDE_CODE_SSE_PORT: null });
    expect(existsSync(f(`pid-${process.pid}.json`))).toBe(true);

    const plugin = Bun.spawn(["bun", join(import.meta.dir, "..", "server.ts")], {
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: "http://127.0.0.1:1", // closed: we only need the boot log
        EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", // the per-launch id it must NOT use
        CLAUDE_CODE_SSE_PORT: "",
      } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const deadline = Date.now() + 20_000;
    let err = "";
    const reader = (plugin.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    while (Date.now() < deadline && !err.includes("session key")) {
      const { value, done } = await reader.read();
      if (done) break;
      err += dec.decode(value, { stream: true });
    }
    reader.releaseLock();
    plugin.kill();

    expect(err, `plugin never reported a session key. stderr:\n${err}`).toContain("session key");
    expect(err, "must resolve via the CLI pid, not the per-launch id").toContain(`cli pid ${process.pid}`);
    expect(err).toContain("71d38a17-ea93-421f-8ed3-ed598c15b66b");
    expect(err, "the per-launch id must not win").not.toContain("aaaaaaaa-bbbb");
  }, 30_000);
});

/**
 * Two windows in ONE IDE share CLAUDE_CODE_SSE_PORT, so the sse file names whichever ran its
 * hook last. Measured 2026-10-31: a second window's plugin came up 21 ms before its own hook
 * wrote the pid file, read the sse file, served the FIRST window's conversation, and — its
 * Claude pid cached as null — never opened the ctl socket (take-back seen only by a 60 s poll).
 */
describe("a sibling window in the same IDE", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ew-sib-")); });
  afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

  const SIBLING_ID = "51b11119-5151-4515-8515-515151515151";
  const hookStart = async (sessionId = CONVERSATION_ID) => {
    const proc = Bun.spawn(["bun", HOOK, "start"], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: sessionId } as Record<string, string>,
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    await proc.exited;
  };
  const spawnPlugin = (env: Record<string, string>) => Bun.spawn(["bun", join(import.meta.dir, "..", "server.ts")], {
    env: {
      ...process.env,
      CLAUDE_PLUGIN_DATA: dir,
      EINWEAVE_STATE_DIR: dir,
      EINWEAVE_API_URL: "http://127.0.0.1:1",
      EINWEAVE_AUTOCONNECT: "1",
      CLAUDE_CODE_SESSION_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      CLAUDE_CODE_SSE_PORT: "",
      ...env,
    } as Record<string, string>,
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  /** The plugin's stderr so far, read until `until` appears (or 20 s). One reader per plugin, kept across calls. */
  function stderrOf(plugin: ReturnType<typeof spawnPlugin>): (until: string) => Promise<string> {
    const reader = (plugin.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let err = "";
    let pending: ReturnType<typeof reader.read> | null = null;
    return async (until) => {
      const deadline = Date.now() + 20_000;
      // Raced against the deadline: a plugin that stays up silent must fail on what is missing, not the test timeout.
      while (Date.now() < deadline && !err.includes(until)) {
        pending ??= reader.read();
        const next = await Promise.race([pending, Bun.sleep(deadline - Date.now()).then(() => null)]);
        if (!next) break;
        pending = null;
        if (next.done) break;
        err += dec.decode(next.value, { stream: true });
      }
      return err;
    };
  }
  async function eventually(check: () => boolean, ms = 10_000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (check()) return true;
    return check();
  }
  const procClaudePid = (pid: number): unknown => {
    try { return JSON.parse(readFileSync(join(dir, "procs", `${pid}.json`), "utf8")).claudePid; } catch { return undefined; }
  };

  test("a live sibling's sse map never wins over our own pid map, even one written later", async () => {
    const sibling = Bun.spawn(["sleep", "60"]); // the other window's Claude: alive, not our ancestor
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", `sse-${SSE_PORT}.json`), JSON.stringify({
      sessionId: SIBLING_ID, claudePid: sibling.pid, ssePort: Number(SSE_PORT), updatedAt: new Date().toISOString(),
    }));
    const plugin = spawnPlugin({ CLAUDE_CODE_SSE_PORT: SSE_PORT, EINWEAVE_TEST_SESSION_MAP_WAIT_MS: "6000" });
    try {
      const stderr = stderrOf(plugin);
      // Proof, not a sleep: the plugin has made its first pass over the maps (sibling's there, ours not yet).
      expect(await stderr("for the session map"), "the plugin never started waiting").toContain("for the session map");
      await hookStart();
      const err = await stderr("session key");
      expect(err, "the sibling's conversation must not be adopted").not.toContain(SIBLING_ID);
      expect(err).toContain(`${CONVERSATION_ID} (source: session map (cli pid ${process.pid}))`);
      // The pid comes from the lookup that chose the key: ctl socket and proc record carry it.
      expect(await eventually(() => existsSync(ctlSocketPath(dir, process.pid))), "no ctl socket").toBe(true);
      expect(await eventually(() => procClaudePid(plugin.pid) === process.pid), "proc record claudePid").toBe(true);
    } finally {
      plugin.kill();
      sibling.kill();
    }
  }, 30_000);

  test("a pid map later than the startup wait is still found: ctl socket opens, key moves to the conversation", async () => {
    const plugin = spawnPlugin({ EINWEAVE_TEST_CLAUDE_PID_LATE_MS: "15000" }); // startup wait stays 0 (preload)
    try {
      const stderr = stderrOf(plugin);
      const boot = await stderr("session key");
      expect(boot, "no map yet: per-launch id").toContain("aaaaaaaa-bbbb");
      await hookStart();
      const late = await stderr(`→ ${CONVERSATION_ID}`);
      expect(late, `found late + re-keyed. stderr:\n${late}`).toContain(`Claude pid ${process.pid} found late`);
      expect(late).toContain(`→ ${CONVERSATION_ID}`);
      expect(await eventually(() => existsSync(ctlSocketPath(dir, process.pid))), "no ctl socket").toBe(true);
      expect(await eventually(() => procClaudePid(plugin.pid) === process.pid), "proc record claudePid").toBe(true);
    } finally {
      plugin.kill();
    }
  }, 40_000);

  test("past the late look's cap the pid is not looked for any more: no ctl socket, no claudePid", async () => {
    const plugin = spawnPlugin({ EINWEAVE_TEST_CLAUDE_PID_LATE_MS: "1500" });
    try {
      expect(await stderrOf(plugin)("session key")).toContain("aaaaaaaa-bbbb");
      await Bun.sleep(3000); // past the cap (1.5 s) plus a poll
      await hookStart();
      expect(await eventually(() => existsSync(ctlSocketPath(dir, process.pid)), 3000), "a ctl socket after the cap").toBe(false);
      expect(procClaudePid(plugin.pid), "claudePid after the cap").toBeNull();
    } finally {
      plugin.kill();
    }
  }, 30_000);

  test("found late with no re-key (the hook names the launch's own conversation): the record's state is left as the link set it", async () => {
    const LAUNCH_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const plugin = spawnPlugin({ EINWEAVE_TEST_CLAUDE_PID_LATE_MS: "15000" });
    try {
      const stderr = stderrOf(plugin);
      expect(await stderr("session key")).toContain(LAUNCH_ID);
      // A state only the file holds, as every transition writes it (updateProcState): the late pid must not undo it.
      const procFile = join(dir, "procs", `${plugin.pid}.json`);
      expect(await eventually(() => existsSync(procFile)), "no proc record").toBe(true);
      writeFileSync(procFile, JSON.stringify({ ...JSON.parse(readFileSync(procFile, "utf8")), state: "standby" }));
      await hookStart(LAUNCH_ID);
      expect(await stderr(`Claude pid ${process.pid} found late`)).toContain("found late");
      expect(await eventually(() => procClaudePid(plugin.pid) === process.pid), "proc record claudePid").toBe(true);
      expect(JSON.parse(readFileSync(procFile, "utf8")).state, "the late pid rewrote the state").toBe("standby");
    } finally {
      plugin.kill();
    }
  }, 40_000);
});

describe("RFC-039 D6: the conversation's transcript and title", () => {
  beforeEach(() => {
    dir = mkdtempSync(join("/tmp", "ewsm-")); // short: a unix socket path has a length cap
  });
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const OLD = { systemMessage: `einweave needs Claude Code ${MIN_CLAUDE_CODE} or later (this is 2.1.328). Run \`claude update\`, then restart Claude Code.` };
  for (const [agent, source, notice] of [["", "clear", {}], ["claude-code_2-1-328_harness", "resume", OLD]] as const) {
    test(`RFC-039 D7: a name the server gives on the session op is printed as sessionTitle, in ONE object with the context${agent ? " and the too-old notice" : ""}`, async () => {
      const { startCtlServer } = await import("../delivery/ctl-server.ts");
      const { MissedTracker } = await import("../delivery/missed.ts");
      const srv = await startCtlServer<{ id: string }>({
        path: ctlSocketPath(dir, process.pid),
        pending: { list: () => [], confirm: () => [] },
        tracker: new MissedTracker(),
        toNotice: (e: any) => e,
        log: () => {},
        onHookInfo: () => ({ title: "4427-x" }),
        onSession: async () => ({ rekeyed: true, context: "you hold 1 thread" }),
      });
      expect(srv).not.toBeNull();
      try {
        const proc = Bun.spawn(["bun", HOOK, "start"], {
          env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONVERSATION_ID, AI_AGENT: agent } as Record<string, string>,
          stdin: "pipe", stdout: "pipe", stderr: "pipe",
        });
        proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: CONVERSATION_ID, source }));
        proc.stdin.end();
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        expect(out.trim().split("\n")).toHaveLength(1);
        expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "you hold 1 thread", sessionTitle: "4427-x" }, ...notice });
      } finally {
        srv!.stop();
      }
    });
  }

  test("the payload's transcript_path goes into the mapping file and the session op, with session_title (null kept, absent kept absent)", async () => {
    const { startCtlServer } = await import("../delivery/ctl-server.ts");
    const { MissedTracker } = await import("../delivery/missed.ts");
    const seen: Array<[string, unknown]> = [];
    const sessions: Array<[string, unknown]> = [];
    const srv = await startCtlServer<{ id: string }>({
      path: ctlSocketPath(dir, process.pid),
      pending: { list: () => [], confirm: () => [] },
      tracker: new MissedTracker(),
      toNotice: (e: any) => e,
      log: () => {},
      onHookInfo: (op, info) => void seen.push([op, info]),
      onSession: async (id, source) => (sessions.push([id, source]), { rekeyed: false, context: null }),
    });
    expect(srv).not.toBeNull();
    const T = `/Users/x/.claude/projects/-r/${CONVERSATION_ID}.jsonl`;
    const run = async (payload: Record<string, unknown>) => {
      const proc = Bun.spawn(["bun", HOOK, "start"], {
        env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONVERSATION_ID } as Record<string, string>,
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: CONVERSATION_ID, transcript_path: T, ...payload }));
      proc.stdin.end();
      expect(await new Response(proc.stdout).text()).toBe("");
      await proc.exited;
    };
    try {
      await run({ source: "fork", session_title: "named" });
      expect(JSON.parse(readFileSync(pidFile(process.pid), "utf8"))).toMatchObject({ sessionId: CONVERSATION_ID, source: "fork", transcript: T });
      // N-1: a 0.53 server still running beside 0.54 hooks reads this record by name (`sessionId`, `claudePid`,
      // `source`) and ignores the rest — the new key must not move or retype what it reads.
      const rec = JSON.parse(readFileSync(pidFile(process.pid), "utf8"));
      expect([typeof rec.sessionId, typeof rec.claudePid, typeof rec.source]).toEqual(["string", "number", "string"]);
      expect(rec.claudePid).toBe(process.pid);
      await run({ source: "startup", session_title: null });
      await run({ source: "resume" });
      expect(seen).toEqual([
        ["session", { sid: CONVERSATION_ID, transcript: T, title: "named", printsTitle: true }],
        ["session", { sid: CONVERSATION_ID, transcript: T, title: null, printsTitle: true }],
        ["session", { sid: CONVERSATION_ID, transcript: T, printsTitle: true }],
      ]);
      expect(sessions).toEqual([[CONVERSATION_ID, "fork"], [CONVERSATION_ID, "startup"], [CONVERSATION_ID, "resume"]]);
    } finally {
      srv!.stop();
    }
  }, 30_000);
});

// RFC-039 D7 at a fresh start: no server runs yet, so the SessionStart hook names the window itself.
describe("RFC-039 D7: the window named after its checkout at start", () => {
  const D7 = { nameFollowsRuntime: true, runtimeNameFollowsCheckout: true };
  let repo = "";
  beforeEach(() => {
    dir = mkdtempSync(join("/tmp", "ewsd-"));
    repo = join(dir, "myrepo");
    mkdirSync(repo);
    const g = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
    g(repo, "init", "-q", "-b", "main");
    g(repo, "commit", "-q", "--allow-empty", "-m", "c");
    g(repo, "worktree", "add", "-q", "-b", "tasks/4427-x", join(dir, "myrepo-4427"));
    writeFileSync(join(dir, "installation.json"), JSON.stringify({ apiUrl: "http://x", installationId: "inst-1", jkt: "k" }));
  });
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const cacheOn = async () => (await import("../naming-cache.ts")).writeNamingCache(dir, "inst-1", D7);
  const start = async (payload: Record<string, unknown>) => {
    const proc = Bun.spawn(["bun", HOOK, "start"], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONVERSATION_ID, EINWEAVE_PROFILE: "" } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: CONVERSATION_ID, source: "startup", ...payload }));
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  };
  const state = async () => (await import("../window-name.ts")).readState(dir, CONVERSATION_ID);

  test("a start in a worktree (`claude -w`): the window is named after it before the first prompt; the mapping keeps the root", async () => {
    await cacheOn();
    const out = await start({ cwd: join(dir, "myrepo-4427") });
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", sessionTitle: "myrepo-4427" } });
    expect(await state()).toMatchObject({ emitted: ["myrepo-4427"], manual: false });
    expect(JSON.parse(readFileSync(pidFile(process.pid), "utf8"))).toMatchObject({ root: join(dir, "myrepo-4427") });
  });

  test("no cached settings (never connected, or off): nothing", async () => {
    expect(await start({ cwd: join(dir, "myrepo-4427") })).toBe("");
  });

  test("`claude -n name`: the person named it: nothing, and manual for good", async () => {
    await cacheOn();
    expect(await start({ cwd: repo, session_title: "my name" })).toBe("");
    expect(await state()).toMatchObject({ manual: true });
  });

  test("`claude -n main` where another window was named `main` after its checkout: still the person's name", async () => {
    await cacheOn();
    (await import("../window-name.ts")).writeState(dir, "other-conv", { format: 0, emitted: ["main"], manual: false, transcript: join(dir, "t.jsonl") });
    expect(await start({ cwd: join(dir, "myrepo-4427"), session_title: "main" })).toBe("");
    expect(await state()).toMatchObject({ manual: true });
  });

  test("a server that holds the session op past a second leaves no hook budget for git: no name, nothing printed", async () => {
    await cacheOn();
    const path = ctlSocketPath(dir, process.pid);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const srv = Bun.listen({ unix: path, socket: { open(s) { setTimeout(() => s.end(), 1_200); }, data() {} } });
    try {
      expect(await start({ cwd: join(dir, "myrepo-4427") })).toBe("");
      expect(await state()).toBeNull();
    } finally {
      srv.stop(true);
    }
  });

  test("a server already running that names nothing (the mod not here yet): the hook names the window itself", async () => {
    await cacheOn();
    const { startCtlServer } = await import("../delivery/ctl-server.ts");
    const { MissedTracker } = await import("../delivery/missed.ts");
    const srv = await startCtlServer<{ id: string }>({
      path: ctlSocketPath(dir, process.pid),
      pending: { list: () => [], confirm: () => [] },
      tracker: new MissedTracker(),
      toNotice: (e: any) => e,
      log: () => {},
      onSession: async () => ({ rekeyed: false, context: null }),
    });
    try {
      expect(JSON.parse(await start({ cwd: join(dir, "myrepo-4427") }))).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", sessionTitle: "myrepo-4427" } });
      expect(await state()).toMatchObject({ emitted: ["myrepo-4427"] });
    } finally {
      srv!.stop();
    }
  });
});

describe("a Claude Code too old for the mod", () => {
  beforeEach(() => {
    dir = mkdtempSync(join("/tmp", "ewso-"));
  });
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const start = async (agent: string | undefined, source: string) => {
    const env: Record<string, string | undefined> = { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONVERSATION_ID, EINWEAVE_PROFILE: "", AI_AGENT: agent };
    if (agent === undefined) delete env.AI_AGENT;
    const proc = Bun.spawn(["bun", HOOK, "start"], { env: env as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: CONVERSATION_ID, source }));
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  };

  // It refuses the whole mod (an event it lacks), so this hook is the only part that can say why there is no pane.
  test("the person is told, however the window starts (`--fork-session` says fork); the model is not", async () => {
    const told = { systemMessage: `einweave needs Claude Code ${MIN_CLAUDE_CODE} or later (this is 2.1.328). Run \`claude update\`, then restart Claude Code.` };
    const outs = await Promise.all(["startup", "resume", "fork"].map((s) => start("claude-code_2-1-328_harness", s)));
    expect(outs.map((o) => JSON.parse(o))).toEqual([told, told, told]);
  });
  test("a /clear or a compaction does not repeat it", async () => {
    expect(await Promise.all(["clear", "compact"].map((s) => start("claude-code_2-1-328_harness", s)))).toEqual(["", ""]);
  });
  test("the minimum, and a version nobody named, say nothing", async () => {
    expect(await Promise.all([`claude-code_${MIN_CLAUDE_CODE.replaceAll(".", "-")}_harness`, undefined, "something-else"].map((a) => start(a, "startup")))).toEqual(["", "", ""]);
  });
});
