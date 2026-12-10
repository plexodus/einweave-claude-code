/**
 * RFC-039 D3/D5, through the real MCP server (server.ts over stdio) against the strict agent-auth stub:
 * Claude Code's version (MCP `initialize` clientInfo) rides the FIRST auth frame and every later one, and
 * every auth frame declares `session_title`.
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAuthStub } from "./agent-auth-stub";
import { enrolledProfile } from "./key-fixtures";
import { setup, withPlugin, until } from "./plugin-harness";

/** The test OF the handshake wait: undo test/preload.ts's cap, so the production wait runs. */
const PRODUCTION_WAIT = { EINWEAVE_TEST_AUTH_HANDSHAKE_WAIT_MS: "" };

describe("the auth frame carries the host runtime", () => {
  test("runtimeVersion = the MCP client's version, and session_title is declared, on the first and a later auth", async () => {
    await setup({ ...PRODUCTION_WAIT, EINWEAVE_TEST_BACKOFF_SCALE: "0.01" }, async (_client, _n, stub) => {
      stub.rejectNextWsAuths(1, 1011, "restart"); // a transient close: the Session reconnects and authenticates again
      expect(await until(() => stub.stats.authSessionInfo.length >= 2, 20_000)).toBe(true);
      for (const info of stub.stats.authSessionInfo.slice(0, 2)) expect(info?.runtimeVersion).toBe("0.0.0-test");
      for (const caps of stub.stats.authCapabilities.slice(0, 2)) expect(caps).toEqual(["session_title", "change"]) // SDK 0.49 declares `change` itself;
    });
  }, 40_000);

  test("a host slow to name itself: the FIRST auth frame still carries its version (the auth waits for the handshake)", async () => {
    const stub = startAuthStub();
    const dir = mkdtempSync(join(tmpdir(), "rtv-"));
    try {
      await enrolledProfile(stub, dir);
      await withPlugin(stub, dir, PRODUCTION_WAIT, async () => {
        expect(await until(() => stub.stats.authSessionInfo.length >= 1, 20_000)).toBe(true);
        expect(stub.stats.authSessionInfo[0]?.runtimeVersion).toBe("0.0.0-test");
      }, { initializeDelayMs: 3_000 });
    } finally {
      stub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
