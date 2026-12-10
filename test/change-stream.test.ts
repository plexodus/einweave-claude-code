/**
 * RFC-032 D8 (0.57.0): the change stream reaches what this window caches.
 *
 * The real plugin over stdio against the auth stub, which answers like the server (`changeStream`):
 *   - `authenticated` carries a cursor;
 *   - an auth with none it issued is told to resync;
 *   - `pushChange` / `pushResync` send the frames.
 *
 * What is pinned:
 *   - a channel change reloads the shown names (and a load that ran before it does not count);
 *   - `resync` reloads everything;
 *   - losing a channel is told to the model once, and never for the agent's own act;
 *   - the own `agent` row renames the agent;
 *   - `workspace_settings` drops the cached workspace;
 *   - the cursor is the grant's, stored across a restart.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuthStub } from "./agent-auth-stub";
import { enrolledProfile } from "./key-fixtures";
import { withPlugin, until } from "./plugin-harness";

const DEV = "01a11c21-175f-7000-9449-f0a071183001";
const LOBBY = "01a11c21-175f-7000-9449-f0a071183002";
const THREAD = "01a11c21-175f-7000-9449-f0a0711830aa";
const MANAGER = "01a11c21-175f-7000-9449-f0a0711830bb";
const NEW = "01a11c21-175f-7000-9449-f0a071183003";
const THREAD2 = "01a11c21-175f-7000-9449-f0a0711830ab";

type Ctx = {
  stub: ReturnType<typeof startAuthStub>;
  channels: { id: string; name: string; visibility: string }[];
  agents: { id: string; name: string; handle: string | null }[];
  workspace: { itemPrefix: string };
  calls: string[];
  /** Held: the next `/api/me/workspace` (after reading the prefix) and the next whole channel list wait for it. */
  holdWorkspace: Promise<void> | null;
  holdList: Promise<void> | null;
  /** The whole channel list answers a 200 that is not a list (a proxy page) while set. */
  brokenList: boolean;
  /** `?name=` lookups that answer 500 before the real answer, per name. */
  nameFailures: Record<string, number>;
};

async function run(fn: (c: any, notices: () => string[], ctx: Ctx, dir: string) => Promise<void>, opts: { dir?: string; init?: (ctx: Ctx) => void } = {}) {
  const ctx = {
    channels: [
      { id: DEV, name: "dev", visibility: "private" },
      { id: LOBBY, name: "lobby", visibility: "public" },
    ],
    agents: [{ id: "agent-1", name: "Agent", handle: "agent" }],
    workspace: { itemPrefix: "EW" },
    calls: [] as string[],
    holdWorkspace: null,
    holdList: null,
    brokenList: false,
    nameFailures: {},
  } as Ctx;
  opts.init?.(ctx);
  ctx.stub = startAuthStub({
    changeStream: true,
    channels: ctx.channels,
    api: async (req, url) => {
      ctx.calls.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/api/agents") return Response.json({ agents: ctx.agents });
      const asked = url.searchParams.get("name");
      if (url.pathname === "/api/channels" && asked !== null && (ctx.nameFailures[asked] ?? 0) > 0) {
        ctx.nameFailures[asked]!--;
        return new Response("restarting", { status: 500 });
      }
      if (url.pathname === "/api/channels" && asked === null && ctx.brokenList) return Response.json({});
      if (url.pathname === "/api/channels" && !url.searchParams.has("name") && ctx.holdList) {
        const hold = ctx.holdList;
        ctx.holdList = null;
        const answer = ctx.channels.map((c) => ({ ...c })); // read now, answered later
        await hold;
        return Response.json({ channels: answer });
      }
      if (url.pathname === "/api/me/workspace") {
        const body = { workspaceId: "ws-1", webUrl: null, links: null, itemPrefix: ctx.workspace.itemPrefix, itemPrefixAliases: [] };
        const hold = ctx.holdWorkspace;
        ctx.holdWorkspace = null;
        if (hold) await hold;
        return Response.json(body);
      }
      const t = url.pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (t && t[1] === THREAD2) return Response.json({ thread: { id: THREAD2, channelId: NEW }, messages: [] });
      // GET /api/channels/:id as the server answers it: the row for a channel the agent reads, else 404.
      const one = url.pathname.match(/^\/api\/channels\/([0-9a-f-]{36})$/);
      if (one && req.method === "GET") {
        const ch = ctx.channels.find((c) => c.id === one[1]);
        return ch && ch.visibility === "public" ? Response.json({ channel: ch }) : Response.json({ error: "Channel not found" }, { status: 404 });
      }
      if (url.pathname === `/api/channels/${NEW}/audience`) return Response.json({ visibility: "public", workspace: "ws" });
      if (url.pathname === "/api/threads/keys") {
        const key = (url.searchParams.get("keys") ?? "").toUpperCase();
        // The server resolves a retired prefix too: what is pinned is which keys the CLIENT parses as keys.
        const items = /^(EW|XY)-7$/.test(key) ? { [key]: { threadId: THREAD, key, title: "Bug", kind: "bug", status: "todo", channelId: DEV, archived: false } } : {};
        return Response.json({ workspaceId: url.searchParams.get("workspace"), items });
      }
      if (url.pathname === `/api/threads/${THREAD}/answer`) return Response.json({ ok: true, threadId: THREAD, messageId: MESSAGE });
      return undefined;
    },
  });
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "change-"));
  try {
    await enrolledProfile(ctx.stub, dir);
    await withPlugin(ctx.stub, dir, { EINWEAVE_CHANNELS: "dev,lobby" }, (c, n) => fn(c, n, ctx, dir));
  } finally {
    ctx.stub.stop();
    if (!opts.dir) rmSync(dir, { recursive: true, force: true });
  }
}
const MESSAGE = "01a11c21-175f-7000-9449-f0a0711830cc";

async function ui(client: any): Promise<any> {
  const r: any = await client.callTool({ name: "ui_state", arguments: {} });
  return r.structuredContent;
}
const shownNames = async (c: any) => (await ui(c))?.session?.scope?.channelNames ?? null;
const namesAre = (c: any, want: string[]) => until(async () => JSON.stringify(await shownNames(c)) === JSON.stringify(want), 8000);

describe("RFC-032 change stream (0.57.0)", () => {
  test("declares nothing for it (SDK 0.51), sends an empty cursor first; a channel change reloads the shown names; a resync reloads them all", async () => {
    await run(async (c, _n, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      expect(ctx.stub.stats.authCapabilities[0]).not.toContain("change");
      expect(ctx.stub.stats.authChangeCursors[0]).toBe("");

      // Renamed on the server: nothing tells the window but the change (the map holds the name; no miss reloads it).
      ctx.channels[0]!.name = "dev-renamed";
      await Bun.sleep(300);
      expect(await shownNames(c)).toEqual(["dev", "lobby"]);
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "upsert" });
      expect(await namesAre(c, ["dev-renamed", "lobby"])).toBe(true);

      ctx.channels[1]!.name = "lobby-2";
      await Bun.sleep(300);
      expect(await shownNames(c)).toEqual(["dev-renamed", "lobby"]);
      ctx.stub.pushResync("gap");
      expect(await namesAre(c, ["dev-renamed", "lobby-2"])).toBe(true);
    });
  }, 60_000);

  test("losing a channel is told once, with who; a public one stays readable; never `left` nor the agent's own act", async () => {
    await run(async (c, notices, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      const lost = () => notices().filter((t) => t.includes("removed you") || t.includes("no longer have access") || t.includes("made private"));

      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "delete", id: "R".repeat(22), reason: "removed", hint: { name: "dev" }, by: { principalId: MANAGER, name: "@z" } });
      expect(await until(() => lost().length === 1, 5000)).toBe(true);
      expect(lost()[0]).toBe("einweave: @z removed you from #dev. You can no longer read or post there.");

      // The same change again (a resume is inclusive): not told twice.
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "delete", id: "R".repeat(22), reason: "removed", hint: { name: "dev" }, by: { principalId: MANAGER, name: "@z" } });
      // Its own leave, and a removal it made itself: nothing.
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "delete", reason: "left", by: { principalId: "agent-1", name: "@agent" } });
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "delete", reason: "removed", by: { principalId: "agent-1", name: "@agent" } });
      // A public channel, named from what the window knew (no hint): still readable.
      ctx.stub.pushChange({ entity: "channel", entityId: LOBBY, op: "delete", reason: "removed", by: { principalId: MANAGER, name: "@z" } });
      expect(await until(() => lost().length === 2, 5000)).toBe(true);
      await Bun.sleep(300);
      expect(lost()).toEqual([
        "einweave: @z removed you from #dev. You can no longer read or post there.",
        "einweave: @z removed you as a member of #lobby. Its messages no longer reach you. It is public, so read_messages still reads it.",
      ]);
      // A new Session (another kind is another socket): its SDK has not seen the change, this window has.
      await c.callTool({ name: "connect", arguments: { kind: "gateway" } });
      expect(await until(() => ctx.stub.stats.authDeclared.length >= 2, 8000)).toBe(true);
      await Bun.sleep(200);
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "delete", id: "R".repeat(22), reason: "removed", hint: { name: "dev" }, by: { principalId: MANAGER, name: "@z" } });
      ctx.stub.pushChange({ entity: "channel", entityId: LOBBY, op: "delete", id: "S".repeat(22), reason: "removed", by: { principalId: MANAGER, name: "@z" } });
      expect(await until(() => lost().length === 3, 5000)).toBe(true);
      await Bun.sleep(300);
      expect(lost()).toHaveLength(3);
    });
  }, 60_000);

  test("a load that started before the change never puts back the older list", async () => {
    await run(async (c, _n, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      await Bun.sleep(5_200); // past the lazy loads' floor
      let release!: () => void;
      ctx.holdList = new Promise<void>((r) => (release = r));
      const reading = c.callTool({ name: "who_can_see", arguments: { thread_id: THREAD2 } }); // a miss: a lazy load, held
      expect(await until(() => ctx.holdList === null, 5000)).toBe(true);
      ctx.channels[0]!.name = "dev-2";
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "upsert" });
      expect(await namesAre(c, ["dev-2", "lobby"])).toBe(true);
      release(); // the older list answers last
      await reading;
      await Bun.sleep(300);
      expect(await shownNames(c)).toEqual(["dev-2", "lobby"]);
    });
  }, 60_000);

  test("a change during the FIRST load is not lost", async () => {
    let release!: () => void;
    await run(
      async (c, _n, ctx) => {
        // The first list request (the pane naming its scope) read the names before the change, and is held.
        expect(await until(async () => (await ui(c))?.session?.scope !== undefined && ctx.holdList === null, 8000)).toBe(true);
        ctx.channels[0]!.name = "dev-2";
        ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "upsert" });
        await Bun.sleep(300);
        release();
        expect(await namesAre(c, ["dev-2", "lobby"])).toBe(true);
      },
      { init: (ctx) => void (ctx.holdList = new Promise<void>((r) => (release = r))) }
    );
  }, 60_000);

  test("a reload takes an empty list as it is: the last channel lost", async () => {
    await run(async (c, _n, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      ctx.channels.splice(0, ctx.channels.length);
      ctx.stub.pushChange({ entity: "channel_members", entityId: DEV, op: "delete" });
      expect(await namesAre(c, [null, null] as any)).toBe(true);
    });
  }, 60_000);

  test("a reload that keeps failing never stalls a reader", async () => {
    await run(async (c, _n, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      ctx.brokenList = true;
      ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "upsert" });
      await Bun.sleep(300); // the first reload failed: backing off
      const t0 = Date.now();
      await c.callTool({ name: "who_can_see", arguments: { thread_id: THREAD2 } }); // a miss
      expect(Date.now() - t0).toBeLessThan(1500);
    });
  }, 60_000);

  test("EINWEAVE_CHANNELS: a name whose lookup fails once is asked again on its own", async () => {
    await run(
      async (_c, _n, ctx) => {
        expect(await until(() => ctx.stub.stats.authDeclared.length >= 1, 8000)).toBe(true);
        expect(ctx.stub.stats.authDeclared[0]!.scope).toEqual({ mode: "channels", channelIds: [DEV, LOBBY] });
      },
      { init: (ctx) => void (ctx.nameFailures = { dev: 1 }) }
    );
  }, 60_000);

  test("its own `agent` row renames the agent", async () => {
    await run(async (c, _n, ctx) => {
      expect(await until(async () => (await ui(c))?.session?.agent === "Agent", 8000)).toBe(true);
      ctx.agents[0]!.name = "Renamed";
      ctx.stub.pushChange({ entity: "agent", entityId: "agent-1", op: "upsert" });
      expect(await until(async () => (await ui(c))?.session?.agent === "Renamed", 5000)).toBe(true);
    });
  }, 60_000);

  // No plugin path reads `itemPrefix` today (a typed key is resolved by the server whatever its prefix), so what is
  // pinned is the cache itself: after `workspace_settings` it holds the settings as they are now.
  test("`workspace_settings` drops the cached workspace: the next read asks again", async () => {
    await run(async (c, _n, ctx) => {
      const answer = (key: string) => c.callTool({ name: "mark_answer", arguments: { thread_id: key, message_id: MESSAGE } });
      expect(await until(async () => (await ui(c))?.session?.agent === "Agent", 8000)).toBe(true);
      expect((await answer("EW-7")).isError).toBeFalsy();
      expect(ctx.calls.filter((x) => x === "GET /api/me/workspace")).toHaveLength(1);

      ctx.workspace.itemPrefix = "XY";
      ctx.stub.pushChange({ entity: "workspace_settings", entityId: "01a11c21-175f-7000-9449-f0a0711830dd", op: "upsert" });
      await Bun.sleep(300);
      expect((await answer("XY-7")).isError).toBeFalsy();
      expect(ctx.calls.filter((x) => x === "GET /api/me/workspace")).toHaveLength(2);
      expect((await answer("XY-7")).isError).toBeFalsy();
      expect(ctx.calls.filter((x) => x === "GET /api/me/workspace")).toHaveLength(2); // kept again
    });
  }, 60_000);

  test("a fetch of the workspace that started before `workspace_settings` is not kept", async () => {
    await run(async (c, _n, ctx) => {
      const answer = (key: string) => c.callTool({ name: "mark_answer", arguments: { thread_id: key, message_id: MESSAGE } });
      expect(await until(async () => (await ui(c))?.session?.agent === "Agent", 8000)).toBe(true);
      let release!: () => void;
      ctx.holdWorkspace = new Promise<void>((r) => (release = r));
      const early = answer("EW-7"); // reads prefix EW, then waits
      expect(await until(() => ctx.calls.includes("GET /api/me/workspace"), 5000)).toBe(true);
      ctx.workspace.itemPrefix = "XY";
      ctx.stub.pushChange({ entity: "workspace_settings", entityId: "01a11c21-175f-7000-9449-f0a0711830dd", op: "upsert" });
      await Bun.sleep(300); // the change is handled while the fetch waits
      release();
      expect((await early).isError).toBeFalsy();
      expect((await answer("XY-7")).isError).toBeFalsy();
      // What the early fetch read is from before the change: the next read asks again.
      expect(ctx.calls.filter((x) => x === "GET /api/me/workspace")).toHaveLength(2);
    });
  }, 60_000);

  test("a reader that misses a name waits for the reload a change asked for", async () => {
    await run(async (c, _n, ctx) => {
      expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
      // Added to a new channel: the reload it asks for is slow; a reader names the channel before it lands.
      let release!: () => void;
      ctx.holdList = new Promise<void>((r) => (release = r));
      ctx.channels.push({ id: NEW, name: "fresh", visibility: "public" });
      ctx.stub.pushChange({ entity: "channel", entityId: NEW, op: "upsert" });
      expect(await until(() => ctx.holdList === null, 5000)).toBe(true); // the reload is in flight
      setTimeout(() => release(), 300);
      const r: any = await c.callTool({ name: "who_can_see", arguments: { thread_id: THREAD2 } });
      expect(JSON.parse(r.content[0].text).subject).toBe(`thread ${THREAD2} (#fresh)`);
    });
  }, 60_000);

  test("the cursor is stored for the grant: a restart sends the last one taken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "change-"));
    try {
      await run(
        async (c, _n, ctx) => {
          expect(await namesAre(c, ["dev", "lobby"])).toBe(true);
          ctx.channels[0]!.name = "dev-2";
          ctx.stub.pushChange({ entity: "channel", entityId: DEV, op: "upsert" });
          expect(await namesAre(c, ["dev-2", "lobby"])).toBe(true);
          await c.close();
          // Same profile, a new process: the stored cursor is presented, so no resync is owed.
          await withPlugin(ctx.stub, dir, { EINWEAVE_CHANNELS: "dev,lobby" }, async () => {
            expect(await until(() => ctx.stub.stats.authChangeCursors.length >= 2, 8000)).toBe(true);
          });
          expect(ctx.stub.stats.authChangeCursors.at(-1)).toBe("c1");
        },
        { dir }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
