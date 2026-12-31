/**
 * RFC-027 D4/D7 at the SEAM: the real plugin process (server.ts) against a stub that
 * speaks the wire, driven by the real hook (hooks/delivery.ts). The unit suites prove
 * each half; this proves they are wired to each other — entry pushed → host notified →
 * hook reports the tag → control socket → the SDK's Pending.confirm → an `ack` frame
 * with how:"model" reaches the server. And the negative: a push alone acks nothing.
 *
 * "Claude Code's pid" is this test process: a `sessions/pid-<pid>.json` mapping makes
 * it the ancestor the plugin finds, and the hook is run with CLAUDE_PID set to it.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentAuthRoutes } from "./agent-auth-routes";
import { mintAgentToken } from "./agent-auth-stub";
import { readChoices } from "../conversation-store";
import { heldThread, sessionRow } from "./session-row";

const SERVER = join(import.meta.dir, "..", "server.ts");
const HOOK = join(import.meta.dir, "..", "hooks", "delivery.ts");
const SESSION_MAP_HOOK = join(import.meta.dir, "..", "hooks", "session-map.ts");
const ENROLMENT_KEY = mintAgentToken("ek");
const CHANNEL_ID = "0190a000-0000-7000-9000-0000000000c1";
const THREAD = "0190a000-0000-7000-9000-000000000001";
const mid = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;

type Ack = { ids: string[]; how: string };

function startStub(authOpts: Parameters<typeof createAgentAuthRoutes>[0] = {}) {
  const sockets = new Set<any>();
  const acks: Ack[] = [];
  const agentAuth = createAgentAuthRoutes(authOpts);
  agentAuth.addEnrolmentKey(ENROLMENT_KEY);
  let authCount = 0;
  const authKeys: string[] = [];
  const authNames: Array<string | undefined> = [];
  const authScopes: unknown[] = [];
  const authReplaces: unknown[] = [];
  /** Held threads an auth WITHOUT `replaces` reports (a session that already holds work). */
  let plainHolds: string[] = [];
  /** What an auth of session key K reports its ended predecessor lost (closed-window S3c), by K. */
  const lostOnAuth = new Map<string, Record<string, unknown>>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const auth = await agentAuth.handle(req);
      if (auth) return auth;
      const url = new URL(req.url);
      if (url.pathname === "/ws" || req.headers.get("upgrade") === "websocket") {
        if (srv.upgrade(req)) return;
      }
      if (req.method === "PUT" && url.pathname === "/api/sessions/me/scope") return Response.json({ scope: await req.json() });
      if (url.pathname === "/api/channels") return Response.json({ channels: [{ id: CHANNEL_ID, name: "general" }] });
      if (url.pathname === "/api/deliveries") return Response.json({ entries: [] });
      // RFC-028 §11: what this session holds, with titles.
      if (url.pathname === "/api/agents/bellman/sessions") {
        return Response.json({ agentId: "bellman", sessions: [sessionRow({ id: "ctx-under-test", heldThreads: [heldThread(THREAD)] })] });
      }
      if (url.pathname === `/api/threads/${THREAD}/messages`) return Response.json({ thread: { id: THREAD, title: "Fix the build" }, messages: [] });
      return new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        let frame: any = {};
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (frame.type === "ack") acks.push({ ids: frame.ids, how: frame.how });
        if (frame.type === "auth") {
          sockets.add(ws);
          authCount++;
          authKeys.push(String(frame.sessionInfo?.sessionKey ?? ""));
          authNames.push(frame.sessionInfo?.manualName);
          authScopes.push(frame.scope);
          authReplaces.push(frame.replaces);
          // RFC-028 §11, as the server answers it: carried threads (`"all"`: every one the replaced
          // conversation held, here THREAD) are held now, every other one released.
          const r = frame.replaces;
          const carried: string[] = !r ? [] : r.carry === "all" ? [THREAD] : (r.carry ?? []).filter((t: string) => t === THREAD);
          const replaced = r
            ? {
                holds: carried,
                carried,
                released: carried.includes(THREAD) ? [] : [{ threadId: THREAD, title: "Fix the build", channelId: CHANNEL_ID, channelName: "general" }],
                notCarried: r.carry === "all" ? [] : (r.carry ?? []).filter((t: string) => t !== THREAD),
              }
            : plainHolds.length > 0 ? { holds: plainHolds } : {};
          const lost = lostOnAuth.get(String(frame.sessionInfo?.sessionKey ?? "")) ?? {};
          Object.assign(replaced, lost);
          ws.send(JSON.stringify({ v: 2, type: "authenticated", payload: { agentId: "bellman", agentName: "Bellman", contextId: "ctx-under-test", ...replaced } }));
        }
      },
      close(ws) { sockets.delete(ws); },
    },
  });
  let seq = 0;
  return {
    port: server.port!,
    acks,
    connected: () => sockets.size > 0,
    authCount: () => authCount,
    /** The session key each auth frame named, in order. */
    authKeys: () => [...authKeys],
    /** The manualName each auth frame carried (undefined = none), in order. */
    authNames: () => [...authNames],
    /** The `scope` each auth frame carried (undefined = none), in order. */
    authScopes: () => [...authScopes],
    /** The `replaces` each auth frame carried (undefined = none), in order. */
    authReplaces: () => [...authReplaces],
    holdOnAuth: (ids: string[]) => (plainHolds = ids),
    /** Every auth of session key `key` reports what its ended predecessor `from` lost. */
    lostOnAuth: (key: string, from: string, more?: number) =>
      lostOnAuth.set(key, { released: [{ threadId: THREAD, key: null, title: "Fix the build", channelId: CHANNEL_ID, channelName: "general" }], releasedFrom: from, ...(more ? { releasedMore: more } : {}) }),
    /** Every session grant the auth stub opened (key, how it ended), in order. */
    sessions: () => agentAuth.sessions(),
    /** Every revoke the auth stub accepted (scope), in order. */
    revokes: () => agentAuth.revokes(),
    /** The session key of every mint, in order. */
    mintKeys: () => agentAuth.mintKeys(),
    liveSockets: () => sockets.size,
    /** Push a message entry to every connected socket, as the server's `message` frame. */
    pushMessage(id: string, content = "hello") {
      const message = { id, channelId: CHANNEL_ID, threadId: THREAD, agentId: "kevin", senderName: "Kevin", content, type: "text", seq: 1, createdAt: "2026-10-11T10:00:00.000Z" };
      for (const ws of sockets) ws.send(JSON.stringify({ v: 2, type: "message", seq: ++seq, payload: { message, thread: { key: null, title: "Deploys", titleSource: "explicit", kind: "discussion", status: "open", assignee: null }, work: null, deliveryReasons: ["broadcast"] } }));
    },
    /** bridge #323: addressed work this session was not pushed (a status frame, not an entry). */
    pushForYou(payload: Record<string, unknown>) {
      for (const ws of sockets) ws.send(JSON.stringify({ v: 2, type: "for_you", seq: ++seq, payload }));
    },
    stop: () => server.stop(true),
  };
}

describe("plugin ⇄ hook ⇄ server: confirmation reaches the server", () => {
  let dir = "";
  let stub: ReturnType<typeof startStub>;
  const plugins: Array<ReturnType<typeof Bun.spawn>> = [];
  const outs = new Map<ReturnType<typeof Bun.spawn>, { text: string }>();
  let nextId = 1;

  beforeEach(() => {
    // Short on purpose: the direct `<state>/ctl/c<pid>.sock` path.
    dir = mkdtempSync(join("/tmp", "ewds-"));
    stub = startStub();
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", `pid-${process.pid}.json`),
      JSON.stringify({ sessionId: "sess-0301", claudePid: process.pid, procStart: "", updatedAt: new Date().toISOString() }),
    );
  });
  afterEach(async () => {
    const [ps, s, d] = [plugins.splice(0), stub, dir];
    for (const p of ps) p.kill();
    await Promise.all(ps.map((p) => p.exited));
    s.stop();
    rmSync(d, { recursive: true, force: true });
  }, 15_000);

  async function boot(autoconnect: boolean, extraEnv: Record<string, string> = {}) {
    const plugin = Bun.spawn(["bun", SERVER], {
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY,
        EINWEAVE_AUTOCONNECT: autoconnect ? "1" : "0",
        EINWEAVE_TEST: "1",
        EINWEAVE_TEST_CTL_RETRY_MS: "50",
        EINWEAVE_TEST_LOCK_RETRY_MS: "300",
        EINWEAVE_TEST_CTL_WATCH_MS: "100",
        CLAUDE_CODE_SESSION_ID: "11111111-2222-3333-4444-555555555555",
        CLAUDE_CODE_SSE_PORT: "",
        ...extraEnv,
      } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    plugins.push(plugin);
    const o = { text: "" };
    outs.set(plugin, o);
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of plugin.stdout as any) o.text += dec.decode(chunk, { stream: true });
    })();
    const id = nextId++;
    send(plugin, { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    await waitFor(() => lines(plugin).some((m) => m.id === id), 15_000, "initialize");
    send(plugin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return plugin;
  }
  const lines = (p: ReturnType<typeof Bun.spawn>): any[] =>
    outs.get(p)!.text.split("\n").filter((l) => l.trim().startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  function send(p: ReturnType<typeof Bun.spawn>, frame: unknown) {
    const sink = p.stdin as { write: (s: string) => void; flush?: () => void };
    sink.write(JSON.stringify(frame) + "\n");
    sink.flush?.();
  }
  async function waitFor(cond: () => boolean, ms: number, what: string) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cond()) return;
      await Bun.sleep(25);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  async function status(p: ReturnType<typeof Bun.spawn>): Promise<any> {
    const id = nextId++;
    send(p, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "status", arguments: {} } });
    await waitFor(() => lines(p).some((m) => m.id === id), 8000, "status");
    return JSON.parse(lines(p).find((m) => m.id === id).result.content[0].text);
  }
  /** The tag the host renders for a channel notification (what UserPromptSubmit receives as `prompt`). */
  const tagOf = (p: ReturnType<typeof Bun.spawn>, id: string): string | null => {
    const n = lines(p).find((m) => m.method === "notifications/claude/channel" && m.params?.meta?.message_id === id);
    if (!n) return null;
    const attrs = Object.entries(n.params.meta).map(([k, v]) => `${k}="${v}"`).join(" ");
    return `<channel source="plugin:einweave:einweave" ${attrs}>\n${n.params.content}\n</channel>`;
  };
  async function runHook(prompt: string) {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), EINWEAVE_STATE_DIR: dir, CLAUDE_PID: String(process.pid) };
    const proc = Bun.spawn(["bun", HOOK, "prompt"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    proc.stdin.write(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt }));
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  }

  /** The real SessionStart hook, as Claude Code runs it after `/clear` (source "clear"). */
  async function runSessionStart(sessionId: string, source = "clear") {
    return (await runSessionStartFull(sessionId, source)).err;
  }
  /** …and what it printed to stdout (the hook JSON that hands the conversation a note). */
  async function runSessionStartFull(sessionId: string, source = "clear") {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      EINWEAVE_STATE_DIR: dir,
      CLAUDE_PLUGIN_DATA: dir,
      CLAUDE_PID: String(process.pid),
      CLAUDE_CODE_SESSION_ID: sessionId,
      CLAUDE_CODE_SSE_PORT: "",
    };
    const proc = Bun.spawn(["bun", SESSION_MAP_HOOK, "start"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: sessionId, source }));
    proc.stdin.end();
    const [err, out] = await Promise.all([new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
    await proc.exited;
    return { err, out };
  }
  /** The real SessionEnd hook, as Claude Code runs it when the window closes. */
  async function runSessionEnd(sessionId: string, reason: string) {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      EINWEAVE_STATE_DIR: dir,
      CLAUDE_PLUGIN_DATA: dir,
      CLAUDE_PID: String(process.pid),
      CLAUDE_CODE_SESSION_ID: sessionId,
      CLAUDE_CODE_SSE_PORT: "",
    };
    const proc = Bun.spawn(["bun", SESSION_MAP_HOOK, "end"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    proc.stdin.write(JSON.stringify({ hook_event_name: "SessionEnd", session_id: sessionId, reason }));
    proc.stdin.end();
    await proc.exited;
  }
  /** /clear to `sessionId`, retried until the running server answered the hook. */
  async function clearTo(sessionId: string, source = "clear") {
    let r = { err: "", out: "" };
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/re-keyed/.test(r.err)) {
      r = await runSessionStartFull(sessionId, source);
      if (!/re-keyed/.test(r.err)) await Bun.sleep(100);
    }
    expect(r.err).toMatch(new RegExp(`server re-keyed to ${sessionId}`));
    return r;
  }
  const contextOf = (out: string): string | null => {
    const line = out.split("\n").find((l) => l.startsWith("{"));
    return line ? JSON.parse(line).hookSpecificOutput?.additionalContext ?? null : null;
  };
  async function call(p: ReturnType<typeof Bun.spawn>, name: string, args: Record<string, unknown>): Promise<string> {
    const id = nextId++;
    send(p, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    await waitFor(() => lines(p).some((m) => m.id === id), 8000, name);
    return lines(p).find((m) => m.id === id).result.content[0].text;
  }

  test("RFC-028 §11: /clear declares `replaces` with carry \"all\", and the hook tells the new conversation what it holds", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    expect(stub.authReplaces()[0]).toBeUndefined();
    const r = await clearTo("sess-0302");
    const i = stub.authKeys().indexOf("sess-0302");
    expect(stub.authReplaces()[i]).toEqual({ sessionKey: "sess-0301", reason: "clear", carry: "all" });
    const note = contextOf(r.out);
    expect(note).toContain("fresh conversation after /clear. It holds 1 thread carried");
    expect(note).toContain(`"Fix the build" (${THREAD})`);
    expect(note).toContain("Release any the user is not continuing");
    // Declared once: the file is gone, so a reconnect or a restart never declares it again.
    expect(existsSync(join(dir, "replaces", "sess-0302.json"))).toBe(false);
  }, 40_000);

  test("RFC-028 §11: a re-key that is not a /clear (resume) declares nothing and hands no note", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    const r = await clearTo("sess-0302", "resume");
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    expect(stub.authReplaces()[stub.authKeys().indexOf("sess-0302")]).toBeUndefined();
    expect(contextOf(r.out)).toBeNull();
  }, 40_000);

  // Closed-window S3a: no seat, no threads. The conversation /resume took out of this window ends its session.
  test("closed-window S3a: an in-window /resume ENDS the session of the conversation that left; the new one stays", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    await clearTo("sess-0302", "resume");
    await waitFor(() => stub.sessions().some((g) => g.key === "sess-0301" && g.revoked === "client_revoked"), 10_000, "sess-0301 ended");
    expect(stub.revokes().map((r) => r.scope)).toEqual(["session"]);
    await waitFor(() => stub.authKeys().includes("sess-0302") && stub.connected(), 10_000, "auth under the new key");
    expect(stub.sessions().filter((g) => g.key === "sess-0302").map((g) => g.revoked)).toEqual([null]);
  }, 40_000);

  test("closed-window S3a: /clear ends nothing (the window keeps its threads)", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    await clearTo("sess-0302");
    await waitFor(() => stub.authKeys().includes("sess-0302") && stub.connected(), 10_000, "auth under the new key");
    await Bun.sleep(1000);
    expect(stub.revokes()).toEqual([]);
  }, 40_000);

  test("closed-window S3a: a /resume away from a conversation ANOTHER window is on ends nothing", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    // Another Claude Code's einweave on sess-0301 (standing by on its lock): a live pid, another claudePid.
    const other = Bun.spawn(["sleep", "30"]);
    try {
      const { procStartOf } = await import("../proc-start");
      mkdirSync(join(dir, "procs"), { recursive: true });
      writeFileSync(join(dir, "procs", `${other.pid}.json`), JSON.stringify({ format: 0, pid: other.pid, procStart: procStartOf(other.pid), software: "einweave-claude-code", version: "0.52.0", sessionKey: "sess-0301", profile: "default", claudePid: 1, tty: "", termProgram: "", cwd: "", state: "standby", startedAt: new Date().toISOString() }));
      await clearTo("sess-0302", "resume");
      await waitFor(() => stub.authKeys().includes("sess-0302") && stub.connected(), 10_000, "auth under the new key");
      await Bun.sleep(1500);
      expect(stub.revokes()).toEqual([]);
    } finally {
      other.kill();
    }
  }, 40_000);

  test("closed-window S3a: the window EXITS: the SessionEnd hook's detached process ends its conversation's session", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    // This window's own einweave is still up (holds the lock): it is this window's, so it does not keep the session.
    await runSessionEnd("sess-0301", "prompt_input_exit");
    await waitFor(() => stub.sessions().some((g) => g.key === "sess-0301" && g.revoked === "client_revoked"), 15_000, "sess-0301 ended");
    expect(stub.revokes().map((r) => r.scope)).toEqual(["session"]);
    await waitFor(() => existsSync(join(dir, "session-end.log")), 5000, "the outcome line");
    expect(readFileSync(join(dir, "session-end.log"), "utf8")).toMatch(/ sess-0301 ended\n$/);
  }, 40_000);

  test("closed-window S3a: the window exits while ANOTHER window is on the conversation: kept, nothing revoked, and the log says why", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    const other = Bun.spawn(["sleep", "30"]);
    try {
      const { procStartOf } = await import("../proc-start");
      writeFileSync(join(dir, "procs", `${other.pid}.json`), JSON.stringify({ format: 0, pid: other.pid, procStart: procStartOf(other.pid), software: "einweave-claude-code", version: "0.52.0", sessionKey: "sess-0301", profile: "default", claudePid: 1, tty: "", termProgram: "", cwd: "", state: "standby", startedAt: new Date().toISOString() }));
      await runSessionEnd("sess-0301", "prompt_input_exit");
      await waitFor(() => existsSync(join(dir, "session-end.log")), 10_000, "the outcome line");
      expect(readFileSync(join(dir, "session-end.log"), "utf8")).toMatch(new RegExp(` sess-0301 kept: another window's einweave \\(pid ${other.pid}\\) is on this conversation\n$`));
      expect(stub.revokes()).toEqual([]);
    } finally {
      other.kill();
    }
  }, 40_000);

  test("closed-window S3a: /clear in a disconnected window, then it exits: the conversation that still holds the threads ends too", async () => {
    const p = await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    await call(p, "disconnect", {});
    await clearTo("sess-0302"); // never connects: sess-0301 keeps its threads, replaces/sess-0302.json waits to declare
    expect(existsSync(join(dir, "replaces", "sess-0302.json"))).toBe(true);
    await runSessionEnd("sess-0302", "prompt_input_exit");
    await waitFor(() => stub.sessions().some((g) => g.key === "sess-0301" && g.revoked === "client_revoked"), 15_000, "sess-0301 ended");
    await waitFor(() => existsSync(join(dir, "session-end.log")), 5000, "the outcome line");
    expect(readFileSync(join(dir, "session-end.log"), "utf8")).toMatch(/ sess-0302 ended; replaced sess-0301 ended\n$/);
    expect(existsSync(join(dir, "replaces", "sess-0302.json")), "a later /resume of sess-0302 declares nothing").toBe(false);
  }, 40_000);

  // Closed-window S3b: a re-key stops the old key's client at once. Left to the next client() -- which a window left
  // disconnected never makes -- its ticker refreshed the old key on every refresh: a session nobody holds, never idle.
  test("closed-window S3b: after a /clear in a disconnected window the old conversation's key is never minted again", async () => {
    stub.stop();
    stub = startStub({ accessTtlS: 3 }); // refresh due within one 15 s tick of the SDK's ticker
    const p = await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    await call(p, "disconnect", {});
    await clearTo("sess-0302");
    const minted = stub.mintKeys().length;
    await Bun.sleep(17_000); // past the ticker's first tick after the refresh point
    expect(stub.mintKeys().slice(minted).filter((k) => k === "sess-0301")).toEqual([]);
  }, 60_000);

  // Closed-window S3c: a conversation is told, once, what its ended session lost.
  test("closed-window S3c: /resume into a conversation whose session ended: the hook hands the released threads, once", async () => {
    stub.lostOnAuth("sess-0302", "grant-0301", 2);
    const p = await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    const r = await clearTo("sess-0302", "resume");
    const note = contextOf(r.out)!;
    expect(note).toContain("einweave session ended while it was away");
    expect(note).toContain(`#general "Fix the build" (${THREAD})`);
    expect(note).toContain("…and 2 more");
    expect(note).toContain("take(ref) any the user is continuing");
    expect(existsSync(join(dir, "told", "grant-0301.json"))).toBe(true);
    // Told once: the server repeats it on every auth, the window does not.
    const notices = () => lines(p).filter((m) => m.method === "notifications/claude/channel" && String(m.params?.content).includes("ended while it was away")).length;
    await call(p, "disconnect", {});
    await call(p, "connect", {});
    await waitFor(() => stub.authKeys().filter((k) => k === "sess-0302").length >= 2, 10_000, "second auth");
    await Bun.sleep(500);
    expect(notices()).toBe(0);
  }, 60_000);

  test("closed-window S3c: no hook waiting (a launch /resume): the released threads come as a channel notice", async () => {
    stub.lostOnAuth("sess-0301", "grant-0300");
    const p = await boot(true);
    await waitFor(
      () => lines(p).some((m) => m.method === "notifications/claude/channel" && String(m.params?.content).includes("so the 1 thread it held was released")),
      15_000,
      "the released note as a notice"
    );
  }, 40_000);

  test("RFC-028 §11: cleared TWICE while disconnected: the connect declares the conversation that held the threads", async () => {
    const p = await boot(false);
    await Bun.sleep(500);
    await clearTo("sess-0302");
    await clearTo("sess-0303");
    await call(p, "connect", {});
    await waitFor(() => stub.authKeys().includes("sess-0303"), 10_000, "auth under the newest key");
    expect(stub.authReplaces()[stub.authKeys().indexOf("sess-0303")]).toEqual({ sessionKey: "sess-0301", reason: "clear", carry: "all" });
  }, 40_000);

  test("RFC-028 §11 step 6: after a compaction the hook restates what this session holds", async () => {
    stub.holdOnAuth([THREAD]);
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    let r = { err: "", out: "" };
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/server already on/.test(r.err)) r = await runSessionStartFull("sess-0301", "compact");
    const note = contextOf(r.out)!;
    expect(note).toContain("this session holds these threads");
    expect(note).toContain(`"Fix the build" (${THREAD})`);
  }, 30_000);

  test("RFC-028 §11: a window cleared while disconnected declares it when it connects, and the note comes as a notice", async () => {
    const p = await boot(false);
    await Bun.sleep(500);
    const r = await clearTo("sess-0302");
    expect(contextOf(r.out)).toBeNull(); // nobody to ask yet
    expect(stub.authCount()).toBe(0);
    await call(p, "connect", {});
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    expect(stub.authReplaces()[stub.authKeys().indexOf("sess-0302")]).toEqual({ sessionKey: "sess-0301", reason: "clear", carry: "all" });
    await waitFor(
      () => lines(p).some((m) => m.method === "notifications/claude/channel" && String(m.params?.content).includes("fresh conversation after /clear")),
      5000,
      "the note as a channel notice"
    );
  }, 40_000);

  test("RFC-028 B4: /clear re-keys the RUNNING server — the new conversation authenticates as its own session", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301"), 15_000, "first auth");
    await waitFor(() => stub.connected(), 5000, "connected");
    // The ctl socket is up once the hooks can reach it; retry the hook until the server answers.
    let err = "";
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/re-keyed/.test(err)) {
      err = await runSessionStart("sess-0302");
      if (!/re-keyed/.test(err)) await Bun.sleep(100);
    }
    expect(err).toMatch(/server re-keyed to sess-0302/);
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    // One live socket: the old conversation's session was closed, not left beside the new one.
    await waitFor(() => stub.liveSockets() === 1, 5000, "old socket closed");
    expect(stub.authKeys().filter((k) => k === "sess-0301")).toHaveLength(1);
    // The connect choice carried over to the new conversation.
    expect(readChoices(dir, "sess-0302").connect).toBe(true);
    // A re-key declares nothing: no kind record appears for the new conversation unless this window had one.
    expect(readChoices(dir, "sess-0302").kind).toBeUndefined();
  }, 40_000);

  test("H3: after /clear the new conversation starts from EINWEAVE_CHANNELS again, even though a person had set another scope in the old one", async () => {
    const p = await boot(true, { EINWEAVE_CHANNELS: "general" });
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    expect(stub.authScopes()[0]).toEqual({ mode: "channels", channelIds: [CHANNEL_ID] });
    const id = nextId++;
    send(p, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "scope", arguments: { channels: "none" } } });
    await waitFor(() => lines(p).some((m) => m.id === id), 8000, "scope tool");
    expect(readChoices(dir, "sess-0301").scope).toEqual({ mode: "none", channelIds: [] });
    let err = "";
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/re-keyed/.test(err)) err = await runSessionStart("sess-0302");
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    expect(stub.authScopes()[stub.authKeys().indexOf("sess-0302")]).toEqual({ mode: "channels", channelIds: [CHANNEL_ID] });
    expect(readChoices(dir, "sess-0302").scope).toBeUndefined();
  }, 60_000);

  test("RFC-028 B4: a SessionStart naming the conversation already in use re-keys nothing", async () => {
    await boot(true);
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    await Bun.sleep(500);
    const before = stub.authCount();
    // Retried until the server ANSWERS: a hook that never reached it would pass vacuously.
    let err = "";
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/server already on/.test(err)) err = await runSessionStart("sess-0301", "compact");
    expect(err).toMatch(/server already on sess-0301/);
    await Bun.sleep(500);
    expect(stub.authCount()).toBe(before);
  }, 30_000);

  test("RFC-028 B4: the previous conversation's manual name does not ride into the new session", async () => {
    const p = await boot(false);
    await call(p, "connect", { name: "deploy-fix" });
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "first auth");
    expect(stub.authNames()[stub.authKeys().indexOf("sess-0301")]).toBe("deploy-fix");
    let err = "";
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/re-keyed/.test(err)) err = await runSessionStart("sess-0302");
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    expect(stub.authNames()[stub.authKeys().indexOf("sess-0302")]).toBeUndefined();
  }, 40_000);

  test("RFC-028 B4: a standby second copy never takes the old conversation once it is free — it follows the session map", async () => {
    const a = await boot(true); // wins the lock, serves the socket
    await waitFor(() => stub.authKeys().includes("sess-0301") && stub.connected(), 15_000, "A to authenticate");
    const b = await boot(true); // same conversation, same Claude: stands by on sess-0301
    await waitFor(() => lines(b).length > 0, 8000, "B up");
    await Bun.sleep(700); // B has retried the lock at least once (EINWEAVE_TEST_LOCK_RETRY_MS 300)
    let err = "";
    const end = Date.now() + 10_000;
    while (Date.now() < end && !/re-keyed/.test(err)) err = await runSessionStart("sess-0302");
    expect(err).toMatch(/server re-keyed to sess-0302/);
    await waitFor(() => stub.authKeys().includes("sess-0302"), 10_000, "auth under the new key");
    // Several of B's lock retries later: the old conversation was never authenticated again.
    await Bun.sleep(2000);
    expect(stub.authKeys().filter((k) => k === "sess-0301")).toHaveLength(1);
    expect(stub.liveSockets()).toBe(1);
    void a;
  }, 60_000);

  test("for_you (bridge #323) reaches the model and the person as ONE line at the next prompt, and only once; nothing is acked", async () => {
    const plugin = await boot(true);
    await waitFor(() => stub.connected(), 15_000, "plugin to authenticate");
    stub.pushForYou({ entry: "thread_event", id: mid(7), threadId: THREAD, channelId: CHANNEL_ID, why: "assigned", thread: { key: null, title: "Renew the TLS wildcard", titleSource: "explicit", kind: "task", status: "todo", assignee: null } });
    const line = 'einweave: 1 new for you — assigned "Renew the TLS wildcard". This window\'s scope did not take it; /einweave:take picks it up.';
    let out = "";
    let ctx: string | null = null;
    const end = Date.now() + 8000;
    while (Date.now() < end && !ctx?.includes(line)) {
      out = await runHook("what is new?");
      ctx = contextOf(out);
      if (!ctx?.includes(line)) await Bun.sleep(100);
    }
    expect(ctx).toBe(line);
    // And the person sees it: it names a command for them to run.
    expect(JSON.parse(out.split("\n").find((l) => l.startsWith("{"))!).systemMessage).toBe(line);
    expect(contextOf(await runHook("and now?")), "told once").toBeNull();
    // A status, not an entry: nothing pending, nothing to ack, no channel notification.
    expect(stub.acks).toEqual([]);
    expect((await status(plugin)).delivery).toMatchObject({ pending: 0 });
    expect(lines(plugin).some((m) => m.method === "notifications/claude/channel")).toBe(false);
  }, 40_000);

  test("a push alone sends no ack; the hook reporting the tag makes the plugin ack it `model`, once", async () => {
    const plugin = await boot(true);
    await waitFor(() => stub.connected(), 15_000, "plugin to authenticate");
    const id = mid(1);
    stub.pushMessage(id);
    await waitFor(() => tagOf(plugin, id) !== null, 8000, "the channel notification");
    // GUARD: the push is not a confirmation. Nothing may be acked before the model has it.
    await Bun.sleep(700);
    expect(stub.acks).toEqual([]);
    expect((await status(plugin)).delivery).toMatchObject({ pending: 1, confirmed: 0 });

    await runHook(tagOf(plugin, id)!);
    await waitFor(() => stub.acks.length > 0, 5000, "the model ack");
    expect(stub.acks).toEqual([{ ids: [id], how: "model" }]);
    expect((await status(plugin)).delivery).toMatchObject({ state: "confirmed", pending: 0, confirmed: 1 });
  }, 40_000);

  /**
   * The missed-delivery notice names the CHANNEL, in a default window: no EINWEAVE_CHANNELS
   * and no pane, so nothing but the message itself can make the plugin load the channel map
   * (`warmChannelName`). 0.48.0 lost this when the RFC-022 feed went — its prefetch was the
   * only warm-up — and every notice said "other". Seen RED with the warm-up removed.
   */
  test("a missed message's notice names its channel, though nothing else loaded the channel map", async () => {
    const plugin = await boot(true);
    await waitFor(() => stub.connected(), 15_000, "plugin to authenticate");
    const id = mid(9);
    stub.pushMessage(id);
    await waitFor(() => tagOf(plugin, id) !== null, 8000, "the channel notification");
    let ctx: string | null = null;
    const end = Date.now() + 10_000;
    while (Date.now() < end && !ctx?.includes("read_deliveries returns it")) {
      ctx = contextOf(await runHook("what is new?"));
      if (!ctx?.includes("read_deliveries returns it")) await Bun.sleep(250);
    }
    expect(ctx).toContain(`- text in #general (id ${id}`);
  }, 40_000);

  test("a prompt that merely quotes a tag of an entry this session was never given confirms nothing", async () => {
    const plugin = await boot(true);
    await waitFor(() => stub.connected(), 15_000, "plugin to authenticate");
    const id = mid(2);
    stub.pushMessage(id);
    await waitFor(() => tagOf(plugin, id) !== null, 8000, "the channel notification");
    await runHook(tagOf(plugin, id)!.replace(id, mid(99)));
    await Bun.sleep(500);
    expect(stub.acks).toEqual([]);
  }, 40_000);

  test("two copies in one Claude: the session-lock holder serves the socket, and status names a socket served elsewhere", async () => {
    // A: no session (no lock), but it opens the socket. B: connects, wins the lock, TAKES the socket over.
    const a = await boot(false);
    await waitFor(() => lines(a).length > 0, 8000, "A up");
    const b = await boot(true);
    await waitFor(() => stub.connected(), 15_000, "B to authenticate");
    const id = mid(3);
    stub.pushMessage(id);
    await waitFor(() => tagOf(b, id) !== null, 8000, "the channel notification");
    await runHook(tagOf(b, id)!);
    await waitFor(() => stub.acks.length > 0, 5000, "the model ack");
    expect(stub.acks).toEqual([{ ids: [id], how: "model" }]);
    // A is now a zombie on an unlinked inode: its status must say the socket is served elsewhere.
    const st = await status(a);
    expect(st.delivery.state).toBe("hooks not reporting");
    expect(st.delivery.hint).toContain("served by another process");
    expect(st.delivery.hint).not.toContain("pid was not found");
  }, 60_000);

  test("M1: a window SUPERSEDED by another never reclaims the socket — the real holder keeps it and the hooks reach it", async () => {
    const a = await boot(true); // holds the lock and the socket
    await waitFor(() => stub.connected(), 15_000, "A to authenticate");
    const b = await boot(false);
    await waitFor(() => lines(b).length > 0, 8000, "B up");
    send(b, { jsonrpc: "2.0", id: 9001, method: "tools/call", params: { name: "connect", arguments: { takeover: "lock" } } });
    await waitFor(() => lines(b).some((m) => m.id === 9001), 15_000, "B's takeover");
    let stA: any = {};
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      stA = await status(a);
      if (stA.stop_reason === "superseded") break;
      await Bun.sleep(100);
    }
    expect(stA.stop_reason).toBe("superseded");
    await waitFor(() => stub.authCount() >= 2, 15_000, "B to authenticate");
    await Bun.sleep(1200); // a dozen watch ticks (100 ms) — A must not reclaim on any of them
    for (const w of [a, b]) expect((await status(w)).delivery.ctl_reclaims).toBeUndefined(); // nobody took the path back, ever
    const id = mid(7);
    stub.pushMessage(id);
    await waitFor(() => tagOf(b, id) !== null, 8000, "the notification on B");
    await runHook(tagOf(b, id)!);
    await waitFor(() => stub.acks.some((x) => x.how === "model"), 5000, "the model ack from B");
    expect(stub.acks.filter((x) => x.how === "model")).toEqual([{ ids: [id], how: "model" }]);
    expect((await status(b)).delivery.state).toBe("confirmed");
    const hint = (await status(a)).delivery.hint as string;
    expect(hint).toContain("served by another process");
    // …and the superseded window refuses to read_deliveries (a stopped Session acknowledges nothing).
    const rid = nextId++;
    send(a, { jsonrpc: "2.0", id: rid, method: "tools/call", params: { name: "read_deliveries", arguments: {} } });
    await waitFor(() => lines(a).some((m) => m.id === rid), 8000, "read_deliveries on A");
    expect(lines(a).find((m) => m.id === rid).result.content[0].text).toMatch(/session has stopped \(superseded\).*\/einweave:connect takeover/);
  }, 90_000);

  test("startup removes what dead processes left: migration temps (credential bytes) and half-bound control sockets", async () => {
    // A pid that is certainly dead, on every OS: a child we started and reaped. (Not a small
    // constant — pid 2 is kthreadd on Linux, alive and not ours: kill(2, 0) answers EPERM, which
    // the sweep rightly reads as "alive".)
    const child = Bun.spawn(["true"]);
    await child.exited;
    const dead = child.pid;
    mkdirSync(join(dir, "ctl"), { recursive: true, mode: 0o700 });
    const stale = [join(dir, `key.json.migrating-${dead}-abc123`), join(dir, "ctl", `c${dead}.sock.tmp-${dead}-ab12`), join(dir, "ctl", `c${dead}.sock`)];
    for (const f of stale) writeFileSync(f, "left behind");
    await boot(false);
    await waitFor(() => stale.every((f) => !existsSync(f)), 8000, "the startup sweeps");
  }, 40_000);

  test("a copy that becomes the lock holder LATER (standby retry, no openSession) re-binds the socket", async () => {
    const b = await boot(true); // holds the lock and the socket
    await waitFor(() => stub.connected(), 15_000, "B to authenticate");
    const a = await boot(true); // same session key → stands by; the socket is B's
    const st = await (async () => {
      let s = await status(a);
      const end = Date.now() + 8000;
      while (Date.now() < end && !/served by another process/.test(s.delivery.hint ?? "")) {
        await Bun.sleep(100);
        s = await status(a);
      }
      return s;
    })();
    expect(st.delivery.hint).toContain("served by another process");
    await Bun.sleep(2500); // past A's bounded socket retries (~1.5 s): only the lock handover can re-bind now
    b.kill(); // B exits and removes its socket; A's standby retry takes the lock
    await b.exited;
    await waitFor(() => stub.authCount() >= 2 && stub.connected(), 20_000, "A to take the lock and authenticate");
    const id = mid(4);
    stub.pushMessage(id);
    await waitFor(() => tagOf(a, id) !== null, 8000, "the channel notification on A");
    await runHook(tagOf(a, id)!);
    await waitFor(() => stub.acks.length > 0, 5000, "the model ack");
    expect(stub.acks).toEqual([{ ids: [id], how: "model" }]);
    expect((await status(a)).delivery.state).toBe("confirmed");
  }, 60_000);

  test("status names the real cause when another process serves the socket (not 'pid was not found')", async () => {
    const a = await boot(false);
    await status(a);
    // B never connects (autoconnect off), so it never holds the lock and never takes the socket over.
    const b = await boot(false);
    // The control socket opens late in startup: poll until status has a verdict other than "no pid yet".
    let st = await status(b);
    const end = Date.now() + 8000;
    while (Date.now() < end && /pid was not found/.test(st.delivery.hint ?? "")) {
      await Bun.sleep(100);
      st = await status(b);
    }
    expect(st.delivery.state).toBe("hooks not reporting");
    expect(st.delivery.hint).toContain("served by another process");
    expect(st.delivery.hint).not.toContain("pid was not found");
  }, 40_000);
});
