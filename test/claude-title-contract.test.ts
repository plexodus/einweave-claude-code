/**
 * RFC-039 D6 [R2-M8] — the CONTRACT with the real Claude Code: what `claude` itself writes into a conversation's
 * transcript when the window is named, read by the plugin's one reader (claude-title.ts). The unit tests read a
 * frozen fixture; this catches Claude Code moving the format.
 *
 * Needs the `claude` CLI, so CI (which has none) skips it, loudly. Each run uses its own CLAUDE_CONFIG_DIR: no
 * settings, plugins or history of the person running it are read or written.
 *
 *  - a SessionStart hook's `sessionTitle` and `/rename <name>` need no model call: always run.
 *  - bare `/rename` (Claude Code generates the name) needs a conversation and a model call: only with
 *    ANTHROPIC_API_KEY set (an isolated config has no other credential), skipped loudly otherwise.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TitleReader } from "../claude-title";

const CLAUDE = Bun.which("claude");
const API_KEY = process.env.ANTHROPIC_API_KEY;
if (!CLAUDE) console.warn("⚠️  claude-title-contract: SKIPPED — no `claude` on PATH (run locally before a title-reader change)");
else if (!API_KEY) console.warn("⚠️  claude-title-contract: bare /rename SKIPPED — needs ANTHROPIC_API_KEY (a model call)");

let dir = "";
let cfg = "";
let work = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ewcc-"));
  cfg = join(dir, "cfg");
  work = join(dir, "work");
  mkdirSync(cfg);
  mkdirSync(work);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One `claude -p` run in the isolated config; its output, for the failure message. */
async function claude(args: string[], env: Record<string, string> = {}): Promise<string> {
  const proc = Bun.spawn([CLAUDE!, "-p", ...args], {
    cwd: work,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CLAUDE_CONFIG_DIR: cfg, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 90_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`claude ${args.join(" ")} exited ${code}: ${out}${err}`);
  return out + err;
}

/** The one transcript the runs wrote (`<cfg>/projects/<cwd>/<conversation>.jsonl`). */
function transcriptFile(): { path: string; id: string } {
  const projects = join(cfg, "projects");
  const found = readdirSync(projects).flatMap((d) =>
    readdirSync(join(projects, d))
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ path: join(projects, d, f), id: f.slice(0, -".jsonl".length) }))
  );
  expect(found.length, `transcripts: ${JSON.stringify(found)}`).toBe(1);
  return found[0]!;
}

describe.skipIf(!CLAUDE)("the real Claude Code names the window where the reader looks (RFC-039 R2-M8)", () => {
  test("a SessionStart hook's sessionTitle is the custom title; a /rename <name> later on the same conversation replaces it", async () => {
    const hook = { hookSpecificOutput: { hookEventName: "SessionStart", sessionTitle: "from-hook" } };
    writeFileSync(
      join(cfg, "settings.json"),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo '${JSON.stringify(hook)}'` }] }] } })
    );
    // `/cost` needs no model call; the conversation (and the hook's title) is written all the same.
    await claude(["/cost"]);
    const t = transcriptFile();
    const reader = new TitleReader(t.path);
    expect(await reader.read()).toMatchObject({ ok: true, custom: "from-hook", atEof: true });

    // Same conversation, appended: the reader goes on from its offset and sees the rename.
    await claude(["--resume", t.id, "/rename contract-x"]);
    expect(transcriptFile().path).toBe(t.path);
    expect(await reader.read()).toMatchObject({ ok: true, custom: "contract-x", atEof: true });
  }, 300_000);

  test.skipIf(!API_KEY)("bare /rename after a turn: Claude Code's generated name is the custom title", async () => {
    const env = { ANTHROPIC_API_KEY: API_KEY! };
    await claude(["--bare", "Reply with the single word: ok"], env);
    const t = transcriptFile();
    await claude(["--bare", "--resume", t.id, "/rename"], env);
    const titles = await new TitleReader(t.path).read();
    expect(titles.ok).toBe(true);
    expect(typeof titles.custom === "string" && titles.custom.length > 0, JSON.stringify(titles)).toBe(true);
  }, 300_000);
});
