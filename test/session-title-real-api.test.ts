/**
 * RFC-039 D6 against the REAL einweave API: the window's name reaches the server and every reader of it, and the
 * agent's "Follow the window's name" setting stops it.
 *
 *  - The conversation's transcript names the window; the plugin (real server.ts, the real SessionStart hook) reads
 *    it and `setTitle`s it: `agent_contexts.runtime_title` and the sessions API's `sessionName` (`runtime`) follow.
 *  - A manager turns the setting off (PUT /api/agents/:id/session-naming): the stored title is NULLed, the window
 *    stops reading (`readsWindowName` false), and a later rename in the transcript never reaches the server.
 *
 * ── HOW TO RUN IT ─────────────────────────────────────────────────────────────────────
 *   EINWEAVE_API_DIR=<bridge checkout with RFC-039 step 3>/packages/api bun test test/session-title-real-api.test.ts
 *   EINWEAVE_TEST_PG_ADMIN_URL defaults to the server repo's test container (:5433).
 *
 * ⚠️ It SKIPS when EINWEAVE_API_DIR is unset — and then proves nothing. Set and unreachable,
 * it FAILS (never a quiet green). Seeding: test/fixtures/real-api-seed.ts (its own process).
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
const SEED_TS = join(import.meta.dir, "fixtures", "real-api-seed.ts");
const AUTH_SECRET = "test-secret-at-least-32-characters-long";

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

const HOOK = join(import.meta.dir, "..", "hooks", "session-map.ts");
const CONV = "71d38a17-ea93-421f-8ed3-ed598c15b77a";
const custom = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: CONV }) + "\n";

describe.skipIf(!HAVE_SERVER || !HAVE_PG)("RFC-039 D6: the window's name against the real API", () => {
  let dir = "";
  let cfg = "";
  let client: Client | null = null;
  const log = { text: "" };
  const transcript = () => join(cfg, "projects", "-r", `${CONV}.jsonl`);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client!.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: String(r.content?.[0]?.text ?? "") };
  };
  const status = async () => JSON.parse((await call("status", { local: true })).text);
  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(`${apiUrl}${path}`, {
      method,
      headers: { Cookie: seed.cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }
  async function stored(): Promise<{ runtime_title: string | null; name: string | null; name_source: string | null } | undefined> {
    const db = new Bun.SQL(dbUrl);
    try {
      const r = await db`SELECT c.runtime_title, c.name, c.name_source FROM agent_contexts c JOIN agent_grants g ON c.id = g.id::text WHERE g.session_key = ${CONV}`;
      return r[0];
    } finally {
      await db.close();
    }
  }
  const sessionNamed = async (name: string) => {
    const r = await api("GET", `/api/agents/${seed.agentId}/sessions`);
    return (r.json?.sessions ?? []).some((s: any) => s.sessionName === name && s.nameSource === "runtime");
  };

  beforeAll(async () => {
    dbName = `bridge_plugin_title_${Date.now()}_${process.pid}`;
    admin = new Bun.SQL(ADMIN_URL);
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    dbUrl = ADMIN_URL.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
    const r = Bun.spawnSync(["bun", SEED_TS, API_DIR, AUTH_SECRET], { env: { ...process.env, DATABASE_URL: dbUrl } });
    if (r.exitCode !== 0) throw new Error(`seed failed:\n${r.stderr.toString().slice(-3000)}`);
    seed = JSON.parse(r.stdout.toString().trim().split("\n").pop()!);
    await startApi();
    dir = mkdtempSync(join("/tmp", "ewtr-")); // short: the control socket path has a length cap
    cfg = join(dir, "claude");
    mkdirSync(join(cfg, "projects", "-r"), { recursive: true });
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

  test("the transcript's title is the session's name on the server; turned off, it is cleared and no longer read", async () => {
    writeFileSync(transcript(), custom("fix login"));
    // The SessionStart hook, as Claude Code runs it: maps the conversation (and its transcript) under OUR pid.
    const hook = Bun.spawn(["bun", HOOK, "start"], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONV } as Record<string, string>,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    hook.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: CONV, source: "startup", transcript_path: transcript() }));
    hook.stdin.end();
    await hook.exited;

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
        CLAUDE_CONFIG_DIR: cfg,
        CLAUDE_CODE_SSE_PORT: "",
        CLAUDE_CODE_SESSION_ID: CONV,
        EINWEAVE_ENROLMENT_KEY: seed.keys[0]!,
        EINWEAVE_TEST: "1",
      } as Record<string, string>,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (b: Buffer) => (log.text += b.toString()));
    client = new Client({ name: "title-real-api", version: "0" }, { capabilities: {} });
    await client.connect(transport);
    expect(await until(async () => (await status()).websocket === "connected", 20_000), `never authenticated:\n${log.text}`).toBe(true);

    // On (the default): stored, and every reader gets it as the session's name.
    expect(await until(async () => (await stored())?.runtime_title === "fix login", 10_000), `stored: ${JSON.stringify(await stored())}\n${log.text.slice(-2000)}`).toBe(true);
    expect(await until(() => sessionNamed("fix login"), 5_000)).toBe(true);
    expect(await until(async () => (await status()).name === "fix login", 5_000), "the window hears its own name (SDK 0.44)").toBe(true);

    // Off, as a manager: the stored title goes, and the window stops reading.
    const off = await api("PUT", `/api/agents/${seed.agentId}/session-naming`, { nameFollowsRuntime: false });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    expect((await stored())?.runtime_title ?? null).toBeNull();
    expect(await until(async () => (await status()).readsWindowName === false, 5_000)).toBe(true);
    appendFileSync(transcript(), custom("after off"));
    await Bun.sleep(2_000);
    expect((await stored())?.runtime_title ?? null).toBeNull();
    expect(await sessionNamed("after off")).toBe(false);
  }, 120_000);

  // RFC-039 D2 read side (B5): a window that never connects still knows the settings (it names the window after its
  // checkout from them); a revoked installation drops them.
  test("a window that never connects reads the settings by possession and caches them; revoked, the next read drops them", async () => {
    const on = await api("PUT", `/api/agents/${seed.agentId}/session-naming`, { nameFollowsRuntime: true, runtimeNameFollowsCheckout: true });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    const dir2 = mkdtempSync(join("/tmp", "ewnc-"));
    const start = async () => {
      const transport = new StdioClientTransport({
        command: "bun",
        args: [SERVER_TS],
        env: {
          ...process.env,
          EINWEAVE_API_URL: apiUrl,
          EINWEAVE_BROWSER: "none",
          EINWEAVE_STATE_DIR: dir2,
          CLAUDE_PLUGIN_DATA: dir2,
          CLAUDE_CODE_SSE_PORT: "",
          CLAUDE_CODE_SESSION_ID: "71d38a17-ea93-421f-8ed3-ed598c15b77b",
          EINWEAVE_ENROLMENT_KEY: seed.keys[1]!,
          EINWEAVE_TEST: "1",
        } as Record<string, string>,
        stderr: "pipe",
      });
      const c = new Client({ name: "naming-cache-real-api", version: "0" }, { capabilities: {} });
      await c.connect(transport);
      return c;
    };
    const cache = () => {
      try {
        return JSON.parse(readFileSync(join(dir2, "naming.json"), "utf8"));
      } catch {
        return null;
      }
    };
    try {
      const c1 = await start();
      expect(await until(() => cache() !== null, 15_000), "the boot read wrote the cache").toBe(true);
      const installationId = JSON.parse(readFileSync(join(dir2, "installation.json"), "utf8")).installationId;
      expect(cache()).toMatchObject({ format: 1, installationId, naming: { nameFollowsRuntime: true, runtimeNameFollowsCheckout: true } });
      const st = JSON.parse(String(((await c1.callTool({ name: "status", arguments: { local: true } })) as any).content[0].text));
      expect(st.websocket).not.toBe("connected"); // never connected: the read was by possession
      await c1.close();
      const revoked = await api("DELETE", `/api/agents/${seed.agentId}/installations/${installationId}`);
      expect(revoked.status, JSON.stringify(revoked.json)).toBe(200);
      const c2 = await start();
      expect(await until(() => cache() === null, 15_000), "a revoked installation's cache is dropped").toBe(true);
      await c2.close();
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  }, 90_000);
});

