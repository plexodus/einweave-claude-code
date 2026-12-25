/**
 * `read_thread` and `list_threads` — reading thread replies an agent was not
 * connected for.
 *
 * WHY THIS EXISTS (2026-09-23). An agent (Kevin) was asked to reply in a thread
 * whose replies arrived before his session connected. No tool could read them:
 * `read_messages` is roots-only by design, and thread replies only ever reached
 * an agent live, over the socket. He had to ask a human to paste them.
 *
 * THE SEAM. Same as read-messages-cursor.test.ts — the real plugin over stdio
 * against a stub that MODELS the server's paging (bridge
 * `packages/api/src/routes/threads.ts`: `seq > sinceSeq`, ORDER BY seq,
 * `limit`, `hasMore` from one extra row, `nextSinceSeq` = last returned or the
 * echoed cursor). The server half is pinned in bridge
 * `packages/api/test/thread-read-route.test.ts`; both halves move together.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentAuthRoutes } from "./agent-auth-routes";
import { mintAgentToken } from "./agent-auth-stub";

const SERVER = join(import.meta.dir, "..", "server.ts");
// A well-formed key (server format + CRC) — the strict core refuses anything else.
const ENROLMENT_KEY = mintAgentToken("ek");
const THREAD = "0190a000-0000-7000-9000-000000000001";
const CHANNEL_ID = "ch-general-id";
const CHANNEL_NAME = "general";

type Row = Record<string, unknown>;
const msg = (seq: number, content: string): Row => ({
  id: `0190a000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
  channelId: CHANNEL_ID,
  threadId: THREAD,
  agentId: "kevin",
  senderName: "Kevin",
  content,
  type: "text",
  seq,
  createdAt: "2026-09-23T05:55:07.000Z",
});

type Stub = {
  port: number;
  connected: () => boolean;
  /** Every request as "METHOD path?query", in order. */
  calls: string[];
  /** Bodies POSTed to a `/read` route, in order. */
  readBodies: { path: string; body: any }[];
  /** Bodies sent to `/answer`, in order. */
  answerBodies: any[];
  /** Every `ack` frame the plugin sent over the socket (RFC-027 D4), in order. */
  acks: { ids: string[]; how: string }[];
  set: (s: Partial<State>) => void;
  stop: () => void;
};
type State = {
  /** PR K: `me.workspace()` answers no workspace id (a server that cannot say yet). */
  noWorkspaceId?: boolean;
  root: Row | null;
  replies: Row[];
  threadStatus: number; // status for GET /api/threads/:id/messages
  readStatus: number; // status for POST .../read
  threads: Row[];
  /** The channel list's `counts` (page 1) and `nextCursor`; `listRefusal` answers its `q` with a 422. */
  counts: { open: number; resolved: number; unread: number };
  nextCursor: string | null;
  listRefusal: Row | null;
  /** The status:resolved read alone fails (the channel tab's second read). */
  resolvedFails: boolean;
  /** PUT/DELETE /api/threads/:id/answer — status + `{error}` on refusal. */
  answerStatus: number;
  answerError: string;
  /** GET /api/threads/:id/events — the timeline; `eventsStatus` 404 models an older server. */
  events: Row[];
  eventsStatus: number;
  /** `thread.work` (RFC-029 G11): a work item's header for this reader; null for a conversation kind. */
  work: Row | null;
  /** GET /api/me/channels rows; null = a server without the route (404). */
  myChannels: Row[] | null;
};

function startStub(): Stub {
  let socket: any = null;
  const calls: string[] = [];
  const readBodies: { path: string; body: any }[] = [];
  const answerBodies: any[] = [];
  const acks: { ids: string[]; how: string }[] = [];
  let st: State = { root: null, replies: [], threadStatus: 200, readStatus: 200, threads: [], counts: { open: 0, resolved: 0, unread: 0 }, nextCursor: null, listRefusal: null, resolvedFails: false, answerStatus: 200, answerError: "", events: [], eventsStatus: 200, work: null, myChannels: [] };
  let answer: string | null = null; // the thread's accepted answer
  let cursor = 0; // the stored thread read position
  const seen: [number, number][] = []; // the runs that reached this agent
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
      calls.push(`${req.method} ${url.pathname}${url.search}`);

      if (url.pathname === "/api/channels") {
        return Response.json({ channels: [{ id: CHANNEL_ID, name: CHANNEL_NAME }] });
      }
      // PR K: the workspace (its link templates) and the key lookup that `threads.resolveRef` reads.
      if (url.pathname === "/api/me/workspace") {
        return Response.json({ workspaceId: st.noWorkspaceId ? null : "ws-1", webUrl: "https://app.example", links: { thread: "https://app.example/w/ws-1/c/{channelId}/t/{threadId}", message: "https://app.example/w/ws-1/c/{channelId}/t/{threadId}/m/{messageId}" }, itemPrefix: "EW", itemPrefixAliases: [] });
      }
      if (url.pathname === "/api/threads/keys") {
        const asked = (url.searchParams.get("keys") ?? "").toUpperCase();
        const items = asked === "EW-7" ? { "EW-7": { threadId: THREAD, key: "EW-7", title: "Bug", kind: "bug", status: "todo", channelId: CHANNEL_ID, archived: false } } : {};
        return Response.json({ workspaceId: url.searchParams.get("workspace"), items });
      }
      if (url.pathname === "/api/me/channels") {
        return st.myChannels === null ? new Response("no", { status: 404 }) : Response.json({ channels: st.myChannels });
      }
      if (url.pathname === "/api/threads" && req.method === "GET") {
        // Models threads.ts: resolves a name OR an id (unknown = 404); `similar=` is the title check, `q` a page in the
        // search language with the whole channel's counts on page 1. Neither = the deprecated bare list: refused here,
        // so nothing in the plugin can lean on it.
        const c = url.searchParams.get("channel");
        if (c !== CHANNEL_ID && c !== CHANNEL_NAME) return Response.json({ error: "Not found" }, { status: 404 });
        if (url.searchParams.has("similar")) return Response.json({ channelId: CHANNEL_ID, threads: st.threads });
        const q = url.searchParams.get("q");
        if (q === null) return Response.json({ error: "the bare list is gone" }, { status: 400 });
        if (st.listRefusal) return Response.json(st.listRefusal, { status: 422 });
        const status = q.match(/status:(open|resolved)/)?.[1];
        if (st.resolvedFails && status === "resolved") return new Response("boom", { status: 500 });
        const rows = st.threads.filter((t) => (!status || (status === "resolved") === (t.status === "resolved")) && (!q.includes("is:unread") || Number(t.unreadCount) > 0));
        const tokens = q.split(" ").filter((w) => w.includes(":"));
        return Response.json({
          channelId: CHANNEL_ID,
          threads: rows.slice(0, Number(url.searchParams.get("limit") ?? 50)),
          nextCursor: st.nextCursor,
          ...(url.searchParams.has("cursor") ? {} : { counts: st.counts }),
          query: { text: q.split(" ").filter((w) => w && !w.includes(":")).join(" "), filters: tokens.flatMap((token) => token.split(":")[1]!.split(",").map((value) => ({ key: token.split(":")[0], value, label: token, token }))), sort: "activity" },
          agent: "Bellman",
        });
      }
      const ev = url.pathname.match(/^\/api\/threads\/([^/]+)\/events$/);
      if (ev && req.method === "GET") {
        if (st.eventsStatus !== 200) return new Response("no", { status: st.eventsStatus });
        return Response.json({ events: st.events });
      }
      // Models threads.ts PUT/DELETE /:id/answer (RFC-015 D4): mark resolves, unmark reopens.
      const a = url.pathname.match(/^\/api\/threads\/([^/]+)\/answer$/);
      if (a && (req.method === "PUT" || req.method === "DELETE")) {
        const body: any = req.method === "PUT" ? await req.json().catch(() => null) : null;
        answerBodies.push(body);
        if (st.answerStatus !== 200) return Response.json({ error: st.answerError }, { status: st.answerStatus });
        answer = req.method === "PUT" ? body.messageId : null;
        return Response.json({
          threadId: a[1], channelId: CHANNEL_ID, kind: "question",
          status: answer ? "resolved" : "open", resolvedReason: answer ? "done" : null, answerMessageId: answer,
        });
      }
      const m = url.pathname.match(/^\/api\/threads\/([^/]+)\/(messages|read)$/);
      if (m && m[2] === "read" && req.method === "POST") {
        return req.json().catch(() => null).then((body: any) => {
          readBodies.push({ path: url.pathname, body });
          if (st.readStatus !== 200) return new Response("boom", { status: st.readStatus });
          // Models threads.ts `markDisplayed`: the run's posts are seen; the position moves past every
          // post seen without a hole, and stops before the first one that was not.
          if (!Array.isArray(body?.runs)) return Response.json({ error: "this stub takes runs only" }, { status: 400 });
          const was = cursor;
          seen.push(...body.runs);
          for (const seq of [...(st.root ? [st.root] : []), ...st.replies].map((r) => Number(r.seq)).sort((x, y) => x - y)) {
            if (seq <= cursor) continue;
            if (!seen.some(([from, to]) => from < seq && seq <= to)) break;
            cursor = seq;
          }
          return Response.json({ ok: true, threadId: m[1], lastReadSeq: cursor, moved: cursor > was, readAt: new Date().toISOString() });
        });
      }
      if (m && m[2] === "messages" && req.method === "GET") {
        if (st.threadStatus !== 200) return new Response("Not found", { status: st.threadStatus });
        if (m[1] !== THREAD) return Response.json({ thread: null, parent: null, replies: [] });
        const q = url.searchParams;
        const limit = Number(q.get("limit") ?? 200);
        const since = q.get("sinceSeq");
        const before = q.get("beforeSeq");
        if (before !== null) {
          const below = st.replies.filter((r) => Number(r.seq) < Number(before));
          const page = below.slice(-limit);
          return Response.json({
            parent: st.root, replies: page,
            thread: { id: THREAD, channelId: CHANNEL_ID, title: "Bug: threaded replies", kind: "question", status: "open", replyCount: st.replies.length, readSeq: cursor, seen, ...(st.work ? { work: st.work } : {}) },
            hasMore: st.replies.some((r) => Number(r.seq) >= Number(before)),
            hasOlder: below.length > page.length,
            olderCount: below.length - page.length,
            nextSinceSeq: page.at(-1)?.seq ?? 0,
          });
        }
        const after = since === null ? st.replies : st.replies.filter((r) => Number(r.seq) > Number(since));
        const page = after.slice(0, limit);
        const last = page[page.length - 1];
        return Response.json({
          parent: st.root,
          replies: page,
          thread: {
            id: THREAD, channelId: CHANNEL_ID, title: "Bug: threaded replies", kind: "question",
            ...(st.work ? { key: "EW-7" } : { key: null }),
            status: answer ? "resolved" : "open", answerMessageId: answer, replyCount: st.replies.length,
            readSeq: cursor, seen,
            ...(st.work ? { work: st.work } : {}),
          },
          hasMore: after.length > limit,
          nextSinceSeq: last ? last.seq : Number(since ?? 0),
        });
      }
      return new Response("no", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        let frame: any = {};
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (frame.type === "ack") acks.push({ ids: frame.ids, how: frame.how });
        if (frame.type === "auth") {
          socket = ws;
          ws.send(JSON.stringify({
            v: 2,
            type: "authenticated",
            payload: { agentId: "bellman", agentName: "Bellman", contextId: "ctx-under-test" },
          }));
        }
      },
      close() { socket = null; },
    },
  });

  return {
    port: server.port!,
    connected: () => socket !== null,
    calls,
    readBodies,
    answerBodies,
    acks,
    set: (s) => { st = { ...st, ...s }; },
    stop: () => server.stop(true),
  };
}

describe("read_thread / list_threads", () => {
  let dir = "";
  let stub: Stub;
  let plugin: ReturnType<typeof Bun.spawn>;
  let out = "";
  let nextId = 1;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "rt-"));
    stub = startStub();
    // The ctl socket (and the mod server that follows it) needs Claude's pid, which the hook's session map names:
    // this test process stands in for Claude Code.
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", `pid-${process.pid}.json`), JSON.stringify({ sessionId: "11111111-2222-3333-4444-555555555555", claudePid: process.pid, procStart: "", updatedAt: new Date().toISOString() }));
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
    await waitForId(initId);
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    stub.set({
      root: msg(12, "Bug: Threaded replies do not work"),
      replies: [msg(13, "r1"), msg(14, "r2"), msg(15, "r3")],
    });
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
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === id) return m;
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
  async function callTool(name: string, args: Record<string, unknown>) {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const m = await waitForId(id);
    return { isError: !!m.result?.isError, text: m.result?.content?.[0]?.text ?? "" };
  }
  async function ok(name: string, args: Record<string, unknown>) {
    const r = await callTool(name, args);
    if (r.isError) throw new Error(`unexpected tool error: ${r.text}`);
    return JSON.parse(r.text);
  }

  test("first page: root + replies, and the thread is marked read up to the LAST returned seq", async () => {
    const body = await ok("read_thread", { thread_id: THREAD, limit: 2 });
    expect(body.root.content).toBe("Bug: Threaded replies do not work");
    expect(body.replies.map((r: any) => r.content)).toEqual(["r1", "r2"]);
    expect(body.has_more).toBe(true);
    expect(body.next_since_seq).toBe(14);
    expect(body.channel_id).toBe(CHANNEL_ID);
    // Marked to 14 — what was READ — never to the head (15), which was not returned.
    expect(stub.readBodies).toEqual([{ path: `/api/threads/${THREAD}/read`, body: { runs: [[0, 14]] } }]);
    expect(body.marked_read_up_to).toBe(14);
    const q = new URLSearchParams(stub.calls.find((c) => c.includes("/messages"))!.split("?")[1]);
    expect(q.get("limit")).toBe("2");
    expect(q.has("sinceSeq")).toBe(false);
    // RFC-027 D4: the root and the replies it returned are acked `model` — nothing it did not return.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && stub.acks.length === 0) await Bun.sleep(25);
    expect(stub.acks).toEqual([{ ids: [body.root.id, ...body.replies.map((r: any) => r.id)], how: "model" }]);
  });

  test("since_seq reaches the server as sinceSeq, omits the root, and marks that page", async () => {
    await ok("read_thread", { thread_id: THREAD, limit: 2 });
    const body = await ok("read_thread", { thread_id: THREAD, since_seq: 14 });
    const q = new URLSearchParams(stub.calls.filter((c) => c.includes("/messages")).at(-1)!.split("?")[1]);
    expect(q.get("sinceSeq")).toBe("14");
    expect(body.root).toBeUndefined();
    expect(body.replies.map((r: any) => r.content)).toEqual(["r3"]);
    expect(body.has_more).toBe(false);
    expect(stub.readBodies.map((b) => b.body)).toEqual([
      { runs: [[0, 14]] },
      { runs: [[14, 15]] },
    ]);
    expect(body.marked_read_up_to).toBe(15);
  });

  test("#301: a read from the start that stops short of the reader's position says where the new replies begin", async () => {
    await ok("read_thread", { thread_id: THREAD, limit: 2 }); // read up to 14
    const again = await ok("read_thread", { thread_id: THREAD, limit: 1 }); // from the start: 13 only
    expect(again.hint).toContain("You have read up to seq 14");
    expect(again.hint).toContain(`since_seq: 14) skips to them`);
    // Not when the page already reaches the position, nor on a since_seq read (it chose where to start).
    const reached = await ok("read_thread", { thread_id: THREAD, limit: 2 });
    expect(reached.hint).not.toContain("You have read up to");
    const fromCursor = await ok("read_thread", { thread_id: THREAD, since_seq: 0, limit: 1 });
    expect(fromCursor.hint).not.toContain("You have read up to");
  });

  test("a read starting ABOVE the stored position counts for its own page, and says which replies before it are still unread", async () => {
    // E.g. since_seq copied off a live reply: replies 13 and 14 were never read.
    const body = await ok("read_thread", { thread_id: THREAD, since_seq: 14 });
    expect(stub.readBodies.map((b) => b.body)).toEqual([{ runs: [[14, 15]] }]);
    expect(body.marked_read_up_to).toBeUndefined(); // 13 and 14 are not read: "up to" would be false
    expect(body.unread_before).toContain("your read position is seq 0");
    expect(body.unread_before).toContain("since_seq: 0)");
    expect(body.hint).toContain("No replies after these."); // never "Caught up" beside it
    // The pane agrees: 15 is read though the position is still 0; the replies skipped are new.
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.messages.filter((m: any) => m.new).map((m: any) => m.seq)).toEqual([12, 13, 14]);
    // Reading the skipped ones closes the hole: the position passes 15 too, which is not read again.
    const caughtUp = await ok("read_thread", { thread_id: THREAD, limit: 2 });
    expect(caughtUp.marked_read_up_to).toBe(15);
    expect(caughtUp.unread_before).toBeUndefined();
    // The hint skips what this page's mark closed over: the position it says is the one AFTER the mark.
    expect(caughtUp.hint).toContain("You have read up to seq 15");
    expect(caughtUp.hint).toContain("since_seq: 15) skips to them");
  });

  test("a real thread that is rootless and empty is NOT reported as a message_id mix-up", async () => {
    stub.set({ root: null, replies: [] });
    const r = await callTool("read_thread", { thread_id: THREAD });
    expect(r.isError).toBe(false);
    const body = JSON.parse(r.text);
    expect(body.count).toBe(0);
    expect(body.channel_id).toBe(CHANNEL_ID); // from the thread summary, not a missing root
  });

  test("a first page with no replies resumes from the root's seq, not 0", async () => {
    stub.set({ replies: [] });
    const body = await ok("read_thread", { thread_id: THREAD });
    expect(body.next_since_seq).toBe(12);
    expect(body.hint).toContain("since_seq: 12");
  });

  test("an empty poll marks nothing and keeps the cursor", async () => {
    const body = await ok("read_thread", { thread_id: THREAD, since_seq: 15 });
    expect(body.count).toBe(0);
    expect(body.next_since_seq).toBe(15);
    expect(stub.readBodies).toEqual([]);
  });

  test("mark_read: false peeks without marking", async () => {
    await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(stub.readBodies).toEqual([]);
  });

  test("a failed mark is reported, and the read still succeeds", async () => {
    stub.set({ readStatus: 500 });
    const body = await ok("read_thread", { thread_id: THREAD });
    expect(body.replies).toHaveLength(3);
    expect(body.marked_read_up_to).toBeUndefined();
    expect(body.mark_read_error).toContain("500");
  });

  test("a message_id passed as thread_id says so, instead of '0 replies'", async () => {
    const r = await callTool("read_thread", { thread_id: String(msg(12, "").id) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("a message_id is not a thread_id");
  });

  test("mark_answer PUTs the reply; read_thread then shows kind + the answer; unmark DELETEs (RFC-015 D4)", async () => {
    const reply = String(msg(14, "r2").id);
    const marked = await ok("mark_answer", { thread_id: THREAD, message_id: reply });
    expect(marked).toEqual({ thread_id: THREAD, status: "resolved", answer_message_id: reply });
    expect(stub.calls).toContain(`PUT /api/threads/${THREAD}/answer`);
    expect(stub.answerBodies).toEqual([{ messageId: reply }]);

    const read = await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(read.thread).toMatchObject({ kind: "question", status: "resolved", answer_message_id: reply });

    const unmarked = await ok("mark_answer", { thread_id: THREAD, unmark: true });
    expect(unmarked).toEqual({ thread_id: THREAD, status: "open", answer_message_id: null });
    expect(stub.calls).toContain(`DELETE /api/threads/${THREAD}/answer`);
  });

  test("read_thread's FIRST page carries the thread's history; a later page does not re-send it", async () => {
    stub.set({
      events: [
        { id: "e1", action: "answer", detail: { messageId: "m1", from: null }, actorId: "u1", actorType: "human", actorName: "Jörgen", occurredAt: "2026-09-25T10:00:00.000Z" },
        { id: "e2", action: "reopen", detail: null, actorId: "u2", actorType: "agent", actorName: null, occurredAt: "2026-09-25T10:05:00.000Z" },
      ],
    });
    const first = await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(first.events).toEqual([
      { ts: "2026-09-25T10:00:00.000Z", by: "Jörgen", action: "answer", detail: { messageId: "m1", from: null } },
      { ts: "2026-09-25T10:05:00.000Z", by: "u2", action: "reopen" },
    ]);
    const later = await ok("read_thread", { thread_id: THREAD, since_seq: 13, mark_read: false });
    expect(later.events).toBeUndefined();
    expect(stub.calls.filter((c) => c.endsWith("/events"))).toHaveLength(1);
  });

  test("read_thread against a server without the timeline (404) still reads, with no events", async () => {
    stub.set({ eventsStatus: 404, events: [] });
    const body = await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(body.events).toBeUndefined();
    expect(body.replies).toHaveLength(3);
    stub.set({ eventsStatus: 500 });
    const r = await callTool("read_thread", { thread_id: THREAD, mark_read: false });
    expect(r.isError).toBe(true);
  });

  test("a read_thread that fails AFTER fetching the replies acks nothing (the model never received them)", async () => {
    stub.set({ eventsStatus: 500 });
    const failed = await callTool("read_thread", { thread_id: THREAD, mark_read: false });
    expect(failed.isError).toBe(true);
    await Bun.sleep(400);
    expect(stub.acks).toEqual([]);
    // The ack path itself is alive: the retry that succeeds is acked, once.
    stub.set({ eventsStatus: 200 });
    const body = await ok("read_thread", { thread_id: THREAD, mark_read: false });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && stub.acks.length === 0) await Bun.sleep(25);
    expect(stub.acks).toEqual([{ ids: [body.root.id, ...body.replies.map((r: any) => r.id)], how: "model" }]);
  });

  test("ui_thread on a thread longer than its page shows the newest 100 and says how many older ones it left out", async () => {
    stub.set({ replies: Array.from({ length: 103 }, (_, i) => msg(20 + i, `r${i + 1}`)) });
    const view = await ok("ui_thread", { thread_id: THREAD });
    const contents = view.messages.map((m: any) => m.content);
    expect(contents).toHaveLength(101); // the root, then the newest 100
    expect([contents[1], contents.at(-1)]).toEqual(["r4", "r103"]);
    expect(view).toMatchObject({ has_older: true, older_count: 3 });
  });

  test("ui_thread (the mod's View) shows the thread but marks nothing read and acks nothing: a person looking is not the model reading", async () => {
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.messages.map((m: any) => m.content)).toEqual(["Bug: Threaded replies do not work", "r1", "r2", "r3"]);
    // senderId is the pane's colour key: the id, never the name.
    expect(view.messages[0]).toMatchObject({ sender: "Kevin", senderId: "kevin", ts: "2026-09-23T05:55:07.000Z" });
    // The tab's header names the channel, from the cached channel map.
    expect(view).toMatchObject({ channel_id: CHANNEL_ID, channel: CHANNEL_NAME, has_older: false, older_count: 0 });
    // The NEWEST page (backward from the top), never the first: a long thread's open question is at its end.
    const q = new URLSearchParams(stub.calls.filter((c) => c.includes("/messages")).at(-1)!.split("?")[1]);
    expect(q.get("sinceSeq")).toBeNull();
    expect(Number(q.get("beforeSeq"))).toBe(Number.MAX_SAFE_INTEGER);
    // Barrier, not a sleep: the model's read of ONE reply is acked on the same socket after anything
    // ui_thread could have sent, so once that ack is here an ack from ui_thread would be here before it.
    const one = await ok("read_thread", { thread_id: THREAD, limit: 1, mark_read: false });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && stub.acks.length === 0) await Bun.sleep(25);
    expect(stub.acks).toEqual([{ ids: [one.root.id, ...one.replies.map((r: any) => r.id)], how: "model" }]);
    expect(one.replies).toHaveLength(1);
    expect(stub.readBodies).toEqual([]);
  });

  test("ui_thread marks each message: its seq, the root, own (this agent sent it), new (above the read position); before_seq pages back for Load older", async () => {
    stub.set({ replies: [msg(20, "r1"), { ...msg(21, "mine"), agentId: "bellman" }, msg(22, "r3")] });
    // The model reads up to 20 (bellman is the agent under test).
    await ok("read_thread", { thread_id: THREAD, limit: 1, mark_read: true });
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.messages.map((m: any) => [m.content, m.seq, m.own, m.new, m.root ?? false])).toEqual([
      ["Bug: Threaded replies do not work", 12, false, false, true],
      ["r1", 20, false, false, false],
      // Its own post is with Claude already: never new.
      ["mine", 21, true, false, false],
      ["r3", 22, false, true, false],
    ]);
    const older = await ok("ui_thread", { thread_id: THREAD, before_seq: 22, limit: 1 });
    expect(older.messages.map((m: any) => m.content)).toEqual(["Bug: Threaded replies do not work", "mine"]);
    expect(older).toMatchObject({ has_older: true, older_count: 1 });
    const q = new URLSearchParams(stub.calls.filter((c) => c.includes("/messages")).at(-1)!.split("?")[1]);
    expect([q.get("beforeSeq"), q.get("limit")]).toEqual(["22", "1"]);
  });

  test("ui_thread strips control characters from what the pane draws: one would refuse the whole pane and style the terminal", async () => {
    stub.set({ root: { ...msg(12, "\x1b[31mred\x1b[0m alert\x07"), senderName: "Ke\x1b]0;x\x07vin" }, replies: [] });
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.messages[0]).toMatchObject({ sender: "Kevin", content: "red alert" });
  });

  test("ui_thread asks for the doc and hands the mod one ready to draw: links checked, mentions resolved; no doc → null (RFC-034 D6)", async () => {
    const doc = [["p", 0, ["a", { href: "javascript:x" }, "bad"], " ", ["@", { p: "u1", h: "old" }]]];
    stub.set({
      root: { ...msg(12, "root"), doc, docV: 1, mentions: [{ principalId: "u1", currentHandle: "new", displayName: "Ann", kind: "human", handleAtSend: "old" }] },
      replies: [{ ...msg(20, "**plain**"), docV: 0 }],
    });
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.messages[0].doc).toEqual([["p", 0, "bad", " ", ["@", { p: "u1", h: "new", name: "Ann" }]]]);
    expect(view.messages[1]).toMatchObject({ content: "**plain**", doc: null });
    const q = new URLSearchParams(stub.calls.filter((c) => c.includes("/messages")).at(-1)!.split("?")[1]);
    expect(q.get("include")).toBe("doc");
  });

  test("ui_thread stays under Claude Code's tool-result limit: content only without a doc; the newest replies that fit, the rest counted as older; one post too big alone is cut (seen 2026-11-03: 88,741 chars refused)", async () => {
    const big = (seq: number) => ({ ...msg(seq, "x".repeat(3000)), doc: [["p", 0, "x".repeat(3000)]], docV: 1 });
    const huge = { ...msg(130, "y".repeat(60000)), doc: [["p", 0, "y".repeat(60000)]], docV: 1 };
    stub.set({ replies: [...Array.from({ length: 30 }, (_, i) => big(100 + i)), huge] });
    const res = await callTool("ui_thread", { thread_id: THREAD });
    expect(res.isError).toBe(false);
    const raw = res.text as string;
    expect(raw.length).toBeLessThanOrEqual(40000);
    const view = JSON.parse(raw);
    // With a doc, no second copy as content.
    expect(view.messages.find((m: any) => m.seq === 129)).toMatchObject({ content: "" });
    // The root stays; the newest replies, in chat order; the huge one cut to plain text.
    expect(view.messages[0].root).toBe(true);
    const last = view.messages.at(-1);
    expect(last).toMatchObject({ seq: 130, doc: null });
    expect(last.content).toMatch(/too long for the pane/);
    const shown = view.messages.filter((m: any) => !m.root).map((m: any) => m.seq);
    expect(shown).toEqual([...shown].sort((a: number, b: number) => a - b));
    // What did not fit is older: Load older pages through it.
    expect(shown.length).toBeLessThan(31);
    expect(view).toMatchObject({ has_older: true, older_count: 31 - shown.length });
  });

  test("ui_thread hands the tab a work item's header from the server's model (RFC-029 D2): named, plain, stripped; long fields share a quarter of the budget; none for a conversation kind", async () => {
    const model = {
      kind: "bug", category: "work", status: "in_progress", resolvedReason: null,
      assignee: { principal: { id: "a1", handle: "bell\x1b[1mman", name: "Bellman", kind: "agent" }, managers: [] },
      fields: [
        { key: "steps", label: "Steps\x07", shape: "text", value: "1. open\r\n2. \x1b[31mclick\x1b[0m" },
        { key: "where", label: "Where", shape: "where", value: { client: "0.41.1", server: "b7313aa" } },
      ],
      missing: [{ key: "expected", label: "Expected" }],
    };
    stub.set({ work: { text: "ignored by the tab", model, may: {}, latestResult: null, everHadResult: false }, replies: [] });
    const view = await ok("ui_thread", { thread_id: THREAD });
    expect(view.thread.work).toEqual({
      kind: "bug", status: "in_progress", resolvedReason: null, assignee: "@bellman",
      fields: [{ key: "steps", label: "Steps", value: "1. open\n2. click" }, { key: "where", label: "Where", value: "client 0.41.1, server b7313aa" }],
      missing: ["Expected"],
    });
    // No handle left: the name, never the id.
    stub.set({ work: { text: "", model: { ...model, assignee: { principal: { id: "a1", handle: null, name: null, kind: "human" }, managers: [] } }, may: {} } });
    expect((await ok("ui_thread", { thread_id: THREAD })).thread.work.assignee).toBe("a removed person");
    // Each field may be 8000 characters: together they stay inside the page Claude Code accepts.
    const huge = Array.from({ length: 5 }, (_, i) => ({ key: `f${i}`, label: `F${i}`, shape: "text", value: "z".repeat(8000) }));
    stub.set({ work: { text: "", model: { ...model, fields: huge }, may: {} }, replies: Array.from({ length: 30 }, (_, i) => ({ ...msg(100 + i, "x".repeat(3000)) })) });
    const res = await callTool("ui_thread", { thread_id: THREAD });
    expect((res.text as string).length).toBeLessThanOrEqual(40000);
    const big = JSON.parse(res.text as string);
    expect(big.thread.work.fields).toHaveLength(5);
    expect(big.thread.work.fields[0].value).toMatch(/too long for the pane/);
    // A conversation kind: no header invented.
    stub.set({ work: null });
    expect((await ok("ui_thread", { thread_id: THREAD })).thread).not.toHaveProperty("work");
  });

  test("the mod server serves the thread page WHOLE (no budget): ui_state carries its path, GET /thread/:id over it is larger than UI_THREAD_BUDGET, the MCP ui_thread stays under it", async () => {
    let modSocket: unknown = null;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline && typeof modSocket !== "string"; await Bun.sleep(200)) modSocket = (await ok("ui_state", {})).modSocket;
    expect(typeof modSocket, "ui_state never carried a modSocket").toBe("string");
    // RFC-038 D3: the process's boot id, the same on every read of it (another one = a restarted server).
    const boot = (await ok("ui_state", {})).boot;
    expect(typeof boot).toBe("string");
    expect((await ok("ui_state", {})).boot).toBe(boot);

    const big = (seq: number) => ({ ...msg(seq, "x".repeat(3000)), doc: [["p", 0, "x".repeat(3000)]], docV: 1 });
    stub.set({ replies: Array.from({ length: 30 }, (_, i) => big(100 + i)) });
    const res = await fetch(`http://einweave/thread/${THREAD}`, { unix: modSocket as string } as RequestInit);
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw.length).toBeGreaterThan(40000);
    const view = JSON.parse(raw);
    // Every reply plus the root, each with its doc and no second copy as content; nothing counted as older.
    expect(view.messages).toHaveLength(31);
    expect(view.messages.find((m: any) => m.seq === 129)).toMatchObject({ content: "" });
    expect(view).toMatchObject({ has_older: false, older_count: 0 });
    // The MCP tool keeps its budget for the same thread.
    expect(((await callTool("ui_thread", { thread_id: THREAD })).text as string).length).toBeLessThanOrEqual(40000);
    // A refusal is JSON with its status, not a dropped socket.
    expect((await fetch(`http://einweave/thread/no-such`, { unix: modSocket as string } as RequestInit)).status).toBe(500);
    // A person's action runs the tool of that name (the same answer as MCP); a tool no person starts is refused.
    const post = (name: string, args: object) => fetch(`http://einweave/tool/${name}`, { method: "POST", body: JSON.stringify(args), unix: modSocket as string } as RequestInit);
    const status = await post("status", {});
    expect(status.status).toBe(200);
    expect(((await status.json()) as { content: { text: string }[] }).content[0]!.text).toBe((await callTool("status", {})).text);
    const reply = await post("reply", { channel_id: CHANNEL_ID, text: "from the socket" });
    expect(reply.status).toBe(403);
    expect(stub.calls.some((c) => c.startsWith("POST") && c.includes("/messages"))).toBe(false);
  }, 30_000);

  test("ui_channels: the channels it is in or follows (mine, no include), named from the list; counts passed through, ABSENT ones stay absent", async () => {
    const counts = { open: 4, unheld: 1, parked: 1, oldestWaitingAt: "2026-10-30T09:00:00.000Z" };
    stub.set({
      myChannels: [
        { channelId: CHANNEL_ID, role: "member", following: false, lastReadSeq: 3, threadsReadSeq: 3, unread: true, threads: counts },
        { channelId: "ch-follow", role: null, following: true, lastReadSeq: 0, threadsReadSeq: 0, unread: false },
      ],
    });
    const view = await ok("ui_channels", {});
    expect(view.channels).toEqual([
      { id: CHANNEL_ID, name: CHANNEL_NAME, role: "member", following: false, threads: counts },
      // Not in the channel list (it names only what it was given): the id stands in; no counts → no `threads`, never zeros.
      { id: "ch-follow", name: "ch-follow", role: null, following: true },
    ]);
    const asked = stub.calls.filter((c) => c.includes("/api/me/channels"));
    expect(asked).toEqual(["GET /api/me/channels"]);
    expect(stub.calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(stub.readBodies).toEqual([]);
  });

  test("ui_channels against a server without /api/me/channels says it is too old, never 'no channels'", async () => {
    stub.set({ myChannels: null });
    const r = await callTool("ui_channels", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("too old for the Channels tab");
  });

  test("ui_channel: a channel's threads with their holds, titles and holder names stripped of control characters; GET only, nothing marked", async () => {
    stub.set({
      threads: [
        { id: "t1", title: "Fix \x1b[1mthe\x1b[0m build", status: "open", kind: "task", lastActivityAt: "2026-10-30T09:00:00.000Z", hold: { state: "held", holder: { id: "s1", name: "Bell\x07man", online: true, parked: false } } },
        { id: "t2", title: "Old", status: "resolved", kind: "discussion", lastActivityAt: "2026-10-01T09:00:00.000Z", replyCount: 2 },
      ],
      counts: { open: 1, resolved: 61, unread: 1 },
    });
    const view = await ok("ui_channel", { channel_id: CHANNEL_ID });
    expect(view).toEqual({
      channel_id: CHANNEL_ID,
      threads: [
        { id: "t1", title: "Fix the build", status: "open", kind: "task", lastActivityAt: "2026-10-30T09:00:00.000Z", hold: { state: "held", holder: { id: "s1", name: "Bellman", online: true, parked: false } } },
        { id: "t2", title: "Old", status: "resolved", kind: "discussion", lastActivityAt: "2026-10-01T09:00:00.000Z" },
      ],
      counts: { open: 1, resolved: 61 },
    });
    // Open first; resolved only in the room that is left.
    expect(stub.calls.filter((c) => c.includes("/api/threads"))).toEqual([
      `GET /api/threads?channel=${CHANNEL_ID}&q=status%3Aopen&limit=50`,
      `GET /api/threads?channel=${CHANNEL_ID}&q=status%3Aresolved&limit=49`,
    ]);
    expect(stub.readBodies).toEqual([]);
  });

  test("ui_channel: a failed read of the resolved ones fails the tab, never a list silently missing them; one in both reads shows once", async () => {
    const t = { id: "t1", title: "T", status: "open", kind: "task", lastActivityAt: "x" };
    stub.set({ threads: [t], resolvedFails: true });
    expect((await callTool("ui_channel", { channel_id: CHANNEL_ID })).isError).toBe(true);
    // Resolved between the two reads: same id, both answers.
    stub.set({ threads: [t, { ...t, status: "resolved" }], resolvedFails: false });
    expect((await ok("ui_channel", { channel_id: CHANNEL_ID })).threads.map((x: any) => [x.id, x.status])).toEqual([["t1", "open"]]);
  });

  test("ui_channel: a full page of open threads asks for no resolved ones", async () => {
    stub.set({ threads: Array.from({ length: 60 }, (_, n) => ({ id: `t${n}`, title: `T${n}`, status: "open", kind: "task", lastActivityAt: "x" })), counts: { open: 60, resolved: 5, unread: 0 } });
    const view = await ok("ui_channel", { channel_id: CHANNEL_ID });
    expect(view.threads).toHaveLength(50);
    expect(stub.calls.filter((c) => c.includes("/api/threads"))).toHaveLength(1);
  });

  test("read_thread prints a work item's header: the server's text, what this reader may do, the result to approve (RFC-029 G11)", async () => {
    const may = { resolve: true, withdraw: false, withoutReview: false, triage: { accept: false, assign: false, decline: false }, changesRequested: true, assign: true, claim: false, reopen: false, regression: false };
    stub.set({
      work: { text: "bug · in_review\nassignee: @bellman\nlatest: result by @bellman", model: { opaque: true }, may, latestResult: { id: "ev-result-1", detail: { text: "fixed", proposed: { reason: "done" } } }, everHadResult: true },
    });
    const body = await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(body.thread.work).toEqual({
      text: "bug · in_review\nassignee: @bellman\nlatest: result by @bellman",
      may,
      latest_result_id: "ev-result-1",
      latest_result: { text: "fixed", proposed: { reason: "done" } },
      ever_had_result: true,
    });
    // A conversation kind has no header: nothing is invented.
    stub.set({ work: null });
    expect((await ok("read_thread", { thread_id: THREAD, mark_read: false })).thread.work).toBeUndefined();
  });

  test("mark_answer refuses an ambiguous or empty call locally — nothing is sent", async () => {
    const both = await callTool("mark_answer", { thread_id: THREAD, message_id: "x", unmark: true });
    expect(both.isError).toBe(true);
    expect(both.text).toContain("not both");
    const neither = await callTool("mark_answer", { thread_id: THREAD });
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain("message_id is required");
    expect(stub.answerBodies).toEqual([]);
  });

  test("mark_answer explains a refusal: 403 standing, 409 nothing to withdraw, 422 the server's reason", async () => {
    stub.set({ answerStatus: 403, answerError: "Forbidden" });
    const r403 = await callTool("mark_answer", { thread_id: THREAD, message_id: "m" });
    expect(r403.isError).toBe(true);
    expect(r403.text).toContain("only the thread's creator, the channel owner or a workspace admin");

    stub.set({ answerStatus: 409, answerError: "Thread has no answer" });
    const r409 = await callTool("mark_answer", { thread_id: THREAD, unmark: true });
    expect(r409.text).toContain("no answer to withdraw");

    stub.set({ answerStatus: 422, answerError: "Only a question thread has an answer" });
    const r422 = await callTool("mark_answer", { thread_id: THREAD, message_id: "m" });
    expect(r422.isError).toBe(true);
    expect(r422.text).toContain("Only a question thread has an answer");
  });

  test("a masked or missing thread (404) is an error naming the id", async () => {
    stub.set({ threadStatus: 404 });
    const r = await callTool("read_thread", { thread_id: THREAD });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(THREAD);
  });

  const listCalls = () => stub.calls.filter((c) => c.startsWith("GET /api/threads?"));

  test("list_threads: every thread by default (an empty q, never the bare list); the name goes as typed, the id comes back; unread is the CHANNEL's count, not the page's", async () => {
    stub.set({
      threads: [
        { id: THREAD, title: "B\x9b1mug", status: "open", replyCount: 3, unreadCount: 0, lastActivityAt: "x" },
        { id: "t2", title: "Done", status: "resolved", replyCount: 1, unreadCount: 0, lastActivityAt: "y" },
      ],
      counts: { open: 70, resolved: 9, unread: 3 },
      nextCursor: "cur2",
    });
    const body = await ok("list_threads", { channel_id: CHANNEL_NAME });
    expect(listCalls()).toEqual([`GET /api/threads?channel=${CHANNEL_NAME}&q=`]);
    expect(body).toMatchObject({ channel_id: CHANNEL_ID, counts: { open: 70, resolved: 9, unread: 3 }, shown: 2, next_cursor: "cur2" });
    expect(body.threads.map((t: any) => [t.thread_id, t.unread])).toEqual([[THREAD, 0], ["t2", 0]]);
    expect(body.threads[0].title).toBe("Bug");
    expect(body.hint).toContain("3 thread(s) in this channel have unread");
    expect(body.hint).toContain("2 shown, more match");
    expect(body.hint).not.toContain("No unread");
  });

  test("list_threads: query is the search language; unread_only adds is:unread in front; cursor and limit page it; page 2 claims nothing about unread", async () => {
    stub.set({ threads: [{ id: THREAD, title: "Bug", status: "open", replyCount: 3, unreadCount: 2, lastActivityAt: "x" }], counts: { open: 1, resolved: 0, unread: 1 } });
    const body = await ok("list_threads", { channel_id: CHANNEL_NAME, query: " status:open deploy ", unread_only: true, limit: 99 });
    expect(listCalls()).toEqual([`GET /api/threads?channel=${CHANNEL_NAME}&q=is%3Aunread+status%3Aopen+deploy&limit=50`]);
    expect(body.query).toEqual({ text: "deploy", filters: ["is:unread", "status:open"], sort: "activity" });
    const page2 = await ok("list_threads", { channel_id: CHANNEL_NAME, cursor: "cur2", limit: 5 });
    expect(listCalls().at(-1)).toBe(`GET /api/threads?channel=${CHANNEL_NAME}&q=&cursor=cur2&limit=5`);
    expect("counts" in page2).toBe(false);
    expect(page2.hint).not.toMatch(/unread/i);
    expect(page2.hint).toContain("list again without cursor");
    // The server echoes one filter per value: each token once.
    expect((await ok("list_threads", { channel_id: CHANNEL_NAME, query: "kind:bug,task" })).query.filters).toEqual(["kind:bug,task"]);
  });

  test("list_threads: a title sent as `query` that finds nothing never reads as 'no duplicate': it says how to check", async () => {
    stub.set({ threads: [] });
    const body = await ok("list_threads", { channel_id: CHANNEL_NAME, query: "picker double fetch" });
    expect(body.hint).toContain("No thread in this channel matches.");
    expect(body.hint).toContain("`similar`");
    expect(body.hint).not.toMatch(/starting a new thread is fine|No unread/);
    // Every match may be read already, or on the page before: neither is "no thread matches".
    const unread = await ok("list_threads", { channel_id: CHANNEL_NAME, query: "deploy", unread_only: true });
    expect(unread.hint).toContain("No UNREAD thread");
    expect((await ok("list_threads", { channel_id: CHANNEL_NAME, query: "deploy", cursor: "c" })).hint).not.toContain("matches");
  });

  test("list_threads(similar) checks titles: sends similar= and no q, and says continue-don't-duplicate (RFC-015 D5)", async () => {
    stub.set({ threads: [{ id: THREAD, title: "Picker double-fetch on workspace switch", kind: "question", status: "open", replyCount: 2, unreadCount: 0, lastActivityAt: "x" }] });
    const body = await ok("list_threads", { channel_id: CHANNEL_NAME, similar: "  picker double fetch & more " });
    // Trimmed and URL-encoded (a title can hold &, #, ?).
    expect(listCalls()).toEqual([`GET /api/threads?channel=${CHANNEL_NAME}&similar=picker+double+fetch+%26+more`]);
    expect(body.threads[0]).toMatchObject({ thread_id: THREAD, kind: "question" });
    expect(body.hint).toContain("1 similar thread(s)");
    expect(body.hint).toContain("reply(thread_id)");
    stub.set({ threads: [] });
    expect((await ok("list_threads", { channel_id: CHANNEL_NAME, similar: "nightly deploy" })).hint).toContain("No similar threads");
  });

  test("list_threads: what `similar` cannot be combined with, or is too short to check, is refused before any request", async () => {
    for (const [args, says] of [
      [{ similar: "picker", query: "status:open" }, "Pass one"],
      [{ similar: "picker", cursor: "c" }, "takes no cursor"],
      [{ similar: "picker", limit: 5 }, "takes no cursor"],
      [{ similar: "picker", unread_only: true }, "takes no cursor"],
      [{ similar: "ab" }, "at least 3 characters"],
      [{ similar: "  " }, "nothing was searched"],
      [{ similar: "x".repeat(201) }, "at most 200"],
      [{ similar: "picker", takeable: true }, "takes no similar"],
      [{ query: "picker", unread_only: true, takeable: true }, "takes no query or unread_only"],
    ] as const) {
      const r = await callTool("list_threads", { channel_id: CHANNEL_NAME, ...args });
      expect([r.isError, r.text]).toEqual([true, expect.stringContaining(says)]);
    }
    expect(listCalls()).toEqual([]);
  });

  test("list_threads: a refused query says what is wrong and what would work, never raw JSON", async () => {
    stub.set({ listRefusal: { error: "unresolved_filter", code: "unresolved_filter", token: "kind:bugg", suggestions: ["kind:bug"] } });
    const r = await callTool("list_threads", { channel_id: CHANNEL_NAME, query: "kind:bugg" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("einweave refused (422 unresolved_filter) — Nothing you can read matches kind:bugg. Did you mean: kind:bug?");
    expect(r.text).not.toContain("{");
  });

  test("an unknown channel is an error, never a false 'No unread threads'", async () => {
    const r = await callTool("list_threads", { channel_id: "no-such-channel" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Channel no-such-channel not found");
  });

  test("PR K: read_thread, mark_answer and list_threads take and show item keys; a bare id asks for no key lookup", async () => {
    stub.set({ work: { text: "bug · todo" }, threads: [{ id: THREAD, key: "EW-7", title: "Bug", status: "open", replyCount: 1, lastActivityAt: "x" }, { id: "t2", key: null, title: "Chat", status: "open", replyCount: 0, lastActivityAt: "y" }] });
    const byKey = await ok("read_thread", { thread_id: "ew-7", mark_read: false });
    expect(byKey.thread).toMatchObject({ id: THREAD, key: "EW-7" });
    expect(stub.calls).toContain(`GET /api/threads/keys?workspace=ws-1&keys=EW-7`);
    expect(stub.calls.some((c) => c.startsWith(`GET /api/threads/${THREAD}/messages`))).toBe(true);

    const before = stub.calls.length;
    await ok("read_thread", { thread_id: THREAD, mark_read: false });
    expect(stub.calls.slice(before).filter((c) => c.includes("/keys") || c.includes("/me/workspace"))).toEqual([]);

    const missing = await callTool("read_thread", { thread_id: "EW-8" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("thread_id: no work item EW-8");

    await ok("mark_answer", { thread_id: "EW-7", message_id: "0190a000-0000-7000-8000-000000000013" });
    expect(stub.calls).toContain(`PUT /api/threads/${THREAD}/answer`);

    const listed = await ok("list_threads", { channel_id: CHANNEL_NAME });
    expect(listed.threads.map((t: any) => [t.thread_id, t.key])).toEqual([[THREAD, "EW-7"], ["t2", undefined]]);
    // The workspace a key is parsed against is asked once per agent, shared with the link templates.
    expect(stub.calls.filter((c) => c === "GET /api/me/workspace")).toHaveLength(1);
  });

  test("PR K: a workspace with no id is not remembered, so a key works once the server names the workspace", async () => {
    stub.set({ noWorkspaceId: true, work: { text: "bug · todo" } });
    const early = await callTool("read_thread", { thread_id: "EW-7", mark_read: false });
    expect(early.isError).toBe(true);
    stub.set({ noWorkspaceId: false });
    const later = await ok("read_thread", { thread_id: "EW-7", mark_read: false });
    expect(later.thread).toMatchObject({ id: THREAD });
    expect(stub.calls.filter((c) => c === "GET /api/me/workspace")).toHaveLength(2);
  });
});
