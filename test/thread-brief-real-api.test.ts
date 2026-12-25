/**
 * Thread brief, step 2b (design 2026-12-10): `take` hands the session the thread's brief, against the real API.
 * The brief's folded rows (owed, shown in full) are acked by the take (✓✓ `seen`) and never pushed as well; the
 * read run is marked; `brief: false` takes as before; `read_thread` marks only after its build.
 *
 * Runs when EINWEAVE_API_DIR points at a bridge `packages/api` checkout with the brief (>= ba1720a2) and the test
 * Postgres is up (refuses to skip when the dir is set).
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const API_DIR = process.env.EINWEAVE_API_DIR ?? "";
const HAVE_SERVER = !!API_DIR && (await Bun.file(join(API_DIR, "src/index.ts")).exists().catch(() => false));
const ADMIN_URL = process.env.EINWEAVE_TEST_PG_ADMIN_URL ?? "postgres://bridge:bridge-test-not-a-secret@127.0.0.1:5433/bridge";
async function pgReachable(): Promise<boolean> {
  try {
    const probe = new Bun.SQL(ADMIN_URL);
    await probe`SELECT 1`;
    await probe.close();
    return true;
  } catch {
    return false;
  }
}
const HAVE_PG = HAVE_SERVER ? await pgReachable() : false;
if (process.env.EINWEAVE_API_DIR && !HAVE_SERVER) throw new Error(`EINWEAVE_API_DIR=${process.env.EINWEAVE_API_DIR} has no src/index.ts. Refusing to skip.`);
if (process.env.EINWEAVE_API_DIR && !HAVE_PG) throw new Error(`EINWEAVE_API_DIR is set but Postgres is not reachable at ${ADMIN_URL.replace(/:[^:@/]*@/, ":***@")}. Refusing to skip.`);

const SERVER_TS = join(import.meta.dir, "..", "server.ts");
const HOOK_TS = join(import.meta.dir, "..", "hooks", "session-map.ts");
const SEED_TS = join(import.meta.dir, "fixtures", "real-api-seed.ts");
const AUTH_SECRET = "test-secret-at-least-32-characters-long";
const CHANNEL = "brief";

let dbName = "";
let dbUrl = "";
let admin: InstanceType<typeof Bun.SQL> | null = null;
let seed: { cookie: string; userId: string; agentId: string; tenantId: string; keys: string[] } = { cookie: "", userId: "", agentId: "", tenantId: "", keys: [] };
let apiProc: ReturnType<typeof Bun.spawn> | null = null;
let apiLog = "";
let apiUrl = "";

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function startApi(): Promise<void> {
  const port = await freePort();
  apiUrl = `http://127.0.0.1:${port}`;
  apiProc = Bun.spawn(["bun", join(API_DIR, "src/index.ts")], {
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PORT: String(port),
      EINWEAVE_PUBLIC_URL: apiUrl,
      FORGE_OIDC_CLIENT_SECRET: "x",
      BETTER_AUTH_SECRET: AUTH_SECRET,
      // The API refuses to boot without its rate-key secret (go-live P0 1c-ii).
      EINWEAVE_RATE_KEY_SECRET: "test-rate-key-secret-at-least-32-chars",
      NODE_ENV: "test",
      ANON_BURST: "1000",
      OPENCLAW_GATEWAY_URL: "http://127.0.0.1:1",
      EINWEAVE_SHUTDOWN_GRACE_MS: "150",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const s of [apiProc.stdout, apiProc.stderr]) {
    void (async () => {
      const dec = new TextDecoder();
      for await (const c of s as any) apiLog += dec.decode(c);
    })();
  }
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${apiUrl}/api/health`)).ok) return;
    } catch {}
    await Bun.sleep(250);
  }
  throw new Error(`bridge API did not start:\n${apiLog.slice(-3000)}`);
}

async function until(pred: () => boolean | Promise<boolean>, ms: number, stepMs = 100): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await Bun.sleep(stepMs);
  }
  return !!(await pred());
}


/** The workspace owner (a person, cookie session). */
async function human(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${apiUrl}${path}`, {
    method,
    headers: { Cookie: seed.cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function q(sql: string, params: unknown[] = []): Promise<any[]> {
  const db = new Bun.SQL(dbUrl);
  try {
    return await db.unsafe(sql, params as any[]);
  } finally {
    await db.close();
  }
}

describe.skipIf(!HAVE_SERVER || !HAVE_PG)("thread brief: take against the real API", () => {
  let dir = "";
  let client: Client;
  let log = "";
  let channelId = "";
  const notices: Array<{ content: string; id: string | undefined }> = [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: String(r.content?.[0]?.text ?? "") };
  };
  const connected = async () => JSON.parse((await call("status", { local: true })).text).websocket === "connected";
  const bodyOf = (text: string) => JSON.parse(text.slice(text.indexOf("{")));

  beforeAll(async () => {
    dbName = `bridge_plugin_brief_${Date.now()}_${process.pid}`;
    admin = new Bun.SQL(ADMIN_URL);
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    dbUrl = ADMIN_URL.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
    const r = Bun.spawnSync(["bun", SEED_TS, API_DIR, AUTH_SECRET], { env: { ...process.env, DATABASE_URL: dbUrl } });
    if (r.exitCode !== 0) throw new Error(`seed failed:\n${r.stderr.toString().slice(-3000)}`);
    seed = JSON.parse(r.stdout.toString().trim().split("\n").pop()!);
    await startApi();
    channelId = (await human("POST", "/api/channels", { name: CHANNEL, visibility: "public" })).id;

    dir = mkdtempSync(join(tmpdir(), "brief-real-"));
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", `pid-${process.pid}.json`), JSON.stringify({ sessionId: "brief-c1", source: "startup", claudePid: process.pid, procStart: "", updatedAt: new Date().toISOString() }));
    const transport = new StdioClientTransport({
      command: "bun",
      args: [SERVER_TS],
      env: {
        ...process.env,
        EINWEAVE_API_URL: apiUrl,
        EINWEAVE_AUTOCONNECT: "1",
        EINWEAVE_BROWSER: "none",
        EINWEAVE_STATE_DIR: dir,
        CLAUDE_PLUGIN_DATA: dir,
        CLAUDE_PROJECT_DIR: dir,
        CLAUDE_CODE_SSE_PORT: "",
        CLAUDE_CODE_SESSION_ID: "brief-c1",
        EINWEAVE_ENROLMENT_KEY: seed.keys[0]!,
        EINWEAVE_TEST: "1",
        // Pushes: 800 ms before their last check, then 4000 ms in the model's notify. A brief's render: 2500 ms, so a
        // push that reached notify before a take's render is still there when the render looks (mid-push test).
        EINWEAVE_TEST_BRIEF_RENDER_DELAY_MS: "2500",
        EINWEAVE_TEST_PUSH_DELAY_MS: "800",
        EINWEAVE_TEST_NOTIFY_DELAY_MS: "4000",
      } as Record<string, string>,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (b: Buffer) => (log += b.toString()));
    client = new Client({ name: "brief-real-api", version: "0" }, { capabilities: {} });
    client.fallbackNotificationHandler = async (n: any) => {
      if (typeof n?.params?.content === "string") notices.push({ content: n.params.content, id: n.params.meta?.message_id });
    };
    await client.connect(transport);
    expect(await until(connected, 20_000), `never authenticated:\n${log}`).toBe(true);
    expect((await call("join_channel", { channel_id: CHANNEL })).isError).toBe(false);
    // Unheld work is not pushed here: what the person addresses to the agent stays owed until a take.
    expect((await call("scope", { channels: "none" })).isError).toBe(false);
  }, 90_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    apiProc?.kill();
    await apiProc?.exited;
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
      await admin.close().catch(() => {});
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("a take hands over the brief: the owed reply is shown in full and acked (seen), never pushed too; the run is marked", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "The deploy plan for Friday", title: "Deploy plan" });
    const tid = root.threadId as string;
    const context = await human("POST", `/api/threads/${tid}/messages`, { content: "Staging is green." });
    const owed = await human("POST", `/api/threads/${tid}/messages`, { content: "@me can you run the migration check?" });
    // Owed to the agent and NOT pushed (no holder, scope none).
    expect(await until(async () => (await q("SELECT state FROM deliveries WHERE message_id = $1 AND agent_id = $2", [owed.id, seed.agentId]))[0]?.state === "pending", 5_000)).toBe(true);
    const before = notices.length;

    const t = await call("take", { ref: tid });
    expect(t.isError, t.text).toBe(false);
    expect(t.text).toStartWith("This session now holds the thread. Its brief:");
    const b = bodyOf(t.text);
    expect(b.thread.title).toBe("Deploy plan");
    expect(b.thread.channel).toBe(`#${CHANNEL}`);
    expect(b.root.content).toBe("The deploy plan for Friday");
    const shown = b.replies.map((r: any) => [r.id, r.new === true]);
    expect(shown).toEqual([[context.id, false], [owed.id, true]]);
    expect(b.hint).toContain(`thread_id: "${tid}"`);

    // Acked by the take (the model has it): seen, not pending/sent — and not pushed as a channel message too.
    expect(await until(async () => (await q("SELECT state FROM deliveries WHERE message_id = $1 AND agent_id = $2", [owed.id, seed.agentId]))[0]?.state === "seen", 5_000), log.slice(-2000)).toBe(true);
    await Bun.sleep(500);
    expect(notices.slice(before).filter((n) => n.id === owed.id)).toEqual([]);
    // The read run is marked: the agent's position is the last reply shown in full.
    const cursor = await q("SELECT last_read_seq FROM thread_cursors WHERE thread_id = $1 AND principal_id = $2", [tid, seed.agentId]);
    expect(Number(cursor[0]?.last_read_seq)).toBe(Number(owed.seq));
  }, 60_000);

  test("take and read_thread raise the host's inline result cap (the brief runs to ~40 000 chars)", async () => {
    const tools = (await client.listTools()).tools;
    for (const name of ["take", "read_thread"]) {
      expect((tools.find((t) => t.name === name) as any)?._meta?.["anthropic/maxResultSizeChars"], name).toBe(100_000);
    }
  });

  test("the push gate: a reply that reaches this session while the take is in flight is shown only after the take's result", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "Gate thread", title: "Gate" });
    const tid = root.threadId as string;
    const taking = call("take", { ref: tid });
    // The take committed (this session holds it) while its render is held by the test knob (2500 ms).
    expect(await until(async () => (await q("SELECT 1 FROM thread_holds h JOIN agent_grants g ON g.id = h.session_id WHERE h.thread_id = $1 AND g.session_key = 'brief-c1'", [tid])).length === 1, 5_000)).toBe(true);
    const live = await human("POST", `/api/threads/${tid}/messages`, { content: "@me one more thing" });
    // Past the push's own delay (800 ms): without the gate it would have reached the model's notify by now.
    await Bun.sleep(1_500);
    expect(log, "shown inside the take's gate window").not.toContain(`notify held ${live.id}`);
    const t = await taking;
    expect(t.isError, t.text).toBe(false);
    // Either the brief folded it (committed before the build: shown there, new) or it is pushed after the take.
    const inBrief = bodyOf(t.text).replies.some((r: any) => r.id === live.id && r.new === true);
    if (!inBrief) expect(await until(() => log.includes(`notify held ${live.id}`), 20_000), "never pushed after the take").toBe(true);
  }, 60_000);

  test("a thread handed to this session while connected is told once, by id and title; a reconnect does not repeat it", async () => {
    // A second window of the same agent (its own installation) holds a thread...
    const dir2 = mkdtempSync(join(tmpdir(), "brief-real2-"));
    const t2 = new StdioClientTransport({
      command: "bun",
      args: [SERVER_TS],
      env: {
        ...process.env,
        EINWEAVE_API_URL: apiUrl,
        EINWEAVE_AUTOCONNECT: "1",
        EINWEAVE_BROWSER: "none",
        EINWEAVE_STATE_DIR: dir2,
        CLAUDE_PLUGIN_DATA: dir2,
        CLAUDE_PROJECT_DIR: dir2,
        CLAUDE_CODE_SSE_PORT: "",
        CLAUDE_CODE_SESSION_ID: "brief-c2",
        EINWEAVE_ENROLMENT_KEY: seed.keys[1]!,
        EINWEAVE_TEST: "1",
      } as Record<string, string>,
      stderr: "pipe",
    });
    const c2 = new Client({ name: "brief-real-api-2", version: "0" }, { capabilities: {} });
    try {
      await c2.connect(t2);
      const st2 = async () => JSON.parse(String(((await c2.callTool({ name: "status", arguments: { local: true } })) as any).content[0].text)).websocket === "connected";
      expect(await until(st2, 20_000), "second window never authenticated").toBe(true);
      const made: any = await c2.callTool({ name: "create_item", arguments: { channel_id: CHANNEL, kind: "discussion", title: "Handed thread" } });
      const tid = JSON.parse(String(made.content[0].text)).thread_id as string;
      // ...and the person (the agent's manager) hands it to this window's session.
      const mine = (await q("SELECT id FROM agent_grants WHERE session_key = 'brief-c1' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1"))[0]?.id;
      expect(mine).toBeTruthy();
      const before = notices.length;
      await human("POST", `/api/threads/${tid}/hold`, { action: "handover", to: mine, agentId: seed.agentId });
      const told = () => notices.slice(before).filter((n) => n.content.includes(tid));
      expect(await until(() => told().length === 1, 10_000), `not told:\n${log.slice(-2000)}`).toBe(true);
      expect(told()[0]!.content).toStartWith("einweave: another session handed this session a thread");
      expect(told()[0]!.content).toContain(`#${CHANNEL} "Handed thread" (${tid})`);
      // A reconnect repeats the move in `received`; it was told already.
      await call("disconnect");
      await call("connect");
      expect(await until(connected, 10_000)).toBe(true);
      await Bun.sleep(800);
      expect(told()).toHaveLength(1);
    } finally {
      await c2.close().catch(() => {});
      rmSync(dir2, { recursive: true, force: true });
    }
  }, 90_000);

  test("an entry acked while its push waits (read_deliveries here) is never pushed as well", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "Queue thread", title: "Queue" });
    const tid = root.threadId as string;
    expect((await call("take", { ref: tid, brief: false })).isError).toBe(false);
    const before = notices.length;
    const live = await human("POST", `/api/threads/${tid}/messages`, { content: "@me read me once" });
    // The push is held (test knob) after it reached this window; read_deliveries returns and acks it meanwhile.
    expect(await until(async () => (await q("SELECT state FROM deliveries WHERE message_id = $1 AND agent_id = $2", [live.id, seed.agentId]))[0]?.state === "sent", 5_000)).toBe(true);
    const r = await call("read_deliveries");
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain(live.id);
    // A later reply in the same queue reaching notify proves the acked one passed its last check (FIFO).
    const later = await human("POST", `/api/threads/${tid}/messages`, { content: "@me and this one" });
    expect(await until(() => log.includes(`notify held ${later.id}`), 30_000), "the later reply never reached notify").toBe(true);
    expect(log, "shown after read_deliveries acked it").not.toContain(`notify held ${live.id}`);
    expect(notices.slice(before).filter((n) => n.id === live.id)).toEqual([]);
  }, 60_000);

  test("a brief built while one of its owed replies is being pushed shows it as already shown, acks nothing, and it arrives once", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "Mid-push thread", title: "Mid-push" });
    const tid = root.threadId as string;
    expect((await call("take", { ref: tid, brief: false })).isError).toBe(false);
    const before = notices.length;
    const live = await human("POST", `/api/threads/${tid}/messages`, { content: "@me in flight" });
    // Past its last check, inside the model's notify (held 2500 ms): the take's brief folds it.
    expect(await until(() => log.includes(`notify held ${live.id}`), 30_000), "never reached notify").toBe(true);
    const t = await call("take", { ref: tid });
    expect(t.isError, t.text).toBe(false);
    const row = bodyOf(t.text).replies.find((r: any) => r.id === live.id);
    expect(row, t.text).toBeDefined();
    expect(row.already_shown, JSON.stringify(row)).toBeDefined();
    expect(row.new).toBeUndefined();
    expect(await until(() => notices.slice(before).some((n) => n.id === live.id), 15_000), "never pushed").toBe(true);
    await Bun.sleep(500);
    expect(notices.slice(before).filter((n) => n.id === live.id)).toHaveLength(1);
  }, 60_000);

  test("a take from the pane (a person's action on the mod socket) hands the model nothing, so it acks and marks nothing: the owed reply is pushed", async () => {
    // Plan 2026-12-17 step 0: the brief went to the PANE (which shows its first line), its rows were acked `seen`
    // and the run marked, and the model never got them. A person's press is not evidence the model has anything.
    let modSocket: unknown = null;
    for (const end = Date.now() + 15_000; Date.now() < end && typeof modSocket !== "string"; await Bun.sleep(200)) {
      modSocket = JSON.parse((await call("ui_state", {})).text).modSocket;
    }
    expect(typeof modSocket, "ui_state never carried a modSocket").toBe("string");
    const root = await human("POST", "/api/messages", { channelId, content: "Pane take thread", title: "Pane take" });
    const tid = root.threadId as string;
    const owed = await human("POST", `/api/threads/${tid}/messages`, { content: "@me please look at this" });
    expect(await until(async () => (await q("SELECT state FROM deliveries WHERE message_id = $1 AND agent_id = $2", [owed.id, seed.agentId]))[0]?.state === "pending", 5_000)).toBe(true);
    const before = notices.length;

    const res = await fetch(`http://einweave/tool/take`, { method: "POST", body: JSON.stringify({ ref: tid }), unix: modSocket as string } as RequestInit);
    expect(res.status).toBe(200);
    const text = ((await res.json()) as { content: { text: string }[] }).content[0]!.text;
    expect(text).toStartWith("This session now holds");
    expect(text).not.toContain("Its brief");

    // The model gets the owed reply as a channel message, by its id; nothing acked it for the model.
    expect(await until(() => notices.slice(before).some((n) => n.id === owed.id), 15_000), log.slice(-2000)).toBe(true);
    const state = (await q("SELECT state FROM deliveries WHERE message_id = $1 AND agent_id = $2", [owed.id, seed.agentId]))[0]?.state;
    expect(state).not.toBe("seen");
    const cursor = await q("SELECT last_read_seq FROM thread_cursors WHERE thread_id = $1 AND principal_id = $2", [tid, seed.agentId]);
    expect(cursor[0]?.last_read_seq ?? null).toBeNull();
  }, 60_000);

  test("brief: false takes as before; read_thread marks what it returned", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "Second thread", title: "Second" });
    const tid = root.threadId as string;
    const reply = await human("POST", `/api/threads/${tid}/messages`, { content: "a reply" });
    const t = await call("take", { ref: tid, brief: false });
    expect(t.isError, t.text).toBe(false);
    expect(t.text).toStartWith("This session now holds");
    expect(t.text).not.toContain("Its brief");
    const cursorBefore = await q("SELECT last_read_seq FROM thread_cursors WHERE thread_id = $1 AND principal_id = $2", [tid, seed.agentId]);
    expect(cursorBefore[0]?.last_read_seq ?? null).toBeNull();
    const r = await call("read_thread", { thread_id: tid });
    expect(r.isError, r.text).toBe(false);
    expect(JSON.parse(r.text).marked_read_up_to).toBe(Number(reply.seq));
  }, 60_000);

  // Query bar PR 5b: the stubs say what this plugin believes the server does; this is what it does.
  test("list_threads and the pane's channel tab against the server: the language, paging, channel-wide counts, similar titles, a refusal", async () => {
    const channel = "threads-list";
    const cid = (await human("POST", "/api/channels", { name: channel, visibility: "public" })).id as string;
    const ids: string[] = [];
    for (const title of ["Picker double fetch", "Nightly deploy fails", "Colour of the band"]) {
      ids.push((await human("POST", "/api/messages", { channelId: cid, content: `about: ${title}`, title })).threadId);
    }
    await human("POST", `/api/threads/${ids[2]}/resolve`, { reason: "done" });
    const list = async (args: Record<string, unknown>) => {
      const r = await call("list_threads", { channel_id: channel, ...args });
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text);
    };
    const got = (b: any) => b.threads.map((t: any) => t.thread_id).sort();

    const all = await list({});
    expect(all.channel_id).toBe(cid);
    expect(got(all)).toEqual([...ids].sort());
    expect(all.counts).toEqual({ open: 2, resolved: 1, unread: 3 });
    expect(all.hint).toContain("3 thread(s) in this channel have unread");

    const p1 = await list({ limit: 2 });
    expect(p1.next_cursor).toBeString();
    const p2 = await list({ limit: 2, cursor: p1.next_cursor });
    expect([...got(p1), ...got(p2)].sort()).toEqual([...ids].sort());
    expect([p2.next_cursor, "counts" in p2]).toEqual([null, false]);

    const open = await list({ query: "status:open deploy" });
    expect(got(open)).toEqual([ids[1]!]);
    expect(open.query).toMatchObject({ text: "deploy", filters: ["status:open"] });
    expect(open.hint).toContain("`similar`");

    // Read one: unread_only leaves the other two, ANDed with a query.
    expect((await call("read_thread", { thread_id: ids[0] })).isError).toBe(false);
    expect(got(await list({ unread_only: true }))).toEqual([ids[1]!, ids[2]!].sort());
    expect(got(await list({ unread_only: true, query: "status:open" }))).toEqual([ids[1]!]);

    // The same title both ways: words must all match, a title need only be like it.
    expect(got(await list({ query: "picker double fetching twice" }))).toEqual([]);
    expect((await list({ similar: "picker double fetching" })).threads[0].thread_id).toBe(ids[0]);

    const refused = await call("list_threads", { channel_id: channel, query: "-kind:bug" });
    expect([refused.isError, refused.text]).toEqual([true, expect.stringContaining("A filter cannot be negated: -kind:bug")]);

    const pane = JSON.parse((await call("ui_channel", { channel_id: cid })).text);
    expect(pane.threads.map((t: any) => t.status)).toEqual(["open", "open", "resolved"]);
    expect(pane.counts).toEqual({ open: 2, resolved: 1 });
  }, 60_000);

  test("a page read from the middle counts; the replies before it stay unread, for read_thread, the pane and the next brief", async () => {
    const root = await human("POST", "/api/messages", { channelId, content: "Third thread", title: "Third" });
    const tid = root.threadId as string;
    const say = async (content: string) => Number((await human("POST", `/api/threads/${tid}/messages`, { content })).seq);
    const [one, two, three] = [await say("one"), await say("two"), await say("three")];

    const middle = await call("read_thread", { thread_id: tid, since_seq: two });
    expect(middle.isError, middle.text).toBe(false);
    const m = JSON.parse(middle.text);
    expect(m.replies.map((r: any) => r.content)).toEqual(["three"]);
    expect(m.marked_read_up_to).toBeUndefined();
    expect(m.unread_before).toContain("is still unread");

    const pane = JSON.parse((await call("ui_thread", { thread_id: tid })).text);
    expect(pane.messages.filter((x: any) => x.new && !x.root).map((x: any) => x.seq)).toEqual([one, two]);

    // The take's brief marks what it showed as READ (`seen` holds it), not as a dismiss (which moves the position alone).
    const t = await call("take", { ref: tid });
    expect(t.isError, t.text).toBe(false);
    const row = async () => (await q("SELECT last_read_seq, seen @> $3::int8 AND seen @> $4::int8 AS seen FROM thread_cursors WHERE thread_id = $1 AND principal_id = $2", [tid, seed.agentId, one, two]))[0];
    expect(await until(async () => Number((await row())?.last_read_seq) === three, 5_000), JSON.stringify(await row())).toBe(true);
    expect((await row()).seen).toBe(true);
  }, 60_000);
});
