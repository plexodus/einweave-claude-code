/**
 * "Save as default" (plan 2026-12-29-scope-folder-default.md): the store, and what the real server.ts declares on its
 * first auth frame from it. A window's repo is CLAUDE_PROJECT_DIR's.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuthStub } from "./agent-auth-stub";
import { enrolledProfile } from "./key-fixtures";
import { connect, setup, status, until, withPlugin, type Stub } from "./plugin-harness";
import { modSocketPath } from "../delivery/ctl-path";
import { connectScopeFileFor, writeScopeSet } from "../connect-store";
import { asScope, readScopeDefault, scopeDefaultFile, writeScopeDefault } from "../scope-default";

const A = "01a114fe-ad51-7000-bad0-4475a0306f00";
const B = "01a11506-fb5d-7000-9541-6b462c3cca5f";
const HOOK = join(import.meta.dir, "..", "hooks", "session-map.ts");
const SESSION = "11111111-2222-3333-4444-555555555555";
const only = (...channelIds: string[]) => ({ mode: "channels" as const, channelIds });

let root: string;
let repo: string;
let tree: string;
let other: string;
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args]);
  if (r.exitCode) throw new Error(r.stderr.toString());
};
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sd-")));
  repo = join(root, "app");
  other = join(root, "other");
  tree = join(root, "app-tree");
  for (const d of [repo, other]) {
    mkdirSync(d);
    git(d, "init", "-q", "-b", "main");
    git(d, "commit", "-q", "--allow-empty", "-m", "c");
  }
  git(repo, "worktree", "add", "-q", "-b", "t", tree);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const place = () => join(repo, ".git");

describe("the store", () => {
  test("a default per place, 0600; another place has none; the last save wins", () => {
    const dir = mkdtempSync(join(root, "p-"));
    expect(readScopeDefault(dir, "/r/a")).toBeNull();
    expect(writeScopeDefault(dir, "/r/a", only(A))).toBe(true);
    expect(writeScopeDefault(dir, "/r/b", { mode: "all", channelIds: [] })).toBe(true);
    expect(readScopeDefault(dir, "/r/a")).toEqual(only(A));
    expect(readScopeDefault(dir, "/r/b")).toEqual({ mode: "all", channelIds: [] });
    expect(readScopeDefault(dir, "/r/c")).toBeNull();
    expect(statSync(scopeDefaultFile(dir, "/r/a")).mode & 0o777).toBe(0o600);
    writeScopeDefault(dir, "/r/a", { mode: "none", channelIds: [] });
    expect(readScopeDefault(dir, "/r/a")).toEqual({ mode: "none", channelIds: [] });
  });

  test("a newer plugin's file is said to be one and never rewritten; a broken one is none, never every channel", () => {
    const dir = mkdtempSync(join(root, "p-"));
    mkdirSync(join(dir, "scope-defaults"));
    const f = scopeDefaultFile(dir, "/r/a");
    const newer = JSON.stringify({ format: 9, place: "/r/a", mode: "all" });
    writeFileSync(f, newer);
    expect(readScopeDefault(dir, "/r/a")).toBe("newer");
    expect(writeScopeDefault(dir, "/r/a", only(A))).toBe(false);
    expect(readFileSync(f, "utf8")).toBe(newer);
    for (const bad of ["{", JSON.stringify({ format: 0, place: "/r/x", mode: "all" }), JSON.stringify({ format: 0, place: "/r/a", mode: "channels", channelIds: ["general"] })]) {
      writeFileSync(f, bad);
      expect(readScopeDefault(dir, "/r/a"), bad).toBeNull();
    }
    expect(asScope({ mode: "channels", channelIds: [] })).toBeNull();
  });
});

/** The SessionStart hook, as Claude Code runs it: the plugin's sockets are keyed by the window's process. */
async function windowStarted(dir: string, id = SESSION, source = "startup"): Promise<void> {
  const p = Bun.spawn(["bun", HOOK, "start"], {
    env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: SESSION } as Record<string, string>,
    stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  p.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: id, source, cwd: repo }));
  p.stdin.end();
  await p.exited;
}

/** One start in `cwd` with a profile prepared by `prep`: the scope on its first auth frame. */
async function starts(cwd: string, prep: (dir: string) => void | Promise<void>, env: Record<string, string>, then?: (x: { client: any; stub: Stub; dir: string; notices: () => string[] }) => Promise<void>, stubOpts: Parameters<typeof startAuthStub>[0] = {}) {
  const stub = startAuthStub(stubOpts);
  const dir = mkdtempSync(join(root, "s-"));
  try {
    await enrolledProfile(stub, dir);
    await prep(dir);
    return await withPlugin(stub, dir, { CLAUDE_PROJECT_DIR: cwd, ...env }, async (client, notices) => {
      expect(await until(() => stub.stats.authDeclared.length >= 1, 15_000)).toBe(true);
      expect(await until(async () => (await status(client)).websocket === "connected", 10_000)).toBe(true);
      await then?.({ client, stub, dir, notices });
      return stub.stats.authDeclared[0] as any;
    });
  } finally {
    stub.stop();
  }
}

describe("what a new conversation starts with", () => {
  // Red: key by folder instead of repo → the worktree starts with none; ask the env first → EINWEAVE_CHANNELS wins.
  test("the repo's default, from its worktree too, over EINWEAVE_CHANNELS; status says where it came from", async () => {
    const got = await starts(tree, (dir) => void writeScopeDefault(dir, place(), only(A, B)), { EINWEAVE_CHANNELS: "general" }, async ({ client }) => {
      expect((await status(client)).scope_from).toBe("the default saved for app");
    });
    expect(got).toEqual({ kind: "session", scope: only(A, B) });
  }, 40_000);

  test("another repo's default is not this one's: none", async () => {
    expect(await starts(other, (dir) => void writeScopeDefault(dir, place(), only(A)), {})).toEqual({ kind: "session", scope: { mode: "none" } });
  }, 40_000);

  test("every channel and none are defaults too; a saved none keeps EINWEAVE_CHANNELS out", async () => {
    const [all, none] = await Promise.all([
      starts(repo, (dir) => void writeScopeDefault(dir, place(), { mode: "all", channelIds: [] }), {}),
      starts(repo, (dir) => void writeScopeDefault(dir, place(), { mode: "none", channelIds: [] }), { EINWEAVE_CHANNELS: "general" }),
    ]);
    expect(all).toEqual({ kind: "session", scope: { mode: "all" } });
    expect(none).toEqual({ kind: "session", scope: { mode: "none" } });
  }, 40_000);

  // Red: read the default although the person set a scope in this conversation → a restart undoes theirs.
  test("a scope the person set in this conversation, and a gateway, declare no default", async () => {
    const [set, gateway] = await Promise.all([
      starts(repo, (dir) => {
        writeScopeDefault(dir, place(), only(A));
        writeScopeSet(dir, SESSION);
        expect(readFileSync(connectScopeFileFor(dir, SESSION), "utf8")).toBe("set\n");
      }, {}),
      starts(repo, (dir) => void writeScopeDefault(dir, place(), only(A)), { EINWEAVE_CONNECTION_KIND: "gateway" }),
    ]);
    expect(set).toEqual({ kind: "session" });
    expect(gateway).toEqual({ kind: "gateway" });
  }, 40_000);

  // What the environment names may be created later: it is resolved at each reconnect, as before.
  test("with no default, EINWEAVE_CHANNELS still decides, and says so", async () => {
    await starts(repo, () => {}, { EINWEAVE_CHANNELS: "no-such-channel" }, async ({ client }) => {
      expect((await status(client)).scope_from).toBe("EINWEAVE_CHANNELS");
    });
  }, 40_000);

  test("a newer plugin's default is not guessed at: none, and the person is told", async () => {
    const got = await starts(repo, (dir) => {
      mkdirSync(join(dir, "scope-defaults"));
      writeFileSync(scopeDefaultFile(dir, place()), JSON.stringify({ format: 9, place: place(), mode: "all" }));
    }, {}, async ({ notices }) => {
      expect(await until(() => notices().some((n) => n.includes("newer einweave plugin")), 5_000)).toBe(true);
    });
    expect(got).toEqual({ kind: "session", scope: { mode: "none" } });
  }, 40_000);

  // Red: drop `startedWith` → a default saved meanwhile (by any window of the repo) moves this one at its next reconnect.
  test("saved from the pane's socket while running: kept for the repo, and this conversation keeps what it started with", async () => {
    await starts(repo, (dir) => windowStarted(dir), {}, async ({ client, stub, dir }) => {
      const ui = async () => JSON.parse(((await client.callTool({ name: "ui_state", arguments: {} })) as any).content[0].text);
      expect(await until(async () => (await ui()).modSocket === modSocketPath(dir, process.pid), 10_000)).toBe(true);
      expect((await ui()).scopeDefault).toEqual({ folder: "app", scope: null });
      const post = (body: object) => fetch("http://einweave/scope-default", { method: "POST", body: JSON.stringify(body), unix: modSocketPath(dir, process.pid) } as any);
      expect((await post({ mode: "channels", channelIds: [A] })).status).toBe(200);
      expect(readScopeDefault(dir, place())).toEqual(only(A));
      expect((await ui()).scopeDefault).toMatchObject({ folder: "app", scope: only(A) });
      await connect(client, { kind: "gateway" });
      expect(await until(() => stub.stats.authDeclared.length >= 2, 10_000)).toBe(true);
      await connect(client, { kind: "session" });
      expect(await until(() => stub.stats.authDeclared.length >= 3, 10_000)).toBe(true);
      expect(stub.stats.authDeclared[2]).toEqual({ kind: "session", scope: { mode: "none" } });
      // /clear is a new conversation: the default is its start.
      await windowStarted(dir, "22222222-3333-4444-5555-666666666666", "clear");
      expect(await until(() => stub.stats.authDeclared.length >= 4, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[3]).toMatchObject({ kind: "session", scope: only(A) });
    });
  }, 60_000);

  // Red: let the late retry of EINWEAVE_CHANNELS look only at "a person set one" → it PUTs [general] over the default.
  test("EINWEAVE_CHANNELS that could not be read at start never lands later on a conversation that began from the default", async () => {
    let down = true;
    const puts: unknown[] = [];
    const api = async (req: Request, url: URL): Promise<Response | undefined> => {
      if (url.pathname === "/api/sessions/me/scope" && req.method === "PUT") {
        puts.push(await req.json());
        return Response.json({ scope: puts.at(-1) });
      }
      if (url.pathname !== "/api/channels") return undefined;
      return down ? new Response("down", { status: 503 }) : Response.json({ channels: [{ id: B, name: "general" }] });
    };
    await starts(repo, (dir) => windowStarted(dir), { EINWEAVE_CHANNELS: "general" }, async ({ stub, dir }) => {
      expect(stub.stats.authDeclared[0]).toEqual({ kind: "session" }); // unread: no scope yet, a retry is due
      writeScopeDefault(dir, place(), only(A));
      await windowStarted(dir, "22222222-3333-4444-5555-666666666666", "clear");
      expect(await until(() => stub.stats.authDeclared.length >= 2, 15_000)).toBe(true);
      expect(stub.stats.authDeclared[1]).toMatchObject({ kind: "session", scope: only(A) });
      down = false;
      await Bun.sleep(9_000); // the retries come at 2, 6 and 14 s
      expect(puts).toEqual([]);
    }, { api });
  }, 60_000);

  // A channel message must not be able to have Claude widen what later sessions receive.
  test("no MCP tool saves a default", async () => {
    await setup({}, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(20);
      expect(tools.filter((t) => /default/.test(t.name)).map((t) => t.name)).toEqual([]);
      expect(Object.keys((tools.find((t) => t.name === "scope")!.inputSchema as any).properties)).toEqual(["channels"]);
    });
  }, 40_000);
});
