/**
 * RFC-032 D8 (0.57.0) against the REAL einweave API: a person removes this agent from a channel, and the window
 * tells the model once, naming who and what (the server's `channel` delete: `reason`, `by`, `hint.name`). A public
 * one is said to stay readable. Plugin 0.57.0's release gate (the stub in change-stream.test.ts is this repo's own).
 *
 * ── HOW TO RUN IT ─────────────────────────────────────────────────────────────────────
 *   EINWEAVE_API_DIR=<bridge checkout, RFC-032 PR 4a (ed74cc2e) or later>/packages/api bun test test/change-stream-real-api.test.ts
 *   EINWEAVE_TEST_PG_ADMIN_URL defaults to the server repo's test container (:5433).
 *
 * ⚠️ It SKIPS when EINWEAVE_API_DIR is unset — and then proves nothing. Set and unreachable,
 * it FAILS (never a quiet green). Seeding: test/fixtures/real-api-seed.ts (its own process).
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
const SEED_TS = join(import.meta.dir, "fixtures", "real-api-seed.ts");
const AUTH_SECRET = "test-secret-at-least-32-characters-long";

let dbName = "";
let dbUrl = "";
let admin: InstanceType<typeof Bun.SQL> | null = null;
let seed: { cookie: string; userId: string; agentId: string; tenantId: string; keys: string[] } = { cookie: "", userId: "", agentId: "", tenantId: "", keys: [] };

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

let apiProc: ReturnType<typeof Bun.spawn> | null = null;
let apiLog = "";
let apiUrl = "";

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

interface Plugin {
  notices: Array<{ content: string; meta: Record<string, string> }>;
  stderr: () => string;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
  tools: () => Promise<string[]>;
  listed: () => Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>>;
  connected: () => Promise<boolean>;
  close: () => Promise<void>;
}

async function plugin(dir: string, env: Record<string, string>): Promise<Plugin> {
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
      EINWEAVE_TEST: "1",
      ...env,
    } as Record<string, string>,
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (b: Buffer) => {
    log += b.toString();
  });
  const client = new Client({ name: "change-stream-real-api", version: "0" }, { capabilities: {} });
  const notices: Array<{ content: string; meta: Record<string, string> }> = [];
  client.fallbackNotificationHandler = async (n: any) => {
    if (typeof n?.params?.content === "string") notices.push({ content: n.params.content, meta: n.params.meta ?? {} });
  };
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: String(r.content?.[0]?.text ?? "") };
  };
  return {
    notices,
    stderr: () => log,
    call,
    tools: async () => ((await client.listTools()).tools ?? []).map((t: any) => t.name),
    listed: async () => ((await client.listTools()).tools ?? []) as any,
    connected: async () => JSON.parse((await call("status", { local: true })).text).websocket === "connected",
    close: () => client.close().catch(() => {}),
  };
}

async function until(pred: () => boolean | Promise<boolean>, ms: number, stepMs = 100): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await Bun.sleep(stepMs);
  }
  return !!(await pred());
}

/** The workspace owner (a person, cookie session) — the requester and the channel's owner. */
async function human(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${apiUrl}/api/w/${seed.tenantId}${path}`, {
    method,
    headers: { Cookie: seed.cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

describe.skipIf(!HAVE_SERVER || !HAVE_PG)("RFC-032 D8: losing a channel, against the real API", () => {
  let dir = "";
  let p: Plugin;
  let ops = "";
  let lobby = "";
  const ui = async () => JSON.parse((await p.call("ui_state")).text);

  beforeAll(async () => {
    dbName = `bridge_plugin_change_${Date.now()}_${process.pid}`;
    admin = new Bun.SQL(ADMIN_URL);
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    dbUrl = ADMIN_URL.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
    const r = Bun.spawnSync(["bun", SEED_TS, API_DIR, AUTH_SECRET], { env: { ...process.env, DATABASE_URL: dbUrl } });
    if (r.exitCode !== 0) throw new Error(`seed failed:\n${r.stderr.toString().slice(-3000)}`);
    seed = JSON.parse(r.stdout.toString().trim().split("\n").pop()!);
    await startApi();
    ops = (await human("POST", "/channels", { name: "ops", visibility: "private" })).id;
    lobby = (await human("POST", "/channels", { name: "lobby", visibility: "public" })).id;
    for (const c of [ops, lobby]) await human("POST", `/channels/${c}/members`, { principalIds: [seed.agentId] });
    dir = mkdtempSync(join(tmpdir(), "change-real-"));
    p = await plugin(dir, { EINWEAVE_ENROLMENT_KEY: seed.keys[0]!, EINWEAVE_SESSION_KEY: "change-s1", EINWEAVE_CHANNELS: "ops,lobby" });
    expect(await until(p.connected, 20_000), `never authenticated:\n${p.stderr()}`).toBe(true);
    // The window knows both channels (the scope's names load the map).
    expect(await until(async () => JSON.stringify((await ui()).session?.scope?.channelNames) === '["ops","lobby"]', 10_000), p.stderr()).toBe(true);
  }, 90_000);

  afterAll(async () => {
    await p?.close();
    apiProc?.kill();
    await apiProc?.exited;
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
      await admin.close().catch(() => {});
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  const lost = () => p.notices.map((n) => n.content).filter((t) => / removed you |no longer have access|made private/.test(t));

  test("removed from a private channel: told once, who and which", async () => {
    await human("DELETE", `/channels/${ops}/members/${seed.agentId}`);
    expect(await until(() => lost().length >= 1, 10_000), p.stderr()).toBe(true);
    expect(lost()[0]).toMatch(/^einweave: \S+ removed you from #ops\. You can no longer read or post there\.$/);
    // The shown name goes with the channel: the map was reloaded without it.
    expect(await until(async () => JSON.stringify((await ui()).session?.scope?.channelNames) === '[null,"lobby"]', 10_000)).toBe(true);
  }, 30_000);

  test("removed from a public channel: still readable", async () => {
    await human("DELETE", `/channels/${lobby}/members/${seed.agentId}`);
    expect(await until(() => lost().length >= 2, 10_000), p.stderr()).toBe(true);
    expect(lost()[1]).toMatch(/^einweave: \S+ removed you as a member of #lobby\. Its messages no longer reach you\. It is public, so read_messages still reads it\.$/);
    await Bun.sleep(500);
    expect(lost()).toHaveLength(2);
  }, 30_000);
});
