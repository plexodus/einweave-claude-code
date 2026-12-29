/**
 * RFC-039 D6 end to end: the real MCP server (server.ts over stdio), the real SessionStart hook, the strict
 * agent-auth stub. The window's name is read from the conversation's transcript and sent as `session_title`.
 *
 * This test process stands in for Claude Code: the hook maps the conversation under OUR pid, and the plugin finds it
 * through its ancestry (as in session-map.test.ts).
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startAuthStub, type StubOptions } from "./agent-auth-stub";
import { enrolledProfile } from "./key-fixtures";
import { withPlugin, until, status, connect } from "./plugin-harness";
import { symlinkSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { askCtl } from "../delivery/ctl-client";
import { ctlSocketPath, modSocketPath } from "../delivery/ctl-path";
import { writeState as writeWindowState } from "../window-name";

const HOOK = join(import.meta.dir, "..", "hooks", "session-map.ts");
const CONV = "71d38a17-ea93-421f-8ed3-ed598c15b66b";
const CONV_B = "71d38a17-ea93-421f-8ed3-ed598c15b66c";
const CONV_C = "71d38a17-ea93-421f-8ed3-ed598c15b66d";
const ON = { nameFollowsRuntime: true, runtimeNameFollowsCheckout: false };
const OFF = { nameFollowsRuntime: false, runtimeNameFollowsCheckout: false };
const custom = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: CONV }) + "\n";

let dir = "";
let cfg = "";
const transcript = (id: string) => join(cfg, "projects", "-r", `${id}.jsonl`);
beforeEach(() => {
  dir = mkdtempSync(join("/tmp", "ewst-")); // short: the control socket path has a length cap
  cfg = join(dir, "claude");
  mkdirSync(join(cfg, "projects", "-r"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The SessionStart hook, as Claude Code runs it, with this payload. */
async function sessionStart(id: string, source: string, extra: Record<string, unknown> = {}): Promise<void> {
  const proc = Bun.spawn(["bun", HOOK, "start"], {
    env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, EINWEAVE_STATE_DIR: dir, CLAUDE_CODE_SSE_PORT: "", CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: CONV } as Record<string, string>,
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  proc.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: id, source, transcript_path: transcript(id), ...extra }));
  proc.stdin.end();
  await proc.exited;
}

async function run(stubOpts: StubOptions, env: Record<string, string>, fn: (stub: ReturnType<typeof startAuthStub>, client: Client) => Promise<void>) {
  const stub = startAuthStub(stubOpts);
  try {
    await enrolledProfile(stub, dir);
    await withPlugin(stub, dir, { CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_SESSION_ID: CONV, ...env }, (client) => fn(stub, client));
  } finally {
    stub.stop();
  }
}
const sent = (stub: ReturnType<typeof startAuthStub>) => stub.stats.titles.map((t) => `${t.source}:${t.title}`);

describe("the window's name reaches einweave (RFC-039 D6)", () => {
  test("RFC-039 D8: status and the pane show the resolved name beside the manual name, and the live naming settings", async () => {
    await run({ naming: ON, sessionName: "bridge · main" }, {}, async (stub, client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 20_000)).toBe(true);
      const st = await status(client);
      expect(st.manualName).toBeNull(); // no manual name: the field a rename fills stays empty
      expect(st.name).toBe("bridge · main");
      expect(st.naming).toEqual(ON);
      const ui = JSON.parse(((await client.callTool({ name: "ui_state", arguments: {} })) as any).content[0].text);
      expect(ui.session).toMatchObject({ manualName: null, name: "bridge · main" });
      stub.pushNaming(OFF);
      expect(await until(async () => JSON.stringify((await status(client)).naming) === JSON.stringify(OFF), 5_000)).toBe(true);
      // SDK 0.44: a rename while connected (the server's own `agent_context` `updated`) reaches status and the pane.
      // The window's title is not a manual name: the rename field stays empty.
      stub.pushOwnName("fix login", "runtime");
      expect(await until(async () => (await status(client)).name === "fix login", 5_000)).toBe(true);
      const after = JSON.parse(((await client.callTool({ name: "ui_state", arguments: {} })) as any).content[0].text);
      expect(after.session).toMatchObject({ manualName: null, name: "fix login" });
      // A rename from another window or the web IS one: the field holds it (the setting adopts it).
      stub.pushOwnName("Reviewer");
      expect(await until(async () => (await status(client)).manualName === "Reviewer", 5_000)).toBe(true);
      const renamed = JSON.parse(((await client.callTool({ name: "ui_state", arguments: {} })) as any).content[0].text);
      expect(renamed.session).toMatchObject({ manualName: "Reviewer", name: "Reviewer" });
    });
  }, 40_000);

  test("a /rename before any prompt: the fresh server reads the transcript path from the mapping; a later rename with no prompt; off reads nothing; on sends again", async () => {
    writeFileSync(transcript(CONV), custom("boot-name"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub, client) => {
      expect(await until(() => sent(stub).includes("transcript_custom:boot-name"), 20_000)).toBe(true);
      expect((await status(client)).readsWindowName).toBe(true);
      appendFileSync(transcript(CONV), custom("renamed"));
      expect(await until(() => sent(stub).includes("transcript_custom:renamed"), 5_000)).toBe(true);
      stub.pushNaming(OFF);
      expect(await until(async () => (await status(client)).readsWindowName === false, 5_000)).toBe(true);
      const before = stub.stats.titles.length;
      appendFileSync(transcript(CONV), custom("while-off"));
      await Bun.sleep(800);
      expect(stub.stats.titles.length).toBe(before);
      stub.pushNaming(ON);
      expect(await until(() => sent(stub).includes("transcript_custom:while-off"), 5_000)).toBe(true);
      expect(stub.stats.drifts).toBe(0);
      await client.callTool({ name: "disconnect", arguments: {} });
      expect((await status(client)).readsWindowName).toBe(false); // a disconnected window reads nothing
    });
  }, 60_000);

  test("an older server (no naming in authenticated): nothing is read or sent", async () => {
    writeFileSync(transcript(CONV), custom("never"));
    await sessionStart(CONV, "startup");
    await run({}, {}, async (stub, client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 20_000)).toBe(true);
      await Bun.sleep(1_000);
      expect(stub.stats.titles).toEqual([]);
      expect((await status(client)).readsWindowName).toBe(false);
    });
  }, 60_000);

  test("the control socket: a hook op of ANOTHER conversation is ignored; this conversation's title that the transcript lacks is a drift, and wins", async () => {
    writeFileSync(transcript(CONV), custom("real"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub) => {
      expect(await until(() => sent(stub).includes("transcript_custom:real"), 20_000)).toBe(true);
      const sock = ctlSocketPath(dir, process.pid);
      writeFileSync(transcript(CONV_B), custom("foreign"));
      await askCtl(sock, { op: "prompt", id: null, sid: CONV_B, transcript: transcript(CONV_B), title: "foreign" });
      await Bun.sleep(800);
      expect(sent(stub)).not.toContain("transcript_custom:foreign");
      expect(sent(stub)).not.toContain("hook:foreign");
      expect(stub.stats.drifts).toBe(0);
      await askCtl(sock, { op: "prompt", id: null, sid: CONV, transcript: transcript(CONV), title: "from-hook" });
      expect(await until(() => sent(stub).includes("hook:from-hook"), 5_000)).toBe(true);
      expect(stub.stats.drifts).toBe(1);
    });
  }, 60_000);

  test("only a prompt's title is compared: SessionStart's (the name before its hooks ran) and stop's never count", async () => {
    writeFileSync(transcript(CONV), custom("real"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub) => {
      expect(await until(() => sent(stub).includes("transcript_custom:real"), 20_000)).toBe(true);
      const sock = ctlSocketPath(dir, process.pid);
      await sessionStart(CONV, "resume", { session_title: "at-start" }); // the real hook: the op carries the title
      await askCtl(sock, { op: "stop", sid: CONV, transcript: transcript(CONV), title: "at-stop" });
      await Bun.sleep(800);
      expect(sent(stub).filter((t) => t.startsWith("hook:"))).toEqual([]);
      expect(stub.stats.drifts).toBe(0);
    });
  }, 60_000);

  test("a prompt's title split inside a UTF-8 character across two socket writes arrives whole", async () => {
    writeFileSync(transcript(CONV), custom("real"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub) => {
      expect(await until(() => sent(stub).includes("transcript_custom:real"), 20_000)).toBe(true);
      const line = Buffer.from(JSON.stringify({ op: "prompt", id: null, sid: CONV, transcript: transcript(CONV), title: "grå-hook" }) + "\n");
      const cut = line.indexOf(Buffer.from("å")) + 1; // between the two bytes of "å"
      const sock = await Bun.connect({ unix: ctlSocketPath(dir, process.pid), socket: { data() {} } });
      sock.write(line.subarray(0, cut));
      sock.flush();
      await Bun.sleep(100);
      sock.write(line.subarray(cut));
      expect(await until(() => sent(stub).includes("hook:grå-hook"), 5_000)).toBe(true);
      sock.end();
    });
  }, 60_000);

  test("EINWEAVE_SESSION_KEY fixed + /clear: the session key stays, the NEW conversation's transcript is read", async () => {
    writeFileSync(transcript(CONV), custom("first"));
    writeFileSync(transcript(CONV_B), custom("after-clear"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, { EINWEAVE_SESSION_KEY: "fixed-key-1" }, async (stub) => {
      expect(await until(() => sent(stub).includes("transcript_custom:first"), 20_000)).toBe(true);
      await sessionStart(CONV_B, "clear");
      expect(await until(() => sent(stub).includes("transcript_custom:after-clear"), 5_000)).toBe(true);
      appendFileSync(transcript(CONV), custom("old-conversation"));
      await Bun.sleep(800);
      expect(sent(stub)).not.toContain("transcript_custom:old-conversation");
      // The new conversation's own hook op counts (its id is the MAPPED conversation, not the fixed session key).
      await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: CONV_B, transcript: transcript(CONV_B), title: "hook-b" });
      expect(await until(() => sent(stub).includes("hook:hook-b"), 5_000)).toBe(true);
    });
  }, 60_000);

  test("/clear from a hook that sends no transcript (an older hook): the old conversation's transcript is no longer read", async () => {
    writeFileSync(transcript(CONV), custom("first"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, { EINWEAVE_SESSION_KEY: "fixed-key-2" }, async (stub) => {
      expect(await until(() => sent(stub).includes("transcript_custom:first"), 20_000)).toBe(true);
      await sessionStart(CONV_B, "clear", { transcript_path: undefined });
      await Bun.sleep(500);
      appendFileSync(transcript(CONV), custom("old-conversation"));
      await Bun.sleep(800);
      expect(sent(stub)).not.toContain("transcript_custom:old-conversation");
    });
  }, 60_000);

  test("first scan of a 200 MB transcript: the window's prompts still get their control replies in < 50 ms", async () => {
    // ~1 KB message lines (what a long conversation is made of), the title at the very end.
    const line = JSON.stringify({ type: "user", sessionId: CONV, message: { role: "user", content: "x".repeat(900) } }) + "\n";
    const block = line.repeat(Math.ceil((1 << 20) / line.length));
    const t = transcript(CONV);
    writeFileSync(t, "");
    for (let i = 0; i < 200; i++) appendFileSync(t, block);
    appendFileSync(t, custom("big"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub, client) => {
      // The scan starts once the server's naming setting turned the reader on.
      expect(await until(async () => (await status(client)).readsWindowName === true, 20_000)).toBe(true);
      const sock = ctlSocketPath(dir, process.pid);
      const lat: number[] = [];
      const deadline = Date.now() + 60_000;
      // Prompts until the scan has reached the end (the title is sent). Each one also pokes the tracker.
      while (!sent(stub).includes("transcript_custom:big")) {
        if (Date.now() > deadline) throw new Error(`the scan never finished (${lat.length} prompts)`);
        const t0 = performance.now();
        const res = await askCtl(sock, { op: "prompt", id: null, sid: CONV, transcript: t });
        if (res) lat.push(performance.now() - t0);
        await Bun.sleep(5);
      }
      // Not vacuous: the replies were timed WHILE the scan ran.
      expect(lat.length, `prompts answered during the scan: ${lat.length}`).toBeGreaterThanOrEqual(3);
      expect(Math.max(...lat), `slowest of ${lat.length}: ${lat.map((x) => x.toFixed(1)).join(",")}`).toBeLessThan(50);
    });
  }, 120_000);

  test("a transcript that is a symlink out of Claude's config dir is never read", async () => {
    const outside = join(dir, "outside.jsonl");
    writeFileSync(outside, custom("secret"));
    symlinkSync(outside, transcript(CONV));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub, client) => {
      expect(await until(async () => (await status(client)).readsWindowName === true, 20_000)).toBe(true);
      await Bun.sleep(1_000);
      expect(sent(stub)).not.toContain("transcript_custom:secret");
    });
  }, 60_000);

  test("a new Session on the same conversation (the socket replaced for another kind) gets the current name again", async () => {
    writeFileSync(transcript(CONV), custom("kept"));
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, {}, async (stub, client) => {
      expect(await until(() => sent(stub).includes("transcript_custom:kept"), 20_000)).toBe(true);
      const opens = stub.stats.authSessionInfo.length;
      await connect(client, { kind: "gateway" });
      expect(await until(() => stub.stats.authSessionInfo.length > opens, 10_000)).toBe(true);
      expect(await until(() => sent(stub).filter((t) => t === "transcript_custom:kept").length >= 2, 5_000)).toBe(true);
    });
  }, 60_000);
});

// RFC-039 D7: the window named after its checkout. The test stands in for the mod: its watch relay (the ctl `watch`
// stream) and its `/root` posts on the mod socket; and for the 0.55 prompt hook (`printsTitle`).
describe("the window follows its checkout (RFC-039 D7)", () => {
  const D7 = { nameFollowsRuntime: true, runtimeNameFollowsCheckout: true };
  const repoOn = (branch: string) => {
    const repo = mkdtempSync(join(dir, "repo-"));
    const g = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
    g("init", "-q", "-b", branch);
    g("commit", "-q", "--allow-empty", "-m", "c");
    return repo;
  };
  const postRoot = (path: string) => fetch("http://einweave/root", { method: "POST", body: JSON.stringify({ path }), unix: modSocketPath(dir, process.pid) } as RequestInit);
  const renameSeen = () => fetch("http://einweave/rename-seen", { method: "POST", unix: modSocketPath(dir, process.pid) } as RequestInit);
  const relay = async () => {
    const sock = await Bun.connect({ unix: ctlSocketPath(dir, process.pid), socket: { data() {} } });
    sock.write(JSON.stringify({ op: "watch" }) + "\n");
    return sock;
  };
  const promptAs = async (conv: string, title: string | null) =>
    (await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: conv, transcript: transcript(conv), title, printsTitle: true })) as { title?: string } | null;
  const prompt = (title: string | null) => promptAs(CONV, title);
  const ready = async (stub: ReturnType<typeof startAuthStub>, client: Client) => {
    expect(await until(async () => (await status(client)).websocket === "connected", 20_000)).toBe(true);
    expect(await until(async () => (await postRoot("/").catch(() => null))?.ok === true, 10_000)).toBe(true);
  };

  test("a prompt names the window after its checkout (the hook prints it; einweave hears it as `hook`); the next auth declares checkout_title", async () => {
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      expect((await postRoot(repoOn("tasks/4427-unit-key"))).status).toBe(200);
      expect((await prompt(null))?.title).toBe("4427-unit-key");
      expect(await until(() => sent(stub).includes("hook:4427-unit-key"), 5_000)).toBe(true);
      // Claude Code writes the name a hook printed into the transcript; the next prompt's title is compared with it.
      appendFileSync(transcript(CONV), custom("4427-unit-key"));
      expect((await prompt("4427-unit-key"))?.title).toBeUndefined(); // already so
      // A checkout move: the next prompt names it again.
      await postRoot(repoOn("feat/other"));
      expect((await prompt("4427-unit-key"))?.title).toBe("other");
      await client.callTool({ name: "disconnect", arguments: {} });
      await client.callTool({ name: "connect", arguments: {} });
      expect(await until(() => (stub.stats.authCapabilities.at(-1) as string[] | undefined)?.includes("checkout_title") === true, 10_000)).toBe(true);
      expect(stub.stats.drifts).toBe(0);
      w.end();
    });
  }, 60_000);

  test("before the first prompt (no transcript yet) einweave hears the name a hook gave the window, never a person's", async () => {
    // `claude -w 9999-x`: SessionStart named the window before einweave connected; Claude Code writes no transcript yet.
    writeWindowState(dir, CONV, { format: 0, emitted: ["9999-x"], manual: false, transcript: transcript(CONV) });
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      await ready(stub, client);
      expect(await until(() => sent(stub).includes("hook:9999-x"), 5_000)).toBe(true);
    });
    writeWindowState(dir, CONV, { format: 0, emitted: ["9999-x"], manual: true, transcript: transcript(CONV) });
    await run({ naming: D7 }, {}, async (stub, client) => {
      await ready(stub, client);
      await Bun.sleep(1_000);
      expect(sent(stub)).toEqual([]);
    });
  }, 90_000);

  test("a name a person gave (a title none of ours) stops it for good; so does a /rename the mod saw", async () => {
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("main"));
      expect((await prompt("my own name"))?.title).toBeUndefined();
      await postRoot(repoOn("feat/x"));
      expect((await prompt("my own name"))?.title).toBeUndefined();
      w.end();
    });
    writeFileSync(transcript(CONV_B), "");
    await sessionStart(CONV_B, "startup");
    await run({ naming: D7 }, { CLAUDE_CODE_SESSION_ID: CONV_B }, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("main"));
      const p = async (title: string | null) =>
        (await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: CONV_B, transcript: transcript(CONV_B), title, printsTitle: true })) as { title?: string } | null;
      expect((await p(null))?.title).toBe("main");
      expect((await renameSeen()).status).toBe(200);
      await postRoot(repoOn("feat/y"));
      expect((await p("main"))?.title).toBeUndefined();
      w.end();
    });
  }, 90_000);

  test("nothing without the setting, without the mod, or to an older hook; the mod gone drops checkout_title", async () => {
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup");
    await run({ naming: ON }, { EINWEAVE_TEST_MOD_GONE_MS: "200" }, async (stub, client) => {
      await ready(stub, client); // a /root, but no relay: the mod is not here
      await postRoot(repoOn("tasks/9-a"));
      stub.pushNaming(D7);
      expect(await until(async () => (await status(client)).naming?.runtimeNameFollowsCheckout === true, 5_000)).toBe(true);
      expect((await prompt(null))?.title).toBeUndefined(); // no relay
      const w = await relay();
      await Bun.sleep(100);
      const older = (await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: CONV, transcript: transcript(CONV), title: null })) as { title?: string };
      expect(older.title).toBeUndefined(); // a hook that does not print it
      stub.pushNaming(ON);
      expect(await until(async () => (await status(client)).naming?.runtimeNameFollowsCheckout === false, 5_000)).toBe(true);
      expect((await prompt(null))?.title).toBeUndefined(); // the setting off
      stub.pushNaming(D7);
      expect(await until(async () => (await status(client)).naming?.runtimeNameFollowsCheckout === true, 5_000)).toBe(true);
      expect((await prompt(null))?.title).toBe("9-a");
      w.end();
      await Bun.sleep(500); // past the grace: the mod is gone
      await client.callTool({ name: "disconnect", arguments: {} });
      await client.callTool({ name: "connect", arguments: {} });
      expect(await until(() => stub.stats.authCapabilities.length >= 2, 10_000)).toBe(true);
      expect(stub.stats.authCapabilities.at(-1)).toEqual(["session_title"]); // SDK 0.51: `change` is no longer declared
    });
  }, 60_000);

  test("the settings a connect heard are cached for the profile: disconnected, the window still follows its checkout", async () => {
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      expect(await until(() => existsSync(join(dir, "naming.json")), 5_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "naming.json"), "utf8"))).toMatchObject({ format: 1, naming: D7 });
      await client.callTool({ name: "disconnect", arguments: {} });
      expect(await until(async () => (await status(client)).websocket !== "connected", 5_000)).toBe(true);
      const repo = repoOn("tasks/77-offline");
      await postRoot(repo);
      expect((await prompt(null))?.title).toBe("77-offline");
      // A branch switch moves no root (the mod posts none): the next prompt still sees it.
      Bun.spawnSync(["git", "-C", repo, "switch", "-q", "-c", "feat/z"]);
      expect((await prompt("77-offline"))?.title).toBe("z");
      w.end();
    });
  }, 60_000);

  test("before the mod reports a root, the SessionStart hook's cwd is the window's (a `claude -w` start), not the project dir", async () => {
    const wt = repoOn("tasks/55-wt");
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup", { cwd: wt });
    await run({ naming: ON }, { CLAUDE_PROJECT_DIR: dir }, async (stub, client) => {
      expect(await until(async () => (await status(client)).websocket === "connected", 20_000)).toBe(true);
      expect((stub.stats.authSessionInfo[0] as Record<string, string> | undefined)?.branchName).toBe("tasks/55-wt");
      // A later SessionStart in the same window (/clear) reports a cwd a shell `cd` may have moved: not the root.
      writeFileSync(transcript(CONV_B), "");
      await sessionStart(CONV_B, "clear", { cwd: repoOn("tasks/66-elsewhere") });
      const before = stub.stats.authSessionInfo.length;
      await client.callTool({ name: "disconnect", arguments: {} });
      await client.callTool({ name: "connect", arguments: {} });
      expect(await until(() => stub.stats.authSessionInfo.length > before, 10_000)).toBe(true);
      expect((stub.stats.authSessionInfo.at(-1) as Record<string, string>).branchName).toBe("tasks/55-wt");
    });
  }, 60_000);

  test("a person's name stays a person's though another window was named so after its checkout; /clear carries it", async () => {
    writeFileSync(transcript(CONV), "");
    writeFileSync(transcript(CONV_B), "");
    writeWindowState(dir, "other-window", { format: 0, emitted: ["main"], manual: false, transcript: transcript(CONV) });
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/a"));
      expect((await prompt("main"))?.title).toBeUndefined(); // `/rename main`: a person's
      await sessionStart(CONV_B, "clear", { session_title: "main" });
      expect((await promptAs(CONV_B, "main"))?.title).toBeUndefined(); // the parent's state came with its title
      w.end();
    });
  }, 60_000);

  test("/clear from a window never named after its checkout: the title it carries is a person's", async () => {
    writeFileSync(transcript(CONV), "");
    writeFileSync(transcript(CONV_B), "");
    writeWindowState(dir, "other-window", { format: 0, emitted: ["main"], manual: false, transcript: transcript(CONV) });
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/a"));
      // An older hook's prompt: the window is known, but nothing names it (no state).
      await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: CONV, transcript: transcript(CONV), title: "main" });
      await sessionStart(CONV_B, "clear", { session_title: "main" });
      expect((await promptAs(CONV_B, "main"))?.title).toBeUndefined();
      w.end();
    });
  }, 60_000);

  test("/branch and /clear from a window that follows its checkout keep following", async () => {
    writeFileSync(transcript(CONV), "");
    writeFileSync(transcript(CONV_B), "");
    writeFileSync(transcript(CONV_C), "");
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/a"));
      expect((await prompt(null))?.title).toBe("a");
      // A bare /branch titles the fork `<first prompt> (Branch)`, never the parent's name (measured, CC 2.1.336).
      await sessionStart(CONV_B, "fork", { session_title: "hi (Branch 2)" });
      await postRoot(repoOn("feat/b"));
      expect((await promptAs(CONV_B, "hi (Branch 2)"))?.title).toBe("b");
      await sessionStart(CONV_C, "clear", { session_title: "b" });
      await postRoot(repoOn("feat/e"));
      expect((await promptAs(CONV_C, "b"))?.title).toBe("e");
      w.end();
    });
  }, 60_000);

  test("a fresh --fork-session (no parent known) adopts its carried name only from a window still following its checkout", async () => {
    writeWindowState(dir, CONV, { format: 0, emitted: ["a"], manual: false, transcript: transcript(CONV) });
    writeWindowState(dir, "renamed-window", { format: 0, emitted: ["b"], manual: true, transcript: transcript(CONV) });
    writeFileSync(transcript(CONV), "");
    writeFileSync(transcript(CONV_B), "");
    writeFileSync(transcript(CONV_C), "");
    await sessionStart(CONV_B, "fork", { session_title: "a" });
    await run({ naming: D7 }, { CLAUDE_CODE_SESSION_ID: CONV_B }, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/c"));
      expect((await promptAs(CONV_B, "a"))?.title).toBe("c");
      w.end();
    });
    await sessionStart(CONV_C, "fork", { session_title: "b" });
    await run({ naming: D7 }, { CLAUDE_CODE_SESSION_ID: CONV_C }, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/d"));
      expect((await promptAs(CONV_C, "b"))?.title).toBeUndefined();
      w.end();
    });
  }, 90_000);

  test("EnterWorktree moves the transcript: the hook's path is the one read (auto sees the person's name; the state keeps the new path)", async () => {
    writeFileSync(transcript(CONV), "");
    await sessionStart(CONV, "startup"); // the mapping records the transcript's first path
    const moved = join(cfg, "projects", "-moved", `${CONV}.jsonl`);
    mkdirSync(join(cfg, "projects", "-moved"), { recursive: true });
    rmSync(transcript(CONV));
    writeFileSync(moved, custom("keep"));
    // Already a person's name before the move: the prompt changes nothing but where the transcript is.
    writeWindowState(dir, CONV, { format: 0, emitted: [], manual: true, transcript: transcript(CONV) });
    const stored = () => JSON.parse(readFileSync(join(dir, "window-names", `${CONV}.json`), "utf8")).transcript;
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/zz"));
      const p = async (title: string | null) =>
        (await askCtl(ctlSocketPath(dir, process.pid), { op: "prompt", id: null, sid: CONV, transcript: moved, title, printsTitle: true })) as { title?: string } | null;
      expect((await p("keep"))?.title).toBeUndefined(); // `/rename keep`: manual
      expect(stored()).toBe(moved);
      const after = JSON.parse(String(((await client.callTool({ name: "window_name", arguments: { auto: true } })) as any).content[0].text));
      expect(after).toMatchObject({ manual: false, emitted: ["keep"] });
      expect((await p("keep"))?.title).toBe("zz");
      expect(stored()).toBe(moved);
      w.end();
    });
  }, 60_000);

  test("window_name: shows the state; auto hands a person-named window back to its checkout, renamed at the next prompt", async () => {
    writeFileSync(transcript(CONV), custom("my own name"));
    await sessionStart(CONV, "startup");
    await run({ naming: D7 }, {}, async (stub, client) => {
      const w = await relay();
      await ready(stub, client);
      await postRoot(repoOn("feat/back"));
      expect((await prompt("my own name"))?.title).toBeUndefined(); // a person's name: manual
      const shown = async (args: Record<string, unknown> = {}) => JSON.parse(String(((await client.callTool({ name: "window_name", arguments: args })) as any).content[0].text));
      expect(await shown()).toMatchObject({ setting: true, mod: true, checkout: "back", manual: true });
      const after = await shown({ auto: true });
      expect(after).toMatchObject({ manual: false, emitted: ["my own name"] });
      expect(after.note).toMatch(/next prompt/);
      expect((await prompt("my own name"))?.title).toBe("back");
      w.end();
    });
  }, 60_000);
});

