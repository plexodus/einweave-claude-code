/**
 * The manual name's wiring + the `rename_session` tool. RFC-028 D6 / RFC-039: the server stores the
 * manual name (`authenticated.name` with `nameSource: "manual"`); a window sends one only as a change,
 * as `sessionInfo.manualName` (session-settings.ts).
 *
 * server.ts has zero exports and runs `connectUnlessDuplicate()` at the top
 * level, so — like session-name-env.test.ts and
 * session-lock.test.ts — this drives it as a spawned child process rather
 * than importing it.
 *
 * SESSION_KEY here MUST match what resolveSessionKey() actually resolves. Per server.ts's
 * resolveSessionKey(): with no EINWEAVE_SESSION_KEY override and no session-map
 * hook running (EINWEAVE_STATE_DIR/CLAUDE_PLUGIN_DATA point at a throwaway temp
 * dir with no `sessions/` subdirectory, so the ancestry walk always misses),
 * it falls through to CLAUDE_CODE_SESSION_ID (CLAUDE_CODE_SSE_PORT left "" so
 * the SSE-port path is skipped too) — same fixed id session-name-env.test.ts
 * already uses for the same reason.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAgentAuthRoutes } from "./agent-auth-routes";
import { mintAgentToken } from "./agent-auth-stub";

const SERVER = new URL("../server.ts", import.meta.url).pathname;
const SESSION_KEY = "11111111-2222-3333-4444-555555555555";
// A well-formed key (server format + CRC) — the strict core refuses anything else.
const ENROLMENT_KEY = mintAgentToken("ek");

// ── stub Bridge server (WS auth only) ───────────────────────────────────────

function startStub() {
  let authFrame: any = null;
  const agentAuth = createAgentAuthRoutes();
  agentAuth.addEnrolmentKey(ENROLMENT_KEY);
  const server = Bun.serve({
    port: 0,
    // 127.0.0.1, never the wildcard default — see stub-loopback-bind.test.ts.
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const auth = await agentAuth.handle(req);
      if (auth) return auth;
      if (srv.upgrade(req)) return;
      return new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        let frame: any = {};
        try {
          frame = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (frame.type === "auth") {
          authFrame = frame;
          ws.send(
            JSON.stringify({
              v: 2,
              type: "authenticated",
              payload: { agentId: "jorgen-mac", agentName: "Jörgen (Mac)", contextId: "ctx" },
            })
          );
        }
      },
    },
  });
  return { port: server.port!, authFrame: () => authFrame, stop: () => server.stop(true) };
}

async function authFrameWithStore(opts: { envName?: string }): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), "srt-"));
  const stub = startStub();
  const env: Record<string, string> = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: dir,
    EINWEAVE_STATE_DIR: dir,
    EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
    EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY, EINWEAVE_AUTOCONNECT: "1",
    CLAUDE_CODE_SESSION_ID: SESSION_KEY,
    CLAUDE_CODE_SSE_PORT: "",
  };
  if (opts.envName !== undefined) env.EINWEAVE_SESSION_NAME = opts.envName;
  const plugin = Bun.spawn(["bun", SERVER], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !stub.authFrame()) await Bun.sleep(50);
    return stub.authFrame();
  } finally {
    plugin.kill();
    stub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("session name at launch", () => {
  test("EINWEAVE_SESSION_NAME rides the first auth frame, as manualName (never the retired sessionLabel)", async () => {
    const frame = await authFrameWithStore({ envName: "FromEnv" });
    expect(frame?.type).toBe("auth");
    expect(frame?.sessionInfo?.manualName).toBe("FromEnv");
    expect(frame?.sessionInfo).not.toHaveProperty("sessionLabel");
  }, 30_000);

  test("no env name means no manualName (a name from an earlier launch is the server's to keep)", async () => {
    const frame = await authFrameWithStore({});
    expect(frame?.type).toBe("auth");
    expect(frame?.sessionInfo).not.toHaveProperty("manualName");
  }, 30_000);
});

// ── rename_session tool round-trip (best effort — stdio MCP client) ─────────
//
// Uses the SDK's own Client + StdioClientTransport (rather than hand-rolling
// the newline-delimited JSON-RPC framing) to drive `initialize` then
// `tools/call`. The stub server here additionally answers the PUT .../name
// HTTP request the tool is expected to make.

/** Answers like the einweave server (RFC-039 contract): the manual name lives on the grant; `authenticated` says it. */
function startNameStub(opts: { storedName?: string | null } = {}) {
  let stored: string | null = opts.storedName ?? null;
  /** What `authenticated` and the route say: the manual name, else a derived one. */
  const said = () => (stored ? { name: stored, nameSource: "manual" } : { name: "bridge · main", nameSource: "derived" });
  let putSeen: { path: string; body: any; contextHeader: string | null } | null = null;
  // Every auth frame received, in order — a reconnect sends a SECOND one, and
  // the regression test below is specifically about what that second frame
  // carries. A single `authFrame` (last-write-wins) would not distinguish
  // "never reconnected" from "reconnected and sent the same thing twice".
  const authFrames: any[] = [];
  /** Every `session_details` frame received, in order. */
  const detailFrames: any[] = [];
  // The current connection's server-side socket, captured off the first
  // frame we see on it — WS auth is always the first message. Lets a test
  // force a reconnect deterministically by closing the transport out from
  // under the client, rather than waiting on the 90s liveness timeout.
  let liveWs: any = null;
  const agentAuth = createAgentAuthRoutes();
  agentAuth.addEnrolmentKey(ENROLMENT_KEY);
  const server = Bun.serve({
    port: 0,
    // 127.0.0.1, never the wildcard default — see stub-loopback-bind.test.ts.
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const auth = await agentAuth.handle(req);
      if (auth) return auth;
      const url = new URL(req.url);
      if (req.method === "PUT" && /^\/api\/agents\/[^/]+\/contexts\/[^/]+\/name$/.test(url.pathname)) {
        let body: any = {};
        try {
          body = await req.json();
        } catch {}
        putSeen = { path: url.pathname, body, contextHeader: req.headers.get("x-bridge-context") };
        stored = typeof body.name === "string" ? body.name.trim() || null : null;
        // The real route's answer: the resolved name and its source.
        return new Response(JSON.stringify(said()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (srv.upgrade(req)) return;
      return new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        liveWs = ws;
        let frame: any = {};
        try {
          frame = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (frame.type === "session_details") detailFrames.push(frame);
        if (frame.type === "auth") {
          authFrames.push(frame);
          const m = frame.sessionInfo?.manualName;
          if (m !== undefined) stored = typeof m === "string" ? m.trim() || null : null;
          ws.send(
            JSON.stringify({
              v: 2,
              type: "authenticated",
              payload: {
                agentId: "jorgen-mac",
                agentName: "Jörgen (Mac)",
                contextId: "ctx",
                ...said(),
              },
            })
          );
        }
      },
    },
  });
  return {
    port: server.port!,
    putSeen: () => putSeen,
    authFrames: () => authFrames,
    detailFrames: () => detailFrames,
    closeLiveSocket: () => {
      try {
        liveWs?.close();
      } catch {}
    },
    stop: () => server.stop(true),
  };
}

describe("rename_session tool (best effort — stdio round trip)", () => {
  test("PUTs the name route and reports the stored name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "srt-tool-"));
    const stub = startNameStub();
    const transport = new StdioClientTransport({
      command: "bun",
      args: [SERVER],
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY, EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: SESSION_KEY,
        CLAUDE_CODE_SSE_PORT: "",
      } as Record<string, string>,
    });
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    try {
      await client.connect(transport);

      // WS auth (and therefore agentId/myContextId) settles independently of
      // the stdio handshake, and the tool requires it — retry rather than
      // guessing a fixed delay.
      const deadline = Date.now() + 15_000;
      let lastErrText = "";
      let result: any = null;
      while (Date.now() < deadline) {
        result = await client.callTool({ name: "rename_session", arguments: { name: "Reviewer" } });
        const text = Array.isArray(result?.content) ? (result.content[0]?.text ?? "") : "";
        if (!result?.isError) break;
        lastErrText = text;
        if (!/not yet authenticated/.test(text)) break;
        await Bun.sleep(200);
      }

      expect(result?.isError, `expected success, got: ${lastErrText}`).not.toBe(true);
      const text = result.content[0].text as string;
      expect(text).toBe('Session renamed to "Reviewer".');

      const seen = stub.putSeen();
      expect(seen?.path).toBe("/api/agents/jorgen-mac/contexts/ctx/name");
      expect(seen?.body).toEqual({ name: "Reviewer" });
      // RFC-027 D2: no session header — the access token names the grant; the path carries its id.
      expect(seen?.contextHeader).toBeNull();
    } finally {
      await client.close().catch(() => {});
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// RFC-028 D6: the manual name lives on the grant. Two windows on one session key: B renames,
// A takes the session back -- A's frame must not carry A's old name, or it undoes B's rename.
describe("the server stores the manual name: a window sends one only as a change", () => {
  async function withPlugin(
    stub: ReturnType<typeof startNameStub>,
    env: Record<string, string>,
    body: (client: Client) => Promise<void>
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "srt-stores-"));
    const transport = new StdioClientTransport({
      command: "bun",
      args: [SERVER],
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY, EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: SESSION_KEY,
        CLAUDE_CODE_SSE_PORT: "",
        ...env,
      } as Record<string, string>,
    });
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    try {
      await client.connect(transport);
      await body(client);
    } finally {
      await client.close().catch(() => {});
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function frames(stub: ReturnType<typeof startNameStub>, n: number): Promise<any[]> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && stub.authFrames().length < n) await Bun.sleep(50);
    expect(stub.authFrames().length, `expected ${n} auth frame(s)`).toBeGreaterThanOrEqual(n);
    return stub.authFrames();
  }

  async function status(client: Client): Promise<any> {
    const r: any = await client.callTool({ name: "status", arguments: { local: true } });
    return JSON.parse(r.content[0].text);
  }
  const shownManual = async (client: Client): Promise<string | null> => (await status(client)).manualName;

  test("a window that did not rename adopts the stored manual name and never sends its own", async () => {
    const stub = startNameStub({ storedName: "renamed-in-b" });
    await withPlugin(stub, {}, async (client) => {
      const [first] = await frames(stub, 1);
      expect(first.sessionInfo).not.toHaveProperty("manualName");
      const until = Date.now() + 10_000;
      while (Date.now() < until && (await shownManual(client)) !== "renamed-in-b") await Bun.sleep(50);
      expect(await shownManual(client)).toBe("renamed-in-b");
      stub.closeLiveSocket();
      const all = await frames(stub, 2);
      expect(all[1].sessionInfo, "a reconnect must not undo a rename made in another window").not.toHaveProperty("manualName");
    });
  }, 40_000);

  test("the launch name rides the first frame only", async () => {
    const stub = startNameStub();
    await withPlugin(stub, { EINWEAVE_SESSION_NAME: "FromEnv" }, async (client) => {
      const [first] = await frames(stub, 1);
      expect(first.sessionInfo?.manualName).toBe("FromEnv");
      const until = Date.now() + 10_000;
      while (Date.now() < until && (await status(client)).websocket !== "connected") await Bun.sleep(50);
      stub.closeLiveSocket();
      const all = await frames(stub, 2);
      expect(all[1].sessionInfo).not.toHaveProperty("manualName");
      expect(await shownManual(client)).toBe("FromEnv");
    });
  }, 40_000);

  test("connect with a name on a connected window renames through the route: no later frame carries it", async () => {
    const stub = startNameStub({ storedName: "old" });
    await withPlugin(stub, {}, async (client) => {
      await frames(stub, 1);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && (await shownManual(client)) !== "old") await Bun.sleep(50);
      const r: any = await client.callTool({ name: "connect", arguments: { name: "x" } });
      expect(r?.isError, r?.content?.[0]?.text).not.toBe(true);
      expect(stub.putSeen()?.body, "the server must have the name, not only this window").toEqual({ name: "x" });
      stub.closeLiveSocket();
      const all = await frames(stub, 2);
      expect(all[1].sessionInfo, "a pending name would undo another window's later rename").not.toHaveProperty("manualName");
      expect(await shownManual(client)).toBe("x");
    });
  }, 40_000);

  test("a rename here is stored by the route: no later frame carries it; a clear sends null", async () => {
    const stub = startNameStub();
    await withPlugin(stub, {}, async (client) => {
      await frames(stub, 1);
      const deadline = Date.now() + 15_000;
      let result: any = null;
      while (Date.now() < deadline) {
        result = await client.callTool({ name: "rename_session", arguments: { name: "Reviewer" } });
        if (!result?.isError || !/not yet authenticated/.test(result.content?.[0]?.text ?? "")) break;
        await Bun.sleep(200);
      }
      expect(result?.isError).not.toBe(true);
      expect(await shownManual(client)).toBe("Reviewer");
      stub.closeLiveSocket();
      const all = await frames(stub, 2);
      expect(all[1].sessionInfo).not.toHaveProperty("manualName");
      expect(await shownManual(client)).toBe("Reviewer");
      const cleared: any = await client.callTool({ name: "rename_session", arguments: { name: "  " } });
      expect(cleared.content[0].text).toBe('Session name cleared (now "bridge · main").');
      expect(stub.putSeen()?.body).toEqual({ name: null });
      expect(await shownManual(client)).toBeNull();
    });
  }, 40_000);
});

// A checkout mid-session (Jörgen 2026-11-05, hand-over picker follow-up): the window re-reads its checkout and sends
// `session_details` when it changed, so the picker and Sessions show the branch it is on now, not the one it started on.
describe("session details follow a checkout mid-session", () => {
  test("a checkout sends session_details once; nothing changed sends nothing; a reconnect's auth frame carries the new branch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "srt-details-"));
    const repo = mkdtempSync(join(tmpdir(), "srt-repo-"));
    const g = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args]);
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    g("init", "-q", "-b", "feat/one");
    g("commit", "-q", "--allow-empty", "-m", "one");
    const stub = startNameStub();
    const transport = new StdioClientTransport({
      command: "bun",
      args: [SERVER],
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY, EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: SESSION_KEY,
        CLAUDE_CODE_SSE_PORT: "",
        CLAUDE_PROJECT_DIR: repo,
        EINWEAVE_TEST: "1", EINWEAVE_TEST_DETAILS_REFRESH_MS: "200",
      } as Record<string, string>,
    });
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    const waitFor = async (ok: () => boolean, what: string) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !ok()) await Bun.sleep(50);
      expect(ok(), what).toBe(true);
    };
    try {
      await client.connect(transport);
      await waitFor(() => stub.authFrames().length >= 1, "first auth frame");
      expect(stub.authFrames()[0].sessionInfo?.branchName).toBe("feat/one");
      // Several refreshes with nothing changed: no frame.
      await Bun.sleep(1_000);
      expect(stub.detailFrames(), "an unchanged checkout sends nothing").toHaveLength(0);
      g("checkout", "-q", "-b", "feat/two");
      await waitFor(() => stub.detailFrames().length >= 1, "a session_details frame after the checkout");
      expect(stub.detailFrames()[0].details).toMatchObject({ branchName: "feat/two" });
      await Bun.sleep(1_000);
      expect(stub.detailFrames(), "sent once, not on every refresh").toHaveLength(1);
      stub.closeLiveSocket();
      await waitFor(() => stub.authFrames().length >= 2, "a reconnect's auth frame");
      expect(stub.authFrames()[1].sessionInfo?.branchName).toBe("feat/two");
      // A new Session (disconnect, connect) collects again: not the branch the window started on.
      await client.callTool({ name: "disconnect", arguments: {} });
      await client.callTool({ name: "connect", arguments: {} });
      await waitFor(() => stub.authFrames().length >= 3, "a new Session's auth frame");
      expect(stub.authFrames()[2].sessionInfo?.branchName).toBe("feat/two");
    } finally {
      await client.close().catch(() => {});
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }, 40_000);
});
