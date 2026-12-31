/**
 * RFC-028 D3/D6/D8 through the real MCP server: the tool surface, the hold verbs over HTTP,
 * hold_update as a non-turn status, and EINWEAVE_CHANNELS as the STARTING server scope (names -> ids).
 * (The verbs' rules are unit-tested in holds.test.ts; this proves they are wired to the tools.)
 */
import { describe, test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelListAnswer, startAuthStub } from "./agent-auth-stub";
import { enrolledProfile } from "./key-fixtures";
import { setup, withPlugin, status, connect, until } from "./plugin-harness";
import { heldThread, sessionRow } from "./session-row";

const CH_GENERAL = "02000000-0000-7000-8000-00000000000a";
const CH_OPS = "02000000-0000-7000-8000-00000000000b";
const T1 = "01990000-0000-7000-8000-000000000001";
const T2 = "01990000-0000-7000-8000-000000000002";
const T3 = "01990000-0000-7000-8000-000000000003";
const T4 = "01990000-0000-7000-8000-000000000004";
const SIB = "00000000-0000-7000-8000-00000000bbbb";
const CHANNELS = [{ id: CH_GENERAL, name: "general" }, { id: CH_OPS, name: "ops" }];

type Call = { method: string; path: string; body: any };

/** A server for the hold endpoints; `calls` records what the plugin asked. */
function holdApi(over: { holderOnline?: boolean; oldServer?: boolean; channelCount?: number; paged?: boolean } = {}) {
  const calls: Call[] = [];
  const api = async (req: Request, url: URL): Promise<Response | undefined> => {
    let body: any = null;
    if (req.method !== "GET") body = await req.json().catch(() => null);
    calls.push({ method: req.method, path: url.pathname + url.search, body });
    if (req.method === "GET" && url.pathname === "/api/threads" && url.searchParams.get("takeable") === "1") {
      // A server that predates include=channel ignores the key: no channel tier, no counts.
      const channelTier = url.searchParams.get("include") === "channel" && over.oldServer !== true;
      // `paged`: a second page holding the longest-quiet thread, as the server's newest-first order puts it last.
      if (over.paged && url.searchParams.get("cursor") === "p2") {
        return Response.json({ threads: [{ thread: { id: T4, title: "Quiet for days", lastActivityAt: "2026-10-01T00:00:00.000Z" }, channel: { id: CH_GENERAL, name: "general" }, hold: { state: "parked", holder: null }, why: "addressed" }], next: null, counts: { forYou: 4, channel: 7 } });
      }
      return Response.json({
        threads: [
          { thread: { id: T1, title: "Fix the build" }, channel: { id: CH_GENERAL, name: "general" }, hold: { state: "unheld", holder: null }, why: "addressed" },
          { thread: { id: T2, title: "Review the PR" }, channel: { id: CH_OPS, name: "ops" }, hold: { state: "held", holder: { id: SIB, name: "Bellman", online: true, parked: false } }, why: "participant" },
          ...(channelTier ? [{ thread: { id: T3, title: "Release notes" }, channel: { id: CH_OPS, name: "ops" }, hold: { state: "unheld", holder: null }, why: "channel", joinRequired: true }] : []),
        ],
        next: over.paged ? "p2" : null,
        // Deliberately not what the rows add up to: the notice must print the server's counts, not count rows.
        ...(channelTier ? { counts: { forYou: 4, channel: over.channelCount ?? 7 } } : {}),
      });
    }
    if (req.method === "POST" && /^\/api\/threads\/[^/]+\/hold$/.test(url.pathname)) {
      if (body.action === "take" && url.pathname.includes(T2) && body.confirm !== true && over.holderOnline !== false) {
        return Response.json({ error: "holder_online", holder: { id: SIB, name: "Bellman", online: true } }, { status: 409 });
      }
      return Response.json({ threadId: T1, agentId: "agent-1", hold: { state: "held" }, changed: true, moved: 2 });
    }
    if (req.method === "PUT" && url.pathname === "/api/sessions/me/scope") return Response.json({ scope: body });
    if (req.method === "GET" && url.pathname === "/api/agents/agent-1/sessions") {
      return Response.json({ agentId: "agent-1", sessions: [sessionRow({ id: SIB, name: "Bellman", kind: "gateway", heldThreads: [heldThread(T2, "Review the PR", { heldSince: new Date(Date.now() - 2 * 3_600_000).toISOString(), via: "take" })] })] });
    }
  };
  return { api, calls };
}

const text = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => {
  const r: any = await c.callTool({ name, arguments: args });
  return r.content?.[0]?.text ?? "";
};

describe("the tool surface (RFC-028 D7/D8)", () => {
  test("list_sessions, take, release, handover and scope exist; list_contexts and reply's context_id are gone", async () => {
    await setup({}, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const n of ["list_sessions", "take", "release", "handover", "scope", "list_threads", "reply"]) expect(names).toContain(n);
      expect(names).not.toContain("list_contexts");
      const reply: any = tools.find((t) => t.name === "reply");
      expect(Object.keys(reply.inputSchema.properties)).toEqual(expect.arrayContaining(["take", "confirm"]));
      expect(Object.keys(reply.inputSchema.properties)).not.toContain("context_id");
      const info = client.getInstructions() ?? "";
      expect(info).not.toContain("context_id");
      expect(info).not.toContain("list_contexts");
      expect(info).toContain("handover");
      expect(info).toContain('source="einweave"');
    });
  }, 40_000);
});

describe("the hold verbs, over HTTP", () => {
  test("list_threads(takeable) and take with no ref list the same numbered list; take N acts on the id; an online holder is asked about first", async () => {
    const h = holdApi();
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const listed = await text(client, "list_threads", { takeable: true });
      expect(listed).toContain("1. #general · \"Fix the build\" — unheld");
      expect(listed).toContain('2. #ops · "Review the PR" — held by "Bellman" (online)');
      expect(listed).toContain("3. #ops · \"Release notes\" — unheld, new posts in a channel you follow -- join #ops to take it");
      expect(h.calls.at(-1)!.path).toBe("/api/threads?takeable=1&include=channel");

      // A status and a connect in between must not move what "2" means (they used to rewrite the remembered list).
      await status(client);
      await connect(client, {});
      const asked = await text(client, "take", { ref: "2" });
      expect(asked).toContain('"Bellman" is online and working on this. Take it anyway?');
      expect(h.calls.at(-1)).toMatchObject({ method: "POST", path: `/api/threads/${T2}/hold`, body: { action: "take" } });

      const done = await text(client, "take", { ref: T2, confirm: true });
      expect(h.calls.at(-1)).toMatchObject({ path: `/api/threads/${T2}/hold`, body: { action: "take", confirm: true } });
      expect(done).toContain("now holds");

      const direct = await text(client, "take", { ref: "1" });
      expect(h.calls.at(-1)).toMatchObject({ path: `/api/threads/${T1}/hold`, body: { action: "take" } });
      expect(direct).toContain("now holds");
    }, { api: h.api });
  }, 60_000);

  test("scope: channel names become ids on the wire, status shows what the server stored, and a bad name changes nothing", async () => {
    const h = holdApi();
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const t = await text(client, "scope", { channels: "#general ops" });
      const put = h.calls.find((c) => c.method === "PUT")!;
      expect(put.body).toEqual({ mode: "channels", channelIds: [CH_GENERAL, CH_OPS] });
      expect(t).toContain("2 channel(s)");
      expect((await status(client)).scope).toEqual({ mode: "channels", channelIds: [CH_GENERAL, CH_OPS] });
      // The pane shows the channels by name: ui_state carries them beside the ids, fetching the map it lacks.
      const names = async () => ((await client.callTool({ name: "ui_state", arguments: {} })) as any).structuredContent.session.scope.channelNames;
      expect(await until(async () => JSON.stringify(await names()) === '["general","ops"]', 5_000)).toBe(true);
      const bad: any = await client.callTool({ name: "scope", arguments: { channels: "nope" } });
      expect(bad.isError).toBe(true);
      expect(h.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    }, { api: h.api, channels: CHANNELS });
  }, 60_000);

  test("list_sessions lists the agent's sessions", async () => {
    const h = holdApi();
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const t = await text(client, "list_sessions");
      expect(t).toContain(`"Bellman" — id ${SIB}, gateway, online, scope all channels\n   holds 1:\n   - "Review the PR" in #general: held since 2 h ago (taken)`);
      expect(h.calls.at(-1)!.path).toBe("/api/agents/agent-1/sessions");
    }, { api: h.api });
  }, 40_000);

  test("ui_state's Inbox reads the server's max page and follows the cursor: the longest-quiet thread (last in the server's order) leads", async () => {
    const h = holdApi({ paged: true });
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const w = ((await client.callTool({ name: "ui_state", arguments: {} })) as any).structuredContent.waiting;
      expect(w.top.map((t: any) => t.threadId)).toEqual([T4, T1, T3]);
      const reads = h.calls.filter((c) => c.path.startsWith("/api/threads?") && c.path.includes("takeable=1")).map((c) => new URLSearchParams(c.path.split("?")[1]));
      // status/connect glance at one page of 10 meanwhile; the Inbox's reads are the 50s.
      expect(reads.map((q) => [q.get("limit"), q.get("cursor")]).filter(([l]) => l === "50").slice(0, 2)).toEqual([["50", null], ["50", "p2"]]);
    }, { api: h.api });
  }, 60_000);

  test("status and a connect on a live window name the threads that need someone (the same list take N works on)", async () => {
    const h = holdApi();
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const s = await status(client);
      expect(s.threads_that_need_someone).toContain("- #general · \"Fix the build\" — unheld");
      expect(s.threads_that_need_someone).not.toContain("Review the PR"); // held by a live sibling: nobody needs to pick it up
      expect(await connect(client, {})).toContain("Threads that need someone");
      // Scope none (the default): nothing unheld is pushed, so the window is told how much waits.
      expect(s.threads_that_need_someone.split("\n")[0]).toBe("Scope none · 4 for you · 7 new in your channels · /einweave:take");
      expect(s.threads_that_need_someone).toContain("- #ops · \"Release notes\" — unheld, new posts in a channel you follow");
      expect(await connect(client, {})).toContain("Scope none · 4 for you · 7 new in your channels · /einweave:take");
      // A glance is not a list to pick from: take lists, and only THEN do numbers mean something.
      expect(await text(client, "take", { ref: "1" })).toContain("There is no 1");
      await text(client, "take", {});
      await text(client, "take", { ref: "1" });
      expect(h.calls.at(-1)).toMatchObject({ path: `/api/threads/${T1}/hold` });
    }, { api: h.api });
  }, 60_000);
});

describe("the scope-none notice with nothing new in followed channels", () => {
  test("drops the channel segment instead of saying 0", async () => {
    const h = holdApi({ channelCount: 0 });
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      expect((await status(client)).threads_that_need_someone.split("\n")[0]).toBe("Scope none · 4 for you · /einweave:take");
    }, { api: h.api });
  }, 40_000);
});

describe("an older server (no include=channel)", () => {
  test("the notice falls back to the first-page unowned count", async () => {
    const h = holdApi({ oldServer: true });
    await setup({}, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const s = await status(client);
      expect(s.threads_that_need_someone.split("\n")[0]).toBe("Scope none · 1 unowned · /einweave:take");
      expect(s.threads_that_need_someone).not.toContain("Release notes");
    }, { api: h.api });
  }, 40_000);
});

describe("hold_update is a status, not a turn", () => {
  test("it keeps `holds` current and never reaches the model", async () => {
    await setup({}, async (client, notices, stub) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      expect((await status(client)).holds).toEqual([T1]);
      const before = notices().length;
      const push = (payload: unknown) => { for (const ws of stub.sockets) ws.send(JSON.stringify({ v: 2, type: "hold_update", payload })); };
      const me = (await status(client)).context_id;
      push({ threadId: T2, agentId: "agent-1", holder: { id: me, name: "me", online: true, parked: false }, via: "take", by: { principalId: "agent-1", sessionId: me } });
      expect(await until(async () => ((await status(client)).holds as string[]).includes(T2), 5_000)).toBe(true);
      push({ threadId: T1, agentId: "agent-1", holder: { id: SIB, name: "Bellman", online: true, parked: false }, via: "handover", by: { principalId: "agent-1", sessionId: me } });
      expect(await until(async () => !((await status(client)).holds as string[]).includes(T1), 5_000)).toBe(true);
      expect((await status(client)).holds).toEqual([T2]);
      await Bun.sleep(300);
      expect(notices().slice(before)).toEqual([]); // no model turn, no notice
    }, { holds: [T1] });
  }, 60_000);
});

describe("EINWEAVE_CHANNELS is the starting scope (RFC-028 D6)", () => {
  test("names and ids become the scope in the first auth frame; an unknown name is told, not widened", async () => {
    // `GENERAL`: any case (names are one regardless of case, server 0018).
    await setup({ EINWEAVE_CHANNELS: `GENERAL, ${CH_OPS},nope` }, async (client, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_GENERAL, CH_OPS] } });
      expect(await until(() => notices().some((n) => n.includes("EINWEAVE_CHANNELS names channel(s)")), 10_000)).toBe(true);
      expect(notices().find((n) => n.includes("EINWEAVE_CHANNELS"))).toContain("nope");
      expect(await until(async () => (await status(client)).websocket === "connected", 10_000)).toBe(true);
      expect((await status(client)).scope).toEqual({ mode: "channels", channelIds: [CH_GENERAL, CH_OPS] });
    }, { channels: CHANNELS });
  }, 60_000);

  test("if NO EINWEAVE_CHANNELS name resolves, the starting scope is none -- loudly -- never all", async () => {
    await setup({ EINWEAVE_CHANNELS: "nope,nada" }, async (_c, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "none" } });
      expect(await until(() => notices().some((n) => n.includes("scope NONE")), 10_000)).toBe(true);
    }, { channels: CHANNELS });
  }, 60_000);

  test("no EINWEAVE_CHANNELS: a work session starts with scope none (it takes no unheld work); a gateway sends no scope", async () => {
    await setup({}, async (_c, _n, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "none" } });
    }, { channels: CHANNELS });
    await setup({ EINWEAVE_CHANNELS: "general", EINWEAVE_CONNECTION_KIND: "gateway" }, async (_c, _n, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "gateway" });
    }, { channels: CHANNELS });
  }, 60_000);

  test("the scope-none line appears only when the scope is none: a session scoped to channels gets the list without it", async () => {
    const h = holdApi();
    await setup({ EINWEAVE_CHANNELS: "general" }, async (client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      const s = await status(client);
      expect(s.threads_that_need_someone).toContain("- #general · \"Fix the build\" — unheld");
      expect(s.threads_that_need_someone).not.toContain("Scope none");
      expect(await connect(client, {})).not.toContain("Scope none");
    }, { api: h.api, channels: CHANNELS });
  }, 40_000);

  test("a scope a person set with the scope tool is not put back by a later reopen", async () => {
    const h = holdApi();
    await setup({ EINWEAVE_CHANNELS: "general" }, async (client, _n, stub) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 15_000)).toBe(true);
      await text(client, "scope", { channels: "ops" });
      await connect(client, { kind: "gateway" }); // a reopen: the frame must not carry the environment's scope again
      expect(await until(() => stub.stats.authDeclared.length >= 2, 15_000)).toBe(true);
      expect(await until(async () => (await status(client)).websocket === "connected", 10_000)).toBe(true);
      await connect(client, { kind: "session" });
      expect(await until(() => stub.stats.authDeclared.length >= 3, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toMatchObject({ scope: { mode: "channels", channelIds: [CH_GENERAL] } });
      expect(stub.stats.authDeclared[1]).toEqual({ kind: "gateway" });
      expect(stub.stats.authDeclared[2]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_OPS] } }); // the person's, said again
    }, { api: h.api, channels: CHANNELS });
  }, 60_000);
});

describe("H1: a channel list that cannot be read is never 'no name resolves'", () => {
  const channelsApi = (failFirst: number) => {
    const state = { calls: 0, puts: [] as any[] };
    const api = async (req: Request, url: URL): Promise<Response | undefined> => {
      if (url.pathname === "/api/channels") {
        state.calls++;
        return state.calls <= failFirst ? new Response("boom", { status: 500 }) : Response.json({ channels: channelListAnswer(CHANNELS, url) });
      }
      if (req.method === "PUT" && url.pathname === "/api/sessions/me/scope") {
        const body = await req.json();
        state.puts.push(body);
        return Response.json({ scope: body });
      }
    };
    return { state, api };
  };

  test("one failed read is retried before the first connect: the first frame carries channels:[general], no notice", async () => {
    const c = channelsApi(1);
    await setup({ EINWEAVE_CHANNELS: "general" }, async (_c, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 20_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_GENERAL] } });
      expect(notices().filter((n) => n.includes("cannot see"))).toEqual([]);
    }, { api: c.api });
  }, 60_000);

  test("a list that stays unreadable connects with NO scope (never none), then sets channels:[general] once it loads", async () => {
    const c = channelsApi(4); // the 3 start-up tries fail; the 4th read (the deferred one) answers
    await setup({ EINWEAVE_CHANNELS: "general" }, async (client, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 30_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session" }); // not {mode:"none"}
      expect(await until(() => c.state.puts.length >= 1, 30_000)).toBe(true);
      expect(c.state.puts[0]).toEqual({ mode: "channels", channelIds: [CH_GENERAL] });
      expect(await until(async () => (await status(client)).scope?.mode === "channels", 5_000)).toBe(true);
      expect(notices().filter((n) => n.includes("cannot see"))).toEqual([]);
      // Never silent: until the list loaded this window was receiving ALL channels, and the model was told so.
      expect(notices().some((n) => n.includes("ALL channels") && n.includes("could not be read"))).toBe(true);
    }, { api: c.api });
  }, 90_000);

  test("a 200 that is not a channel list (`{}`) is no answer: the first frame has no scope, never mode none", async () => {
    let calls = 0;
    const api = async (_req: Request, url: URL): Promise<Response | undefined> => {
      if (url.pathname !== "/api/channels") return undefined;
      calls++;
      return calls <= 3 ? Response.json({}) : Response.json({ channels: channelListAnswer(CHANNELS, url) });
    };
    await setup({ EINWEAVE_CHANNELS: "general" }, async (_c, _n, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 30_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session" });
    }, { api });
  }, 60_000);

  // Red: resolve a name from the unfiltered list → late is missing. The names are asked at once, so no answer may depend
  // on which comes first.
  test("a name is asked of the server by itself: one the unfiltered list lacks (a channel created since) still resolves", async () => {
    const LATE = "02000000-0000-7000-8000-0000000000cc";
    const api = async (_req: Request, url: URL): Promise<Response | undefined> => {
      if (url.pathname !== "/api/channels") return undefined;
      return Response.json({ channels: channelListAnswer(url.searchParams.has("name") ? [...CHANNELS, { id: LATE, name: "late" }] : CHANNELS, url) });
    };
    await setup({ EINWEAVE_CHANNELS: "general,late" }, async (_c, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 30_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_GENERAL, LATE] } });
      expect(notices().filter((n) => n.includes("cannot see"))).toEqual([]);
    }, { api });
  }, 60_000);

  test("after a SUCCESSFUL load a UUID that is not one of this agent's channels is named, not sent", async () => {
    const stranger = "09999999-0000-7000-8000-000000000001";
    await setup({ EINWEAVE_CHANNELS: `general,${stranger}` }, async (_c, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 20_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_GENERAL] } });
      expect(await until(() => notices().some((n) => n.includes(stranger)), 10_000)).toBe(true);
    }, { channels: CHANNELS });
  }, 60_000);

  test("more channels than a scope can hold is refused locally, with a message, and no scope is sent", async () => {
    const many = Array.from({ length: 201 }, (_, i) => `c${i}`).join(",");
    await setup({ EINWEAVE_CHANNELS: many }, async (_c, notices, stub) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 20_000)).toBe(true);
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session" });
      expect(await until(() => notices().some((n) => n.includes("at most 200")), 10_000)).toBe(true);
    }, { channels: CHANNELS });
  }, 60_000);
});

describe("H3: a scope a person set survives a restart; a new conversation starts from EINWEAVE_CHANNELS", () => {
  test("EINWEAVE_CHANNELS=general, scope set to ops, a new process with the same dir and key declares ops", async () => {
    const h = holdApi();
    const stub = startAuthStub({ api: h.api, channels: CHANNELS });
    const dir = mkdtempSync(join(tmpdir(), "h3-"));
    try {
      await enrolledProfile(stub, dir);
      await withPlugin(stub, dir, { EINWEAVE_CHANNELS: "general" }, async (client) => {
        expect(await until(() => stub.stats.authDeclared.length >= 1, 20_000)).toBe(true);
        expect(stub.stats.authDeclared[0]).toMatchObject({ scope: { mode: "channels", channelIds: [CH_GENERAL] } });
        expect(await until(async () => (await status(client)).websocket === "connected", 10_000)).toBe(true);
        await text(client, "scope", { channels: "ops" });
      });
      const before = stub.stats.authDeclared.length;
      await withPlugin(stub, dir, { EINWEAVE_CHANNELS: "general" }, async () => {
        expect(await until(() => stub.stats.authDeclared.length > before, 20_000)).toBe(true);
        expect(stub.stats.authDeclared[before]).toEqual({ kind: "session", scope: { mode: "channels", channelIds: [CH_OPS] } });
      });
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
