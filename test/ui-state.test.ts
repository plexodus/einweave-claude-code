/**
 * The einweave mod's snapshot (ui/ui-state.ts) and its push path: the control socket's `watch` op
 * (delivery/ctl-server.ts) and the relay the mod starts (ui/ctl-watch.ts), against a real socket.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildUiState, mergeRefresh, toHeld, toWaiting, UiWatch, type HeldInfo, type UiInputs } from "../ui/ui-state";
import { ctlSocketPath } from "../delivery/ctl-path";
import { openCtlServer, MAX_WATCHERS, type CtlServer, type WatchPort } from "../delivery/ctl-server";
import { MissedTracker } from "../delivery/missed";
import { parseCtlRequest } from "../delivery/ctl-protocol";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const INPUTS: UiInputs = {
  authenticated: true,
  hasSession: true,
  superseded: false,
  standby: false,
  stateText: "connected",
  holder: null,
  agent: "bellman",
  manualName: "probe",
  name: "probe",
  kind: "session",
  scope: { mode: "none" },
  holds: ["t1"],
  held: new Map<string, HeldInfo>([["t1", { title: "Fix the build", channel: "dev", quietSince: "2026-11-03T10:00:00.000Z", unseenByModel: 2, lastBy: "@kevin" }]]),
  sessions: [{ id: "s2", tag: "#e5f6", online: true, name: null, folder: "bridge", branch: "main", activity: { state: "idle" as const, since: "2026-11-05T10:00:00.000Z" }, holds: { title: null, count: 0 } }],
  waiting: { forYou: 2, channel: 0, more: false, top: [] },
  gateway: { online: true, name: "bridge-gw" },
  version: "0.38.0",
  staleSince: null,
};

describe("buildUiState", () => {
  test("connected: everything the session knows", () => {
    const s = buildUiState(INPUTS);
    expect(s.connection).toEqual({ state: "connected", detail: null });
    expect(s.session).toEqual({ agent: "bellman", manualName: "probe", name: "probe", kind: "session", scope: { mode: "none" } });
    expect(s.holds).toEqual([{ threadId: "t1", title: "Fix the build", channel: "dev", quietSince: "2026-11-03T10:00:00.000Z", unseenByModel: 2, lastBy: "@kevin" }]);
    expect(s.sessions).toEqual([{ id: "s2", tag: "#e5f6", online: true, name: null, folder: "bridge", branch: "main", activity: { state: "idle" as const, since: "2026-11-05T10:00:00.000Z" }, holds: { title: null, count: 0 } }]);
    expect(s.waiting?.forYou).toBe(2);
    expect(s.gateway).toEqual({ online: true, name: "bridge-gw" });
  });

  test("modSocket: the mod server's socket path when open, null when not (the mod then reads over MCP)", () => {
    expect(buildUiState(INPUTS).modSocket).toBeNull();
    expect(buildUiState({ ...INPUTS, modSocket: "/s/ctl/m1.sock" }).modSocket).toBe("/s/ctl/m1.sock");
    // Not connected still names it: the socket is the session's, not the connection's.
    expect(buildUiState({ ...INPUTS, authenticated: false, modSocket: "/s/ctl/m1.sock" }).modSocket).toBe("/s/ctl/m1.sock");
  });

  // Red: sort ascending → t1 before t3; drop the "not caught up" rank → t2 first (hold order); read titles from
  // anywhere but the list → t2 gets one; list rows not held → t9 drawn.
  test("held rows: the live ids, drawn with the server's list, newest activity first; one the list lacks last, fields null", () => {
    const held = new Map<string, HeldInfo>([
      ["t1", { title: "Fix the build", channel: "dev", quietSince: "2026-11-03T10:00:00.000Z", unseenByModel: 0, lastBy: null }],
      ["t3", { title: "Newer", channel: "ops", quietSince: "2026-11-03T12:00:00.000Z", unseenByModel: 1, lastBy: "@kevin" }],
      ["t9", { title: "Released already", channel: "dev", quietSince: "2026-11-03T13:00:00.000Z", unseenByModel: 0, lastBy: null }],
    ]);
    const s = buildUiState({ ...INPUTS, holds: ["t2", "t1", "t3"], held });
    expect(s.holds.map((h) => h.threadId)).toEqual(["t3", "t1", "t2"]);
    expect(s.holds[2]).toEqual({ threadId: "t2", title: null, channel: null, quietSince: null, unseenByModel: null, lastBy: null });
  });

  test("toHeld: the server's rows keyed by thread, the last sender as @handle else name, absent counts null", () => {
    const m = toHeld([
      { thread: { id: "a", title: "A", lastActivityAt: "2026-11-03T10:00:00.000Z", unseenByModel: 3, last: { sender: { name: "Kevin", handle: "kevin" } } }, channel: { name: "dev" } },
      { thread: { id: "b", title: "B", last: { sender: { name: "Jörgen", handle: null } } }, channel: { name: "ops" } },
      { thread: { id: "c", title: "C", last: null }, channel: { name: "ops" } },
    ]);
    expect(m.get("a")).toEqual({ title: "A", channel: "dev", quietSince: "2026-11-03T10:00:00.000Z", unseenByModel: 3, lastBy: "@kevin" });
    expect(m.get("b")).toEqual({ title: "B", channel: "ops", quietSince: null, unseenByModel: null, lastBy: "Jörgen" });
    expect(m.get("c")?.lastBy).toBeNull();
  });

  test("not connected: no holds, scope or waiting from a socket that is gone, and the reason as detail", () => {
    const s = buildUiState({ ...INPUTS, authenticated: false, stateText: "disconnected (reconnect attempt 2, in 4s)" });
    expect(s.connection).toEqual({ state: "disconnected", detail: "disconnected (reconnect attempt 2, in 4s)" });
    expect(s.holds).toEqual([]);
    expect(s.waiting).toBeNull();
    expect(s.gateway).toBeNull();
    expect(s.sessions).toBeNull();
    expect(s.session.scope).toBeNull();
  });

  test("idle drops the bare 'disconnected' (it already says not connected) and keeps why the last close happened", () => {
    const idle = (stateText: string) => buildUiState({ ...INPUTS, authenticated: false, hasSession: false, stateText }).connection.detail;
    expect(idle("disconnected")).toBeNull();
    expect(idle("disconnected — this key was deleted")).toBe("this key was deleted");
    expect(buildUiState({ ...INPUTS, authenticated: false, hasSession: true, stateText: "disconnected (reconnect attempt 2, in 4s)" }).connection.detail).toBe("disconnected (reconnect attempt 2, in 4s)");
  });

  test("standby and idle are told apart from disconnected", () => {
    expect(buildUiState({ ...INPUTS, authenticated: false, standby: true }).connection.state).toBe("standby");
    expect(buildUiState({ ...INPUTS, authenticated: false, hasSession: false }).connection.state).toBe("idle");
  });

  test("a window another one took over is superseded, not disconnected (it never reconnects by itself)", () => {
    expect(buildUiState({ ...INPUTS, authenticated: false, superseded: true }).connection.state).toBe("superseded");
    // Taken over wins over standing by: only Take it back helps, and it needs no other window to let go.
    expect(buildUiState({ ...INPUTS, authenticated: false, superseded: true, standby: true }).connection.state).toBe("superseded");
  });

  test("superseded or standing by: the detail names the window that has it, not the close code", () => {
    const stateText = 'disconnected — another window took over (4008 "session superseded: …") — /einweave:connect takeover moves it back';
    const holder = { pid: 82004, termProgram: "vscode", tty: "ttys033" };
    expect(buildUiState({ ...INPUTS, authenticated: false, superseded: true, stateText, holder }).connection.detail).toBe("that window: pid 82004 · vscode · ttys033");
    expect(buildUiState({ ...INPUTS, authenticated: false, standby: true, stateText, holder: { pid: 7, tty: "??" } }).connection.detail).toBe("that window: pid 7");
    expect(buildUiState({ ...INPUTS, authenticated: false, superseded: true, stateText, holder: null }).connection.detail).toBeNull();
  });
});

describe("toWaiting", () => {
  const row = (id: string, hold: "unheld" | "parked" | "held") => ({
    thread: { id, title: `T ${id}` },
    channel: { name: "general" },
    why: "addressed" as const,
    hold: { state: hold },
  });

  test("drops threads someone holds, keeps the order of untimed rows, caps at the limit", () => {
    const w = toWaiting({ rows: [row("a", "unheld"), row("b", "held"), row("c", "parked"), row("d", "unheld")], more: true, counts: { forYou: 3, channel: 1 } }, 2);
    expect(w.top.map((t) => t.threadId)).toEqual(["a", "c"]);
    expect(w).toMatchObject({ forYou: 3, channel: 1, more: true });
  });

  const timed = (id: string, why: "addressed" | "participant" | "channel", at?: string) => ({ ...row(id, "unheld"), why, thread: { id, title: `T ${id}`, ...(at ? { lastActivityAt: at } : {}) } });

  test("quietSince is the thread's last activity; null from a server that does not send it; the Inbox default is 20", () => {
    const w = toWaiting({ rows: [timed("a", "addressed", "2026-10-30T08:00:00.000Z"), row("b", "unheld")], more: false, counts: null });
    expect(w.top.map((t) => t.quietSince)).toEqual(["2026-10-30T08:00:00.000Z", null]);
    const many = Array.from({ length: 30 }, (_, i) => row(`r${i}`, "unheld"));
    expect(toWaiting({ rows: many, more: false, counts: null }).top).toHaveLength(20);
  });

  test("For you, then Open, each newest first (no Older fold: 2026-11-03), an untimed or unparseable row last in each; sorted BEFORE the cut", () => {
    // Server order: newest first.
    const rows = [
      timed("new", "addressed", "2026-10-30T09:59:00.000Z"),
      timed("ch", "channel", "2026-10-28T10:00:00.000Z"),
      timed("bad", "addressed", "not a time"),
      timed("none", "participant"),
      timed("mid", "participant", "2026-10-30T07:00:00.000Z"),
      timed("old", "addressed", "2026-10-29T07:00:00.000Z"),
      timed("ch-new", "channel", "2026-10-30T10:00:00.000Z"),
      timed("ch-none", "channel"),
    ];
    expect(toWaiting({ rows, more: false, counts: null }).top.map((t) => t.threadId)).toEqual(["new", "mid", "old", "bad", "none", "ch-new", "ch", "ch-none"]);
    const cut = toWaiting({ rows, more: false, counts: null }, 2);
    expect(cut.top.map((t) => t.threadId)).toEqual(["new", "mid"]);
    // Rows were cut, so there is more than shown even with no next page.
    expect(cut.more).toBe(true);
    expect(toWaiting({ rows, more: false, counts: null }, 8).more).toBe(false);
  });

  test("a server without counts: null, not 0", () => {
    const w = toWaiting({ rows: [], more: false, counts: null });
    expect(w.forYou).toBeNull();
    expect(w.channel).toBeNull();
  });
});

describe("UiWatch", () => {
  test("rev moves only when the snapshot changes, and only then are subscribers told", () => {
    const w = new UiWatch();
    const seen: number[] = [];
    w.subscribe((rev) => seen.push(rev));
    expect(w.set(buildUiState(INPUTS))).toBe(true);
    expect(w.set(buildUiState(INPUTS))).toBe(false);
    expect(w.set(buildUiState({ ...INPUTS, holds: ["t1", "t2"] }))).toBe(true);
    expect(seen).toEqual([1, 2]);
    expect(w.current()?.rev).toBe(2);
  });

  test("an unsubscribed listener hears nothing more", () => {
    const w = new UiWatch();
    const seen: number[] = [];
    const off = w.subscribe((rev) => seen.push(rev));
    w.set(buildUiState(INPUTS));
    off();
    w.set(buildUiState({ ...INPUTS, manualName: "renamed" }));
    expect(seen).toEqual([1]);
    expect(w.subscribers()).toBe(0);
  });
});

test("the protocol knows watch", () => {
  expect(parseCtlRequest(JSON.stringify({ op: "watch" }))).toEqual({ op: "watch" });
});

// ── The socket ──────────────────────────────────────────────────────────────

const PID = 616161;

async function serve(watch: WatchPort | null): Promise<{ server: CtlServer; path: string; dir: string }> {
  const dir = mkdtempSync(join("/tmp", "ewu-"));
  const path = ctlSocketPath(dir, PID);
  const opened = await openCtlServer({
    path,
    pending: { list: () => [], confirm: () => [] },
    tracker: new MissedTracker(),
    toNotice: (e: { id: string }) => ({ id: e.id }) as never,
    log: () => {},
    ...(watch ? { watch } : {}),
  });
  if (!opened.server) throw new Error(`no server: ${opened.failure.detail}`);
  const server = opened.server;
  cleanups.push(() => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { server, path, dir };
}

/** Opens `watch` and collects the lines it gets until closed. */
function watchLines(path: string): { lines: any[]; closed: Promise<void>; end: () => void } {
  const lines: any[] = [];
  let buf = "";
  let sock: { end(): void } | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  void Bun.connect({
    unix: path,
    socket: {
      open(s) {
        sock = s;
        s.write(JSON.stringify({ op: "watch" }) + "\n");
      },
      data(_s, chunk) {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          lines.push(JSON.parse(buf.slice(0, nl)));
          buf = buf.slice(nl + 1);
        }
      },
      close() {
        resolveClosed();
      },
    },
  });
  return { lines, closed, end: () => sock?.end() };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

describe("ctl watch", () => {
  test("sends the current snapshot at once, then each change, on one open connection", async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    const { server, path } = await serve(w);
    const c = watchLines(path);
    await until(() => c.lines.length === 1);
    expect(c.lines[0]).toMatchObject({ ok: true, op: "watch", rev: 1, state: { holds: [{ threadId: "t1" }] } });
    w.set(buildUiState({ ...INPUTS, holds: [] }));
    await until(() => c.lines.length === 2);
    expect(c.lines[1]).toMatchObject({ rev: 2, state: { holds: [] } });
    expect(server.watchers()).toBe(1);
    c.end();
    await c.closed;
    await until(() => server.watchers() === 0);
  });

  test("a snapshot bigger than the socket buffer arrives whole, and so does the next one (live 2026-11-04: 63 sessions cut at 8 KB)", async () => {
    // A Bun socket write takes what fits and returns the count: the rest must wait for drain, not be dropped.
    const big = (n: number) => ({ v: 1, connection: { state: "connected" }, holds: [], pad: "é".repeat(n) });
    let fn: ((rev: number, state: unknown) => void) | null = null;
    const port: WatchPort = { current: () => ({ rev: 1, state: big(300_000) }), subscribe: (f) => ((fn = f), () => {}) };
    const { path } = await serve(port);
    const c = watchLines(path);
    await until(() => c.lines.length === 1, 5000);
    expect(c.lines[0].state.pad.length).toBe(300_000);
    fn!(2, big(200_000));
    await until(() => c.lines.length === 2, 5000);
    expect(c.lines[1]).toMatchObject({ rev: 2 });
    expect(c.lines[1].state.pad.length).toBe(200_000);
    c.end();
    await c.closed;
  });

  test("a current() that refreshes (as server.ts's does) still sends each rev once", async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    // server.ts rebuilds the snapshot inside current(): a change found there must not reach a new
    // watcher twice (once as a push, once as the first answer).
    const port: WatchPort = {
      current: () => {
        w.set(buildUiState({ ...INPUTS, holds: [] }));
        return w.current();
      },
      subscribe: (fn) => w.subscribe(fn),
    };
    const { path } = await serve(port);
    const c = watchLines(path);
    await until(() => c.lines.length >= 1);
    await Bun.sleep(50);
    expect(c.lines.map((l) => l.rev)).toEqual([2]);
    c.end();
    await c.closed;
  });

  test("a watcher is not a hook: hooks stay 'not reporting'", async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    const { server, path } = await serve(w);
    const c = watchLines(path);
    await until(() => c.lines.length === 1);
    expect(server.stats().lastHookAt).toBeNull();
  });

  test(`at most ${MAX_WATCHERS} watchers; the next is refused and closed`, async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    const { server, path } = await serve(w);
    const open = Array.from({ length: MAX_WATCHERS }, () => watchLines(path));
    await until(() => open.every((c) => c.lines.length === 1));
    const extra = watchLines(path);
    await extra.closed;
    expect(extra.lines).toEqual([{ ok: false, error: "too many watchers" }]);
    expect(server.watchers()).toBe(MAX_WATCHERS);
  });

  test("stop closes every watcher", async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    const { server, path } = await serve(w);
    const c = watchLines(path);
    await until(() => c.lines.length === 1);
    server.stop();
    await c.closed;
    expect(w.subscribers()).toBe(0);
  });

  test("a server without a snapshot refuses watch", async () => {
    const { path } = await serve(null);
    const c = watchLines(path);
    await c.closed;
    expect(c.lines).toEqual([{ ok: false, error: "watch unavailable" }]);
  });
});

describe("ui/ctl-watch.ts (the relay the mod starts)", () => {
  test("relays every snapshot line to stdout and exits 0 when the server closes", async () => {
    const w = new UiWatch();
    w.set(buildUiState(INPUTS));
    const { server, dir } = await serve(w);
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "ui", "ctl-watch.ts")], {
      env: { ...process.env, EINWEAVE_STATE_DIR: dir, CLAUDE_PID: String(PID) },
      stdout: "pipe",
    });
    const reader = proc.stdout.getReader();
    let out = "";
    const read = async (n: number) => {
      while (out.split("\n").filter(Boolean).length < n) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
    };
    await read(1);
    w.set(buildUiState({ ...INPUTS, manualName: "renamed" }));
    await read(2);
    const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.map((l) => l.rev)).toEqual([1, 2]);
    expect(lines[1].state.session.manualName).toBe("renamed");
    server.stop();
    expect(await proc.exited).toBe(0);
  });

  test("no socket: one error line, exit 1", async () => {
    const dir = mkdtempSync(join("/tmp", "ewu-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "ui", "ctl-watch.ts")], {
      env: { ...process.env, EINWEAVE_STATE_DIR: dir, CLAUDE_PID: String(PID) },
      stdout: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(JSON.parse((await new Response(proc.stdout).text()).trim())).toEqual({ ok: false, error: "no control socket" });
  });
});

test("relay: a socket directory that is not ours alone is never read (exit 2)", async () => {
  const dir = mkdtempSync(join("/tmp", "ewu-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dirname(ctlSocketPath(dir, PID)), { mode: 0o755 });
  chmodSync(dirname(ctlSocketPath(dir, PID)), 0o755);
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "ui", "ctl-watch.ts")], {
    env: { ...process.env, EINWEAVE_STATE_DIR: dir, CLAUDE_PID: String(PID) },
    stdout: "pipe",
  });
  expect(await proc.exited).toBe(2);
});

test("server: ui_state answers with structuredContent even unconfigured (idle)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ewu-mcp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  delete env.EINWEAVE_API_URL;
  env.CLAUDE_PLUGIN_DATA = dir;
  env.EINWEAVE_STATE_DIR = dir;
  const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: [new URL("../server.ts", import.meta.url).pathname], env }));
    const tool = (await client.listTools()).tools.find((t) => t.name === "ui_state");
    expect(tool?.outputSchema).toBeDefined();
    const r: any = await client.callTool({ name: "ui_state", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ v: 1, rev: 1, connection: { state: "idle" }, holds: [], waiting: null });
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
  } finally {
    await client.close().catch(() => {});
  }
}, 30_000);

describe("mergeRefresh", () => {
  const W = { forYou: 1, channel: 0, more: false, top: [] };
  const W2 = { forYou: 2, channel: 0, more: false, top: [] };
  const G = { online: true, label: "bridge-gw" };
  const G2 = { online: false, label: null };
  const ok = <T,>(value: T): PromiseSettledResult<T> => ({ status: "fulfilled", value });
  const no: PromiseSettledResult<never> = { status: "rejected", reason: new Error("403") };

  test("each side keeps its last good value when only its own read failed", () => {
    type P = { waiting: typeof W | null; gateway: { online: boolean; label: string | null } | null };
    expect(mergeRefresh<P>({ waiting: W, gateway: G }, { waiting: ok(W2), gateway: no })).toEqual({ waiting: W2, gateway: G });
    expect(mergeRefresh<P>({ waiting: W, gateway: G }, { waiting: no, gateway: ok(G2) })).toEqual({ waiting: W, gateway: G2 });
    expect(mergeRefresh<P>({ waiting: null, gateway: null }, { waiting: no, gateway: no })).toEqual({ waiting: null, gateway: null });
  });
});
