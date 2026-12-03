/**
 * The REPLY WIRE — pinned for the first time (RFC-012 slice 5.2).
 *
 * Before this file NOTHING invoked the `reply` tool, so the outbound send wire
 * was entirely unguarded: a build could POST a reply anywhere and every suite
 * stayed green. That is exactly the gap that let the thread flip be a one-line
 * change with no test to break.
 *
 * The seam is the same as delivery-reasons / read-messages-cursor: the REAL
 * plugin, driven over stdio, against a stub HTTP+WS server that RECORDS the
 * outbound POSTs. That pins the plugin to the WIRE CONTRACT, not to a server
 * build.
 *
 * The contract (server side = bridge repo `packages/api/src/routes/threads.ts`,
 * `POST /:id/messages`):
 *   - a REPLY (thread_id given) → `POST /api/threads/<threadId>/messages`,
 *     body carries `content` and NEITHER `channelId` NOR `parentId` (the thread
 *     fixes the channel and its root is the parent).
 *   - a ROOT (no thread_id) → `POST /api/messages` with `channelId`, as before.
 *   - a task ROOT may carry an explicit `title` (D8).
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentAuthRoutes } from "./agent-auth-routes";
import { mintAgentToken } from "./agent-auth-stub";

const SERVER = join(import.meta.dir, "..", "server.ts");
// A well-formed key (server format + CRC) — the strict core refuses anything else.
const ENROLMENT_KEY = mintAgentToken("ek");

type Sent = { method: string; path: string; body: Record<string, unknown> };

type Stub = {
  port: number;
  connected: () => boolean;
  /** Every POST to a send route (`/api/messages` or a thread route), in order. */
  sends: Sent[];
  /** What the next sends answer as `hold` (RFC-028). */
  setHold: (h: unknown) => void;
  /** Takes without `confirm` answer 409 holder_online (RFC-028). */
  setHolderOnline: (on: boolean) => void;
  stop: () => void;
};

/**
 * Minimal Bridge that RECORDS the send wire. It answers both send routes with a
 * plausible `{ id }` so the reply handler's post-send bookkeeping runs, and
 * upgrades /ws so the plugin authenticates and will dispatch tool calls.
 */
function startStub(): Stub {
  let socket: any = null;
  const state: { hold: unknown; holderOnline: boolean } = { hold: null, holderOnline: false };
  const sends: Sent[] = [];
  const isThreadRoute = (p: string) => /^\/api\/threads\/[^/]+\/messages$/.test(p);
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
      if (url.pathname === "/ws" || req.headers.get("upgrade") === "websocket") {
        if (srv.upgrade(req)) return;
      }
      if (req.method === "POST" && (url.pathname === "/api/messages" || isThreadRoute(url.pathname))) {
        let body: Record<string, unknown> = {};
        try { body = (await req.json()) as Record<string, unknown>; } catch {}
        // A take from an ONLINE holder without `confirm`: the server writes nothing and answers 409 (RFC-028 D3/D8).
        if (state.holderOnline && body.take === true && body.confirm !== true) {
          return Response.json({ error: "holder_online", message: "online", holder: { id: "ctx-sibling", label: "Bellman · #cd34", name: "Bellman", online: true } }, { status: 409 });
        }
        sends.push({ method: req.method, path: url.pathname, body });
        // The reply handler reads result.id (rememberOwnSend / rememberSentMessage) and
        // result.hold (RFC-028: held, or a contribution to a sibling's hold); echo enough to keep it honest.
        return Response.json({ id: `srv-${sends.length}`, ...(state.hold ? { hold: state.hold } : {}) });
      }
      // PR K: `threads.resolveRef` reads the workspace before parsing a non-uuid thread_id.
      if (url.pathname === "/api/me/workspace") {
        return Response.json({ workspaceId: "ws-1", webUrl: "https://app.example", links: { thread: "https://app.example/w/ws-1/c/{channelId}/t/{threadId}", message: "https://app.example/w/ws-1/c/{channelId}/t/{threadId}/m/{messageId}" }, itemPrefix: "EW", itemPrefixAliases: [] });
      }
      // Receipts are decorative here; the handler already tolerates failure.
      if (url.pathname === "/api/messages/receipts") return Response.json({ receipts: {} });
      return new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        let frame: any = {};
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (frame.type === "auth") {
          socket = ws;
          ws.send(JSON.stringify({
            v: 2,
            type: "authenticated",
            payload: { agentId: "jorgen-mac", agentName: "Jörgen (Mac)", contextId: "ctx-under-test" },
          }));
        }
      },
      close() { socket = null; },
    },
  });

  return {
    port: server.port!,
    connected: () => socket !== null,
    sends,
    setHold: (h) => void (state.hold = h),
    setHolderOnline: (on) => void (state.holderOnline = on),
    stop: () => server.stop(true),
  };
}

describe("reply posts a threaded reply to the thread-native route", () => {
  let dir = "";
  let stub: Stub;
  let plugin: ReturnType<typeof Bun.spawn>;
  let out = "";
  let nextId = 1;
  let instructions = "";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "twire-"));
    stub = startStub();
    plugin = Bun.spawn(["bun", SERVER], {
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY, EINWEAVE_AUTOCONNECT: "1",
        CLAUDE_CODE_SESSION_ID: "11111111-2222-3333-4444-555555555555",
        CLAUDE_CODE_SSE_PORT: "",
      } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    out = "";
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of plugin.stdout as any) out += dec.decode(chunk, { stream: true });
    })();

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !stub.connected()) await Bun.sleep(50);
    expect(stub.connected(), "plugin never connected to the stub").toBe(true);

    const initId = nextId++;
    send({ jsonrpc: "2.0", id: initId, method: "initialize", params: {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" },
    }});
    instructions = String((await waitForId(initId)).result?.instructions ?? "");
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  }, 30_000);

  // ⚠️ CAPTURE, then await. If this hook times out (the machine slept mid-run — seen as
  // a 100 s "hook timed out" in a full run), bun starts the NEXT test while this body is
  // still parked on `exited`; reading the describe-level lets after the await would
  // stop THAT test's stub and delete ITS state dir, failing it "never connected". The
  // timeout covers the plugin's own shutdown (≤ 8 s drain + 1 s grace), not bun's 5 s.
  afterEach(async () => {
    const [p, s, d] = [plugin, stub, dir];
    p?.kill();
    await p?.exited;
    s?.stop();
    if (d) rmSync(d, { recursive: true, force: true });
  }, 15_000);

  async function waitForId(id: number, waitMs = 8000): Promise<any> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      for (const line of out.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === id) return msg;
      }
      await Bun.sleep(25);
    }
    throw new Error(`no response to id ${id} within ${waitMs}ms. stdout:\n${out.slice(-2000)}`);
  }

  function send(frame: unknown) {
    const sink = plugin.stdin as { write: (s: string) => void; flush?: () => void };
    sink.write(JSON.stringify(frame) + "\n");
    sink.flush?.();
  }

  async function callTool(name: string, args: Record<string, unknown>, waitMs = 8000) {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const msg = await waitForId(id, waitMs);
    const text = msg.result?.content?.[0]?.text ?? "";
    return { isError: !!msg.result?.isError, text, raw: msg };
  }

  test("a threaded reply hits /api/threads/<id>/messages with no channelId or parentId", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "in the thread", thread_id: "01a1499b-dbc7-7001-a4bb-00000000a0bc" });
    expect(r.isError).toBe(false);
    expect(stub.sends.length).toBe(1);
    const s = stub.sends[0];
    expect(s.path).toBe("/api/threads/01a1499b-dbc7-7001-a4bb-00000000a0bc/messages");
    expect(s.body.content).toBe("in the thread");
    // The thread fixes the channel and its root is the parent — the client names neither.
    expect(s.body).not.toHaveProperty("channelId");
    expect(s.body).not.toHaveProperty("parentId");
  });

  // PR K: a thread_id is a thread id, a link of this workspace or an item key; anything else is refused before a send.
  test("a thread_id that names no thread is refused and nothing is sent", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "hi", thread_id: "a b/c" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('thread_id: "a b/c" is not a thread id');
    expect(stub.sends.length).toBe(0);
  });

  // PR K: the source scan in thread-ref.test.ts guards the handlers; this guards what the MODEL is told, from
  // the live tool list, so a new tool (or a nested param) that names a thread cannot skip the key wording.
  test("every tool parameter that names a thread says it takes a work item key", async () => {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
    const tools: { name: string; inputSchema: any }[] = (await waitForId(id)).result.tools;
    const seen: string[] = [];
    const bad: string[] = [];
    const walk = (schema: any, at: string) => {
      for (const [name, prop] of Object.entries<any>(schema?.properties ?? {})) {
        if (/thread|parent|duplicate/i.test(name) && prop.type === "string") {
          seen.push(`${at}.${name}`);
          if (!String(prop.description ?? "").includes("a work item key")) bad.push(`${at}.${name}`);
        }
        walk(prop, `${at}.${name}`);
        walk(prop.items, `${at}.${name}[]`);
      }
    };
    for (const t of tools) walk(t.inputSchema, t.name);
    expect(seen).toContain("reply.thread_id");
    expect(seen).toContain("add_activity.proposed.duplicate_of");
    expect(bad).toEqual([]);
  });

  test("a whitespace thread_id is refused, never sent as a new root", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "hi", thread_id: "  " });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("thread_id is required");
    expect(stub.sends.length).toBe(0);
  });

  // One code mechanism: code is a Markdown fence, never a message type. What the model is told (instructions, tool
  // description, schema) and what the tool accepts are one list; anything off it is refused before a send.
  test("the model is told code is a fence: no `code` type in the schema, the description or the instructions", async () => {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
    const tools: { name: string; description: string; inputSchema: any }[] = (await waitForId(id)).result.tools;
    const reply = tools.find((t) => t.name === "reply")!;
    expect(reply.inputSchema.properties.type.enum).toEqual(["text", "question", "status", "response"]);
    expect(reply.description).toContain("type (text, question, status, response)");
    expect(reply.description).toContain('```lang title="name"');
    expect(instructions).toContain("Message types: text (default), question, status, response.");
    expect(instructions).toContain('```lang title="name"');
  });

  test("type code is refused with the fence, nothing sent", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "x = 1", type: "code" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('type "code" is gone');
    expect(r.text).toContain('```lang title="name"');
    expect(stub.sends.length).toBe(0);
  });

  test("an unknown type is refused with the list, never sent as text", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "hi", type: "memo" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('type "memo" is not a message type: text, question, status, response.');
    expect(stub.sends.length).toBe(0);
  });

  test("type task keeps its create_item pointer, nothing sent", async () => {
    const r = await callTool("reply", { channel_id: "general", text: "do it", type: "task" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("create_item");
    expect(stub.sends.length).toBe(0);
  });

  test("a root send (no thread_id) stays on /api/messages with channelId", async () => {
    await callTool("reply", { channel_id: "general", text: "a root" });
    expect(stub.sends.length).toBe(1);
    const s = stub.sends[0];
    expect(s.path).toBe("/api/messages");
    expect(s.body.channelId).toBe("general");
    expect(s.body).not.toHaveProperty("parentId");
  });

  test("a root carries the explicit title (D8) on /api/messages", async () => {
    await callTool("reply", { channel_id: "general", text: "do the thing?", type: "question", title: "Do the thing" });
    const s = stub.sends[0];
    expect(s.path).toBe("/api/messages");
    expect(s.body.type).toBe("question");
    expect(s.body.title).toBe("Do the thing");
  });

  test("a threaded reply carries no title even if one is passed (title is root-only)", async () => {
    await callTool("reply", { channel_id: "general", text: "reply", thread_id: "01a1499b-dbc7-7001-a4bb-00000000e1e2", type: "question", title: "ignored" });
    const s = stub.sends[0];
    expect(s.path).toBe("/api/threads/01a1499b-dbc7-7001-a4bb-00000000e1e2/messages");
    expect(s.body).not.toHaveProperty("title");
  });

  // RFC-028 D7: `context_id` and `broadcast` are removed from the wire; the thread's hold is the target.
  test("a reply names no session: no contextId, no broadcast -- and a context_id argument is refused, not silently dropped", async () => {
    const ok = await callTool("reply", { channel_id: "general", text: "hi", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001" });
    expect(ok.isError).toBe(false);
    expect(stub.sends[0]!.body).not.toHaveProperty("contextId");
    expect(stub.sends[0]!.body).not.toHaveProperty("broadcast");
    for (const context_id of ["01992f6e-0000-7000-8000-00000000bbbb", ""]) {
      const bad = await callTool("reply", { channel_id: "general", text: "aimed", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", context_id });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("handover");
    }
    expect(stub.sends.length).toBe(1); // neither aimed send went out
  });

  test("take and confirm ride the thread reply; take without a thread is refused", async () => {
    await callTool("reply", { channel_id: "general", text: "mine now", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", take: true });
    expect(stub.sends[0]!.body).toMatchObject({ take: true });
    expect(stub.sends[0]!.body).not.toHaveProperty("confirm");
    const bad = await callTool("reply", { channel_id: "general", text: "a root", take: true });
    expect(bad.isError).toBe(true);
    expect(stub.sends.length).toBe(1);
    // (confirm is covered with its question below: it is only honoured for the thread the tool asked about)
  });

  test("the result says whether this session holds the thread or only contributed to a sibling's", async () => {
    stub.setHold({ state: "held", holder: { id: "ctx-under-test", label: "me", online: true } });
    expect((await callTool("reply", { channel_id: "general", text: "a", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001" })).text).toContain("this session holds the thread");
    stub.setHold({ state: "contribution", holder: { id: "ctx-sibling", label: "Bellman · #cd34", name: "Bellman", online: true } });
    const online = (await callTool("reply", { channel_id: "general", text: "b", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001" })).text;
    expect(online).toContain('contribution: "Bellman" (online) holds this thread');
    expect(online).toContain("take: true and confirm: true after the person agrees");
    stub.setHold({ state: "contribution", holder: { id: "ctx-sibling", label: "Bellman #cd34", online: false, parked: true } });
    const parked = (await callTool("reply", { channel_id: "general", text: "c", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001" })).text;
    expect(parked).toContain("(offline, parked)");
    expect(parked).not.toContain("confirm: true");
    stub.setHold(null);
    expect((await callTool("reply", { channel_id: "general", text: "d", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001" })).text).not.toContain("holds");
  });

  test("M1: reply take:true against an ONLINE holder asks the same question as the take tool, sends nothing, and binds confirm to that thread", async () => {
    stub.setHolderOnline(true);
    const asked = await callTool("reply", { channel_id: "general", text: "mine", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", take: true });
    expect(asked.isError).toBe(false);
    expect(asked.text).toContain('"Bellman" is online and working on this. Take it anyway?');
    expect(asked.text).toContain("Nothing was sent");
    expect(asked.text).toContain('thread_id "01a1499b-dbc7-7001-a4bb-000000000001"');
    expect(stub.sends.length).toBe(0);
    // A yes about thr-1 is not a yes about thr-2, nor about a reply that does not take.
    for (const args of [
      { thread_id: "01a1499b-dbc7-7001-a4bb-000000000002", take: true, confirm: true },
      { thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", confirm: true },
    ]) {
      const refused = await callTool("reply", { channel_id: "general", text: "x", ...args });
      expect(refused.text).toContain("Nothing was sent");
      expect(stub.sends.length).toBe(0);
    }
    const ok = await callTool("reply", { channel_id: "general", text: "mine", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", take: true, confirm: true });
    expect(ok.isError).toBe(false);
    expect(stub.sends[0]!.body).toMatchObject({ take: true, confirm: true });
    // One yes, one take: the same confirmation does not authorise a second one (the holder may have changed).
    const again = await callTool("reply", { channel_id: "general", text: "mine again", thread_id: "01a1499b-dbc7-7001-a4bb-000000000001", take: true, confirm: true });
    expect(again.text).toContain("Nothing was sent");
    expect(stub.sends.length).toBe(1);
  });
});
