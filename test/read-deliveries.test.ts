/**
 * `read_deliveries`: everything this session's model still owes, all three kinds, cleared by
 * reading — the real plugin over stdio against a stub that models GET /api/deliveries (keyset
 * paging) and the wire frames, plus the real hook for the missed-notice round trip.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentAuthRoutes } from "./agent-auth-routes";
import { mintAgentToken } from "./agent-auth-stub";

const SERVER = join(import.meta.dir, "..", "server.ts");
const HOOK = join(import.meta.dir, "..", "hooks", "delivery.ts");
const ENROLMENT_KEY = mintAgentToken("ek");
const CHANNEL_ID = "0190a000-0000-7000-9000-0000000000c1";
const THREAD = "0190a000-0000-7000-9000-000000000001";
const LINKED = "0190a000-0000-7000-9000-0000000000d1";
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;

type Owed = { kind: "message" | "thread_event" | "action_request"; id: string; reasons: string[]; payload: Record<string, unknown> };
const TALK = { key: null, title: "Deploys", titleSource: "explicit", kind: "discussion", status: "open", assignee: null };
const message = (n: number, content = `hello ${n}`, reasons: string[] = ["channel"]): Owed => ({
  kind: "message",
  id: id(n),
  reasons,
  payload: {
    message: { id: id(n), channelId: CHANNEL_ID, threadId: THREAD, agentId: "kevin", senderName: "Kevin", content, type: "text", seq: n, createdAt: "2026-10-11T10:00:00.000Z" },
    thread: TALK,
    work: null,
    deliveryReasons: reasons,
  },
});
const threadEvent = (n: number): Owed => ({
  kind: "thread_event",
  id: id(n),
  reasons: ["assignee"],
  payload: {
    id: id(n),
    threadId: THREAD,
    channelId: CHANNEL_ID,
    action: "assigned",
    detail: { from: null, to: "bellman", cause: "work" },
    actorId: "0190a000-0000-7000-9000-0000000000a7", // no `names`: never printed
    actorType: "agent",
    occurredAt: "2026-10-11T10:01:00.000Z",
    thread: { key: "EW-7", title: "Fix the login", titleSource: "explicit", kind: "task", status: "todo", assignee: { kind: "agent", id: "bellman", handle: "bellman", name: "Bellman" } },
    work: { text: "task · todo\nassignee: @bellman" },
    names: {},
    threads: {},
    actedForId: null,
    deliveryReasons: ["assignee"],
  },
});
const action = (n: number): Owed => ({
  kind: "action_request",
  id: id(n),
  reasons: ["action"],
  payload: { id: id(n), action: "restart", params: { force: true } },
});

function startStub() {
  const sockets = new Set<any>();
  const acks: { ids: string[]; how: string }[] = [];
  const calls: string[] = [];
  const state = { owed: [] as Owed[], status: 200, delayMs: 0, agentId: "bellman", authDelayMs: 0, channels: [{ id: CHANNEL_ID, name: "general" }] as { id: string; name: string }[], channelsStatus: 200, archived: false, suspendReason: "workspace_archived", mints: 0 };
  const agentAuth = createAgentAuthRoutes();
  agentAuth.addEnrolmentKey(ENROLMENT_KEY);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      // BD-18: while "archived", every session mint is refused the way the server refuses it (the key stays valid).
      if (new URL(req.url).pathname === "/api/agent-auth/token" && /client_credentials/.test(await req.clone().text())) {
        state.mints++;
        if (state.archived) return Response.json({ error: "invalid_client", error_description: state.suspendReason }, { status: 401, headers: { "retry-after": "2" } });
      }
      const auth = await agentAuth.handle(req);
      if (auth) return auth;
      const url = new URL(req.url);
      if (url.pathname === "/ws" || req.headers.get("upgrade") === "websocket") {
        if (srv.upgrade(req)) return;
      }
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/api/channels") return state.channelsStatus === 200 ? Response.json({ channels: state.channels }) : new Response("no", { status: state.channelsStatus });
      if (url.pathname === "/api/messages") {
        if (state.delayMs) await Bun.sleep(state.delayMs);
        return Response.json({ messages: state.owed.filter((e) => e.kind === "message").map((e) => (e.payload as any).message) });
      }
      if (url.pathname === "/api/messages/refs") return Response.json({ refs: { [LINKED]: { id: LINKED, threadId: THREAD, channelId: CHANNEL_ID, seq: 9, senderName: "Kevin", senderHandle: "kevin", senderType: "agent", excerpt: "the plan", opensItem: null } } });
      if (/^\/api\/channels\/[^/]+\/read$/.test(url.pathname)) return Response.json({ ok: true, advanced: true, lastReadSeq: 99 });
      if (url.pathname === "/api/deliveries") {
        if (state.delayMs) await Bun.sleep(state.delayMs);
        if (state.status !== 200) return new Response("boom", { status: state.status });
        // Models the server: still-owed entries (not acked `model`), keyset-paged by position.
        const owed = state.owed.filter((e) => !acked.has(e.id));
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const after = url.searchParams.get("after");
        const start = after ? owed.findIndex((e) => e.id === after) + 1 : 0;
        const page = owed.slice(start, start + limit);
        const next = start + limit < owed.length ? page[page.length - 1]!.id : null;
        return Response.json({ entries: page, next });
      }
      return new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        let frame: any = {};
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (frame.type === "ack") {
          acks.push({ ids: frame.ids, how: frame.how });
          if (frame.how === "model") for (const i of frame.ids) acked.add(i);
        }
        if (frame.type === "auth") {
          // BD-18: while paused the token the window kept is refused too — the window mints again (and is refused).
          if (state.archived) return ws.close(4001, "invalid token");
          sockets.add(ws);
          const reply = JSON.stringify({ v: 2, type: "authenticated", payload: { agentId: state.agentId, agentName: state.agentId, handle: "agent-one", contextId: "ctx-under-test" } });
          if (state.authDelayMs) setTimeout(() => ws.send(reply), state.authDelayMs);
          else ws.send(reply);
        }
      },
      close(ws) { sockets.delete(ws); },
    },
  });
  const acked = new Set<string>();
  let seq = 0;
  return {
    port: server.port!,
    acks,
    calls,
    state,
    connected: () => sockets.size > 0,
    dropSockets: (code = 1011, reason = "test drop") => { for (const ws of [...sockets]) ws.close(code, reason); },
    /** The server pushes an owed entry as a live frame. */
    push(e: Owed) {
      for (const ws of sockets) ws.send(JSON.stringify({ v: 2, type: e.kind, seq: ++seq, payload: e.payload }));
    },
    stop: () => server.stop(true),
  };
}

describe("read_deliveries", () => {
  let dir = "";
  let stub: ReturnType<typeof startStub>;
  let plugin: ReturnType<typeof Bun.spawn> | null = null;
  const spawned: Array<ReturnType<typeof Bun.spawn>> = [];
  let out = { text: "" };
  let nextId = 1;

  beforeEach(() => {
    dir = mkdtempSync(join("/tmp", "ewrd-"));
    stub = startStub();
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", `pid-${process.pid}.json`), JSON.stringify({ sessionId: "sess-rd", claudePid: process.pid, procStart: "", updatedAt: new Date().toISOString() }));
  });
  afterEach(async () => {
    const [ps, s, d] = [spawned.splice(0), stub, dir];
    plugin = null;
    for (const p of ps) p.kill();
    await Promise.all(ps.map((p) => p.exited));
    s.stop();
    rmSync(d, { recursive: true, force: true });
  }, 15_000);

  async function boot(autoconnect = true, extraEnv: Record<string, string> = {}) {
    out = { text: "" };
    const p = Bun.spawn(["bun", SERVER], {
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dir,
        EINWEAVE_STATE_DIR: dir,
        EINWEAVE_API_URL: `http://127.0.0.1:${stub.port}`,
        EINWEAVE_ENROLMENT_KEY: ENROLMENT_KEY,
        EINWEAVE_AUTOCONNECT: autoconnect ? "1" : "0",
        CLAUDE_CODE_SESSION_ID: "11111111-2222-3333-4444-555555555555",
        CLAUDE_CODE_SSE_PORT: "",
        EINWEAVE_TEST: "1",
        EINWEAVE_TEST_LOCK_RETRY_MS: "300",
        ...extraEnv,
      } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    plugin = p;
    spawned.push(p);
    const o = out;
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of p.stdout as any) o.text += dec.decode(chunk, { stream: true });
    })();
    const init = nextId++;
    send({ jsonrpc: "2.0", id: init, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    await waitFor(() => lines().some((m) => m.id === init), 15_000, "initialize");
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    if (autoconnect && !extraEnv.__noWait) await waitFor(() => stub.connected(), 15_000, "authenticate");
  }
  const lines = (): any[] => out.text.split("\n").filter((l) => l.trim().startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  function send(frame: unknown) {
    const sink = plugin!.stdin as { write: (s: string) => void; flush?: () => void };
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
  async function call(name: string, args: Record<string, unknown> = {}) {
    const rid = nextId++;
    send({ jsonrpc: "2.0", id: rid, method: "tools/call", params: { name, arguments: args } });
    await waitFor(() => lines().some((m) => m.id === rid), 10_000, name);
    const m = lines().find((x) => x.id === rid);
    return { isError: !!m.result?.isError, text: m.result?.content?.[0]?.text ?? "" };
  }
  async function hook(prompt: string) {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), EINWEAVE_STATE_DIR: dir, CLAUDE_PID: String(process.pid) };
    const proc = Bun.spawn(["bun", HOOK, "prompt"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    proc.stdin.write(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt }));
    proc.stdin.end();
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    return text ? (JSON.parse(text).hookSpecificOutput.additionalContext as string) : null;
  }
  const acksSettled = async (n: number) => waitFor(() => stub.acks.length >= n, 5000, `${n} ack frame(s)`);

  test("all three kinds come back, rendered like pushes, and are acked `model` — exactly the ones returned", async () => {
    stub.state.owed = [message(1), threadEvent(2), action(3)];
    await boot();
    const r = await call("read_deliveries");
    expect(r.isError).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.count).toBe(3);
    expect(body.next).toBeNull();
    expect(body.entries.map((e: any) => [e.kind, e.id])).toEqual([["message", id(1)], ["thread_event", id(2)], ["action_request", id(3)]]);
    const [m, te, ar] = body.entries;
    expect(m).toMatchObject({ reasons: ["channel"], channel_id: CHANNEL_ID, thread_id: THREAD, redelivery: false });
    expect(m.content.endsWith("wrote, from here to the end:\nhello 1")).toBe(true);
    expect(m.meta).toMatchObject({ sender: "Kevin", type: "text", message_id: id(1) });
    expect(te).toMatchObject({ reasons: ["assignee"], channel_id: CHANNEL_ID, thread_id: THREAD });
    expect(te.content).toContain('Work item EW-7 "Fix the login": assigned to you.');
    // An actor `names` lacks is not named, and no id is ever printed.
    expect(te.content).not.toContain(" By ");
    expect(te.content).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(te.content).toContain("task · todo\nassignee: @bellman");
    expect(te.meta).toMatchObject({ type: "thread_event", action: "assigned", item: "EW-7", kind: "task", status: "todo", assignee: "you" });
    expect(ar).toMatchObject({ content: 'Action requested: restart {"force":true}' });
    await acksSettled(1);
    expect(stub.acks).toEqual([{ ids: [id(1), id(2), id(3)], how: "model" }]);
    // Cleared: a second read owes nothing.
    const again = JSON.parse((await call("read_deliveries")).text);
    expect(again.count).toBe(0);
    expect(again.hint).toContain("Nothing is owed");
  }, 40_000);

  test("a caught-up message is told as a push is: what it answers, what it links to, and whose post it is", async () => {
    const mine = message(1, "see the plan");
    const m = (mine.payload as any).message;
    Object.assign(m, { senderHandle: "agent-one", senderContextId: "another-session", doc: [["p", 0, "see ", ["ref", { m: LINKED }, "the plan"]]] });
    m.replyTo = { id: id(8), threadId: THREAD, seq: 8, senderName: "Agent One", senderHandle: "agent-one", senderType: "agent", excerpt: "Which plan?", opensItem: null };
    stub.state.owed = [mine];
    await boot();
    const [e] = JSON.parse((await call("read_deliveries")).text).entries;
    expect(e.content.split("\n").slice(1)).toEqual([
      `↪ you: "Which plan?" (message ${id(8)})`,
      `↳ links to @kevin: "the plan" (message ${LINKED}, thread ${THREAD})`,
      "another session of yours wrote, from here to the end:",
      "see the plan",
    ]);
  }, 40_000);

  test("paging: `next` is passed through with a literal next call, and only the returned page is acked", async () => {
    stub.state.owed = [message(1), message(2), message(3)];
    await boot();
    const first = JSON.parse((await call("read_deliveries", { limit: 2 })).text);
    expect(first.count).toBe(2);
    expect(first.next).toBe(id(2));
    expect(first.hint).toContain(`read_deliveries(after: "${id(2)}")`);
    await acksSettled(1);
    expect(stub.acks).toEqual([{ ids: [id(1), id(2)], how: "model" }]); // not the third
    const second = JSON.parse((await call("read_deliveries", { limit: 2, after: first.next })).text);
    expect(second.entries.map((e: any) => e.id)).toEqual([id(3)]);
    expect(second.next).toBeNull();
    await acksSettled(2);
    expect(stub.acks[1]).toEqual({ ids: [id(3)], how: "model" });
    const gets = stub.calls.filter((c) => c.startsWith("GET /api/deliveries"));
    expect(gets.at(-1)).toContain(`after=${id(2)}`);
  }, 40_000);

  test("echoes of this session's own sends are not shown; they are acked `dismissed`, and limit is clamped to 200", async () => {
    const own = message(1, "my own words");
    (own.payload.message as any).senderContextId = "ctx-under-test"; // this session's grant
    stub.state.owed = [own, message(2)];
    await boot();
    const body = JSON.parse((await call("read_deliveries", { limit: 999 })).text);
    expect(body.entries.map((e: any) => e.id)).toEqual([id(2)]);
    await acksSettled(2);
    expect(stub.acks).toContainEqual({ ids: [id(1)], how: "dismissed" });
    expect(stub.acks).toContainEqual({ ids: [id(2)], how: "model" });
    expect(stub.calls.find((c) => c.startsWith("GET /api/deliveries"))).toContain("limit=200");
  }, 40_000);

  test("RFC-028 D6: EINWEAVE_CHANNELS no longer filters read_deliveries -- everything the server owes is shown and acked", async () => {
    // The scope is applied by the SERVER (it never sends/owes what the scope excludes), so a plugin-side
    // drop would only hide owed work and leave it owed forever.
    stub.state.owed = [message(1, "broadcast in an 'excluded' channel"), message(2, "for me", ["mention"])];
    await boot(true, { EINWEAVE_CHANNELS: "nowhere" });
    const body = JSON.parse((await call("read_deliveries")).text);
    expect(body.entries.map((e: any) => e.id)).toEqual([id(1), id(2)]);
    expect(body.filtered).toBeUndefined();
    expect(body.unresolved).toBeUndefined();
    await acksSettled(1);
    expect(stub.acks).toEqual([{ ids: [id(1), id(2)], how: "model" }]);
  }, 40_000);

  test("a page over the byte budget: only what is returned is acked, no `next` is offered, and the next call returns the rest", async () => {
    const big = "x".repeat(15_000);
    stub.state.owed = [1, 2, 3, 4, 5].map((n) => message(n, big));
    await boot();
    const first = JSON.parse((await call("read_deliveries")).text);
    expect(first.entries.map((e: any) => e.id)).toEqual([id(1), id(2)]);
    expect(first.truncated).toBe(true);
    expect(first.next).toBeNull(); // the server's cursor would skip the uncut remainder
    expect(first.hint).toContain("WITHOUT");
    await acksSettled(1);
    expect(stub.acks).toEqual([{ ids: [id(1), id(2)], how: "model" }]);
    // The ids ride at the top level once, not again inside meta.
    expect(first.entries[0].channel_id).toBe(CHANNEL_ID);
    expect(first.entries[0].meta.channel_id).toBeUndefined();
    expect(first.entries[0].meta.thread_id).toBeUndefined();
    const second = JSON.parse((await call("read_deliveries")).text); // no `after`
    expect(second.entries.map((e: any) => e.id)).toEqual([id(3), id(4)]);
    const third = JSON.parse((await call("read_deliveries")).text);
    expect(third.entries.map((e: any) => e.id)).toEqual([id(5)]);
    expect(third.truncated).toBeUndefined();
    await acksSettled(3);
    expect(stub.acks.map((a) => a.ids)).toEqual([[id(1), id(2)], [id(3), id(4)], [id(5)]]);
  }, 40_000);

  test("cut short while the server HAS a next page: that cursor is withheld (it would skip the remainder)", async () => {
    const big = "x".repeat(15_000);
    stub.state.owed = [1, 2, 3, 4, 5].map((n) => message(n, big));
    await boot();
    const first = JSON.parse((await call("read_deliveries", { limit: 4 })).text);
    expect(first.entries).toHaveLength(2);
    expect(first.next).toBeNull();
    expect(first.hint).not.toContain("after:");
  }, 40_000);

  test("a single entry bigger than the budget is still returned (and acked)", async () => {
    stub.state.owed = [message(1, "y".repeat(60_000)), message(2)];
    await boot();
    const body = JSON.parse((await call("read_deliveries")).text);
    expect(body.entries.map((e: any) => e.id)).toEqual([id(1)]);
    expect(body.truncated).toBe(true);
    await acksSettled(1);
    expect(stub.acks).toEqual([{ ids: [id(1)], how: "model" }]);
  }, 40_000);

  test("before the FIRST authentication a read refuses too: the Session cannot send acks yet", async () => {
    stub.state.owed = [message(1)];
    stub.state.authDelayMs = 2500;
    await boot(true, { __noWait: "1" });
    await waitFor(() => stub.connected(), 15_000, "the auth frame to arrive");
    const r = await call("read_deliveries");
    expect(r.text).toContain("still connecting");
    expect(stub.calls.filter((c) => c.includes("/api/deliveries"))).toEqual([]);
    expect(stub.acks).toEqual([]);
  }, 40_000);

  test("M2: read_messages works before the first authentication, and its acks are held, then flushed to the same agent", async () => {
    stub.state.owed = [message(1)];
    stub.state.authDelayMs = 2500;
    await boot(true, { __noWait: "1" });
    await waitFor(() => stub.connected(), 15_000, "the auth frame to arrive");
    const msgs = JSON.parse((await call("read_messages", { channel_id: CHANNEL_ID, mark_read: false })).text);
    expect(msgs.messages.map((m: any) => m.id)).toEqual([id(1)]); // reading works, authenticated or not
    expect(stub.acks).toEqual([]); // nothing can be sent yet
    await waitFor(() => stub.acks.length > 0, 10_000, "the held ack to be flushed once authenticated");
    expect(stub.acks).toEqual([{ ids: [id(1)], how: "model" }]); // same agent: delivered
  }, 40_000);

  test("BD-18: an archived workspace — the window says so ONCE (not per retry), stays signed in, and reconnects by itself once restored", async () => {
    stub.state.archived = true;
    await boot(true, { __noWait: "1", EINWEAVE_TEST_BACKOFF_SCALE: "0.02" });
    const notices = () =>
      lines().filter((m) => m.method === "notifications/claude/channel" && /workspace is archived/.test(String(m.params?.content ?? "")));
    await waitFor(() => notices().length > 0, 15_000, "the archived notice");
    expect(String(notices()[0].params.content)).toContain("reconnects by itself once it is restored; /einweave:connect to retry now");
    await waitFor(() => stub.state.mints >= 3, 20_000, "two more refused mints (the window retries on its own)");
    expect(notices().length, "said once per episode, not per retry").toBe(1);
    expect(stub.connected()).toBe(false);
    stub.state.archived = false; // restored
    await waitFor(() => stub.connected(), 20_000, "the reconnect after the restore");
    expect(notices().length).toBe(1);
    // A second archive is a new episode: said again (the authenticate in between ended the first).
    stub.state.archived = true;
    stub.dropSockets(4001, "invalid token"); // the token died with the archive: the window mints again
    await waitFor(() => notices().length === 2, 20_000, "the second episode's notice");
  }, 60_000);

  // BD-18 live check 2026-12-15: an archive closes the socket 4003 "workspace archived" FIRST (the window keeps its
  // token), and the refused mint that names the pause comes a retry later. Both must be ONE notice, and the window
  // must say when it is back — the live window got two notices (the first said "run /einweave:login") and never the second.
  for (const c of [
    { reason: "workspace archived", suspendReason: "workspace_archived", paused: /workspace is archived/, back: /workspace was restored — this window is connected again/ },
    { reason: "deregistered", suspendReason: "agent_suspended", paused: /agent is suspended in einweave/, back: /agent is active again in einweave — this window is connected again/ },
  ]) {
    test(`BD-18: a live socket closed 4003 "${c.reason}" — ONE notice across the close and the refused mints, then one "back" note`, async () => {
      stub.state.suspendReason = c.suspendReason;
      await boot(true, { EINWEAVE_TEST_BACKOFF_SCALE: "0.02" });
      const notices = () => lines().filter((m) => m.method === "notifications/claude/channel").map((m) => String(m.params?.content ?? ""));
      const before = notices().length;
      const mints = stub.state.mints;
      stub.state.archived = true;
      stub.dropSockets(4003, c.reason);
      await waitFor(() => notices().length > before, 15_000, "the paused notice");
      await waitFor(() => stub.state.mints >= mints + 2, 30_000, "two refused mints after the close (their notice is the same episode's)");
      const during = notices().slice(before);
      expect(during, "one notice for the whole pause").toHaveLength(1);
      expect(during[0]).toMatch(c.paused);
      expect(during[0]).not.toMatch(/login|disconnected this session/);
      stub.state.archived = false; // restored / reactivated
      await waitFor(() => stub.connected(), 30_000, "the reconnect after the restore");
      await waitFor(() => notices().length > before + 1, 10_000, "the back note");
      const after = notices().slice(before);
      expect(after).toHaveLength(2);
      expect(after[1]).toMatch(c.back);
    }, 90_000);
  }

  test("M2: read_deliveries refuses while RECONNECTING — it would return the same page forever", async () => {
    stub.state.owed = [message(1)];
    await boot();
    stub.state.authDelayMs = 8000; // the next authentication takes a while
    stub.dropSockets();
    let text = "";
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      text = (await call("read_deliveries")).text;
      if (/reconnecting/.test(text)) break;
      await Bun.sleep(150);
    }
    expect(text).toContain("reconnecting");
    expect(text).toContain("acks can't be sent yet");
    expect(stub.acks).toEqual([]);
  }, 60_000);

  test("a window that STANDS BY refuses: no fetch, no ack", async () => {
    stub.state.owed = [message(1)];
    await boot(); // holds the lock
    await boot(true, { __noWait: "1" }); // the same session key: this one stands by
    const end = Date.now() + 10_000;
    let st: any = {};
    while (Date.now() < end) {
      st = JSON.parse((await call("status")).text);
      if (st.holder) break;
      await Bun.sleep(100);
    }
    expect(st.holder).toBeTruthy();
    const before = stub.calls.filter((c) => c.includes("/api/deliveries")).length;
    const r = await call("read_deliveries");
    expect(r.text).toContain("stands by");
    expect(r.text).toContain("/einweave:connect takeover");
    // The plain HTTP reads still work in a standby window; their acks are HELD (never sent for a session this window does not hold).
    const msgs = JSON.parse((await call("read_messages", { channel_id: CHANNEL_ID, mark_read: false })).text);
    expect(msgs.messages.map((m: any) => m.id)).toEqual([id(1)]);
    await Bun.sleep(600);
    expect(stub.calls.filter((c) => c.includes("/api/deliveries"))).toHaveLength(before);
    expect(stub.acks).toEqual([]);
  }, 60_000);

  test("a Session replaced WHILE read_deliveries is fetching: the read fails (the SDK refuses a stopped session) and nothing is acked", async () => {
    stub.state.owed = [message(1)];
    await boot();
    stub.state.delayMs = 1200;
    const reading = call("read_deliveries");
    await Bun.sleep(300);
    await call("disconnect");
    const r = await reading;
    expect(r.isError).toBe(true);
    await Bun.sleep(500);
    expect(stub.acks).toEqual([]);
  }, 60_000);

  // read_messages is a plain REST read: the Session can be replaced while it is in flight.
  for (const swap of ["a DIFFERENT agent", "the SAME agent"] as const) {
    test(`read_messages with a Session swapped in during the read — ${swap}: ${swap === "the SAME agent" ? "acked through the new Session" : "no ack for what the old agent read"}`, async () => {
      stub.state.owed = [message(1)];
      await boot();
      stub.state.delayMs = 1200;
      const reading = call("read_messages", { channel_id: CHANNEL_ID, mark_read: false });
      await Bun.sleep(300);
      if (swap === "a DIFFERENT agent") stub.state.agentId = "mallory";
      await call("disconnect");
      await call("connect");
      const body = JSON.parse((await reading).text);
      expect(body.messages.map((m: any) => m.id)).toEqual([id(1)]); // the model did get it
      await Bun.sleep(1200);
      const modelAcks = stub.acks.filter((a) => a.how === "model");
      if (swap === "the SAME agent") expect(modelAcks).toEqual([{ ids: [id(1)], how: "model" }]);
      else expect(modelAcks).toEqual([]);
    }, 60_000);
  }

  test("a failure acks nothing: the entries stay owed", async () => {
    stub.state.owed = [message(1), threadEvent(2)];
    await boot();
    stub.state.status = 500;
    const r = await call("read_deliveries");
    expect(r.isError).toBe(true);
    await Bun.sleep(500);
    expect(stub.acks).toEqual([]);
    stub.state.status = 200;
    expect(JSON.parse((await call("read_deliveries")).text).count).toBe(2); // still owed, and now returned
  }, 40_000);

  test("not connected: a clear error and nothing is fetched or acked", async () => {
    stub.state.owed = [message(1)];
    await boot();
    await call("disconnect"); // no live Session any more
    const r = await call("read_deliveries");
    expect(r.text).toMatch(/not connected/i);
    expect(stub.calls.filter((c) => c.includes("/api/deliveries"))).toEqual([]);
    expect(stub.acks).toEqual([]);
  }, 40_000);

  test("a missed thread_event: the notice names read_deliveries, and reading it empties the notice and the count line", async () => {
    await boot();
    const ev = threadEvent(5);
    stub.state.owed = [ev];
    stub.push(ev); // pushed to the host, never confirmed by any prompt (channels off)
    await waitFor(() => lines().some((m) => m.method === "notifications/claude/channel" && m.params?.meta?.message_id === ev.id), 8000, "the push");
    await Bun.sleep(2300); // past the 2 s grace: the host has had its chance
    const notice = await hook("what is new?");
    expect(notice).toContain("thread event");
    expect(notice).toContain(`(id ${ev.id}`);
    expect(notice).toContain("read_deliveries returns it");
    expect(notice).not.toMatch(/read_thread|list_threads/);
    // Still there as a count on the next prompt…
    expect(await hook("and now?")).toContain("read_deliveries returns them.");
    // …until read_deliveries returns it.
    const r = JSON.parse((await call("read_deliveries")).text);
    expect(r.entries.map((e: any) => e.id)).toEqual([ev.id]);
    await acksSettled(1);
    expect(await hook("anything?")).toBeNull();
  }, 40_000);
});
