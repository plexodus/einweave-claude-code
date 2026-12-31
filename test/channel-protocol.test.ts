/**
 * Every message reaches the model as a `notifications/claude/channel`. Claude Code (2.1.323 on) asks a
 * stdio server with `server/discover` whether it speaks MCP revision 2026-07-28, and a channel server that
 * says yes is NOT REGISTERED AS A CHANNEL (code.claude.com/docs/en/mcp-servers, "Push messages with
 * channels", read 2026-12-31): tools still work, no error is shown, and no message ever arrives.
 *
 * The answer comes from `@modelcontextprotocol/sdk`, and `start` resolves that dependency afresh at every
 * launch: a version that answers yes reaches users with no release of ours. This runs what a launch runs.
 *
 * It asks as Claude Code asks, over stdio. Red here: do not release, and do not widen the SDK's range. Either
 * keep the server on the earlier revisions, or move delivery to MCP Events first.
 */
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = new URL("../server.ts", import.meta.url).pathname;
/** The first revision on which Claude Code refuses to register a channel. Revisions are dates: they sort as text. */
const FIRST_WITHOUT_CHANNELS = "2026-07-28";

/** The real server on a pipe; `ask` sends one request and resolves with the answer to it. */
function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "channel-protocol-"));
  const proc = Bun.spawn(["bun", SERVER], {
    env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, EINWEAVE_API_URL: "http://127.0.0.1:9", EINWEAVE_AUTOCONNECT: "0", EINWEAVE_BROWSER: "none", CLAUDE_CODE_SSE_PORT: "" },
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const waiting = new Map<number, (m: any) => void>();
  const read = (async () => {
    const dec = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const lines = (rest + dec.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const l of lines) if (l.trim()) { const m = JSON.parse(l); waiting.get(m.id)?.(m); }
    }
  })();
  let id = 0;
  return {
    ask(method: string, params: unknown): Promise<any> {
      const n = ++id;
      const answer = new Promise<any>((resolve) => waiting.set(n, resolve));
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
      proc.stdin.flush();
      return answer;
    },
    async stop() {
      proc.kill();
      await proc.exited;
      await read;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the server never agrees to a protocol revision on which Claude Code drops its channel", async () => {
  const server = startServer();
  try {
    const probe = await server.ask("server/discover", {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": FIRST_WITHOUT_CHANNELS,
        "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "0.0.0-test" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });
    // The answer that sends the host to the earlier handshake: "I do not know that method".
    expect(probe.result).toBeUndefined();
    expect(probe.error.code).toBe(-32601);

    const init = await server.ask("initialize", {
      protocolVersion: FIRST_WITHOUT_CHANNELS, capabilities: {}, clientInfo: { name: "claude-code", version: "0.0.0-test" },
    });
    expect(init.result.protocolVersion < FIRST_WITHOUT_CHANNELS).toBe(true);
    expect(init.result.capabilities.experimental).toHaveProperty("claude/channel");
  } finally {
    await server.stop();
  }
}, 30_000);
