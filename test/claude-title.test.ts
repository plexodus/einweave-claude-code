/**
 * RFC-039 D6: the one transcript reader. Claude Code writes the window's name into the conversation's transcript:
 * `{"type":"custom-title","customTitle"}` (/rename, a hook-set title) and `{"type":"ai-title","aiTitle"}` (the
 * generated one). The fixture's two title lines are verbatim from Claude Code 2.1.335 transcripts.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TitleReader } from "../claude-title";

const FIXTURE = new URL("./fixtures/transcripts/titles-2.1.335.jsonl", import.meta.url).pathname;
const custom = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: "s" }) + "\n";
const ai = (t: string) => JSON.stringify({ type: "ai-title", aiTitle: t, sessionId: "s" }) + "\n";
const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "title-"));
  file = join(dir, "t.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("TitleReader", () => {
  test("a real 2.1.335 transcript: the custom title beats the generated one; a quoted marker in a message is not a title", async () => {
    const r = await new TitleReader(FIXTURE).read();
    expect(r).toEqual({ ok: true, custom: "auto-rename", ai: "Review run status", atEof: true });
    writeFileSync(file, readFileSync(FIXTURE, "utf8").split("\n").filter((l) => !l.includes('"customTitle":"auto-rename"')).join("\n"));
    expect(await new TitleReader(file).read()).toEqual({ ok: true, custom: null, ai: "Review run status", atEof: true });
  });

  test("the last record of each kind wins", async () => {
    writeFileSync(file, ai("a1") + custom("c1") + ai("a2") + custom("c2") + user("x"));
    expect(await new TitleReader(file).read()).toMatchObject({ custom: "c2", ai: "a2" });
  });

  test("only a record of the title's own type counts (another type carrying the field is not a title)", async () => {
    writeFileSync(file, custom("real") + JSON.stringify({ type: "summary", about: ["custom-title", "ai-title"], customTitle: "other", aiTitle: "other" }) + "\n");
    expect(await new TitleReader(file).read()).toMatchObject({ custom: "real", ai: null });
  });

  test("reads only what was appended since the last read (offset kept)", async () => {
    writeFileSync(file, custom("c1") + user("x") + user("y"));
    const r = new TitleReader(file);
    await r.read();
    const before = r.stats.parses;
    appendFileSync(file, custom("c2"));
    expect(await r.read()).toMatchObject({ custom: "c2", atEof: true });
    expect(r.stats.parses - before).toBe(1);
  });

  test("a partial last line waits for its newline", async () => {
    const line = custom("late");
    writeFileSync(file, ai("a") + line.slice(0, 20));
    const r = new TitleReader(file);
    expect(await r.read()).toEqual({ ok: true, custom: null, ai: "a", atEof: false });
    appendFileSync(file, line.slice(20));
    expect(await r.read()).toEqual({ ok: true, custom: "late", ai: "a", atEof: true });
  });

  test("a file that shrank is read again from the start, with fresh titles", async () => {
    writeFileSync(file, custom("old") + ai("old-ai") + user("x".repeat(500)));
    const r = new TitleReader(file);
    await r.read();
    truncateSync(file, 0);
    writeFileSync(file, ai("new-ai"));
    expect(await r.read()).toEqual({ ok: true, custom: null, ai: "new-ai", atEof: true });
  });

  test("a line over the limit is skipped, a title after it is read", async () => {
    writeFileSync(file, custom("before") + JSON.stringify({ type: "custom-title", customTitle: "x".repeat(70 * 1024) }) + "\n" + ai("after"));
    expect(await new TitleReader(file).read()).toEqual({ ok: true, custom: "before", ai: "after", atEof: true });
  });

  test("a 5 MB line across many chunks and two reads is skipped without buffering it", async () => {
    const chunk = 4096;
    const r = new TitleReader(file, { chunk, maxLine: 8192 });
    writeFileSync(file, custom("before") + '{"type":"custom-title","customTitle":"' + "y".repeat(2_500_000));
    expect(await r.read()).toMatchObject({ ok: true, custom: "before" });
    appendFileSync(file, "z".repeat(2_500_000) + '"}\n' + custom("after"));
    expect(await r.read()).toEqual({ ok: true, custom: "after", ai: null, atEof: true });
    expect(r.stats.peakCarry).toBeLessThanOrEqual(2 * chunk + 8192);
  });

  test("the rest of an over-long line, read later, is still skipped (not taken for a line of its own)", async () => {
    const r = new TitleReader(file, { chunk: 1024, maxLine: 2048 });
    writeFileSync(file, '{"type":"user","content":"' + "y".repeat(5000));
    await r.read();
    const before = r.stats.parses;
    appendFileSync(file, '","note":"custom-title"}\n' + ai("after"));
    expect(await r.read()).toEqual({ ok: true, custom: null, ai: "after", atEof: true });
    expect(r.stats.parses - before).toBe(1); // only the ai-title line
  });

  test("an I/O error is ok:false, never 'no title'", async () => {
    writeFileSync(file, custom("c"));
    const r = new TitleReader(file);
    expect(await r.read()).toMatchObject({ ok: true, custom: "c" });
    rmSync(file);
    expect(await r.read()).toEqual({ ok: false, custom: "c", ai: null, atEof: false });
  });

  test("a missing file is ok:false (attach before it exists)", async () => {
    expect((await new TitleReader(join(dir, "none.jsonl")).read()).ok).toBe(false);
  });
});
