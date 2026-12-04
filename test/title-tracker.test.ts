/**
 * RFC-039 D6: when the window's name is read, what is sent, and when Claude Code's format is reported as moved.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TitleTracker, type TitleTrackerDeps, type TitleReaderLike } from "../title-tracker";
import type { TranscriptTitles } from "../claude-title";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const custom = (t: string) => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: "s" }) + "\n";
const ai = (t: string) => JSON.stringify({ type: "ai-title", aiTitle: t, sessionId: "s" }) + "\n";

/** A reader whose answer the test sets; counts reads. */
function fakeReader(initial: Partial<TranscriptTitles> = {}) {
  const state = { reads: 0, next: { ok: true, custom: null, ai: null, atEof: true, ...initial } as TranscriptTitles };
  const reader: TitleReaderLike = {
    read: async () => {
      state.reads++;
      return { ...state.next };
    },
  };
  return { state, reader };
}

/** A watch the test fires by hand. */
function fakeWatch() {
  const w = { fire: () => {}, open: 0 };
  const watch: TitleTrackerDeps["watch"] = (_p, onChange) => {
    w.open++;
    w.fire = onChange;
    return { close: () => w.open-- };
  };
  return { w, watch };
}

function tracker(over: Partial<TitleTrackerDeps> = {}, hasSession = () => true) {
  const sent: Array<[string | null, string]> = [];
  let drifts = 0;
  const t = new TitleTracker({
    setTitle: (title, source) => sent.push([title, source]),
    drift: () => hasSession() && (drifts++, true),
    throttleMs: 40,
    tickMs: 60_000,
    stat: async () => null,
    ...over,
  });
  return { t, sent, drifts: () => drifts };
}

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "tracker-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("TitleTracker", () => {
  test("THROTTLE, not debounce: a steady stream of watch events still reads every throttle window", async () => {
    const { state, reader } = fakeReader({ custom: "c" });
    const { w, watch } = fakeWatch();
    const { t } = tracker({ reader: () => reader, watch, throttleMs: 50 });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    const start = state.reads;
    for (let i = 0; i < 50; i++) {
      w.fire();
      await sleep(10);
    }
    expect(state.reads - start).toBeGreaterThanOrEqual(6); // ~500 ms / 50 ms; a resetting debounce reads 0 times here
    t.enable(false);
  });

  test("the custom title wins over the generated one; the generated one when there is no custom title", async () => {
    const { state, reader } = fakeReader({ ai: "gen" });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    state.next = { ok: true, custom: "mine", ai: "gen", atEof: true };
    t.poke();
    await sleep(80);
    expect(sent).toEqual([["gen", "transcript_ai"], ["mine", "transcript_custom"]]);
    t.enable(false);
  });

  test("attached before the transcript exists: read once it appears (poke), from a real file", async () => {
    const file = join(dir, "s.jsonl");
    const { t, sent } = tracker();
    t.attach(file);
    t.enable(true);
    await sleep(80);
    expect(sent).toEqual([]); // no file: a failed read sends nothing
    writeFileSync(file, ai("gen") + custom("named"));
    t.poke();
    await sleep(100);
    expect(sent).toEqual([["named", "transcript_custom"]]);
    t.enable(false);
  });

  test("turned on with no path: the mapping is asked at once (not at the first tick)", async () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, custom("at-once"));
    const { t, sent } = tracker({ lookup: () => file, tickMs: 60_000 });
    t.enable(true);
    await sleep(100);
    expect(sent).toEqual([["at-once", "transcript_custom"]]);
    t.enable(false);
  });

  test("no path yet: the tick asks the mapping (lookup) and attaches", async () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, custom("from-map"));
    let known: string | null = null;
    const { t, sent } = tracker({ lookup: () => known, tickMs: 30 });
    t.enable(true);
    await sleep(60);
    expect(sent).toEqual([]);
    known = file;
    await sleep(150);
    expect(sent).toEqual([["from-map", "transcript_custom"]]);
    t.enable(false);
  });

  test("off: nothing is read or watched", async () => {
    const { state, reader } = fakeReader({ custom: "c" });
    const { w, watch } = fakeWatch();
    const { t, sent } = tracker({ reader: () => reader, watch });
    t.attach("/x/t.jsonl");
    t.poke();
    t.hookTitle("c");
    await sleep(80);
    expect([state.reads, w.open, sent.length]).toEqual([0, 0, 0]);
    t.enable(true);
    await sleep(80);
    t.enable(false);
    const reads = state.reads;
    w.fire();
    t.poke();
    await sleep(80);
    expect([state.reads - reads, w.open]).toEqual([0, 0]);
  });

  test("off with no path: the mapping is not even asked", async () => {
    let asked = 0;
    const { t } = tracker({ lookup: () => (asked++, null), tickMs: 20 });
    t.poke();
    t.hookTitle("x");
    await sleep(60);
    expect(asked).toBe(0);
  });

  test("off → on reads again and sends the current value again", async () => {
    const { reader } = fakeReader({ custom: "c" });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.enable(false);
    t.enable(true);
    await sleep(80);
    expect(sent).toEqual([["c", "transcript_custom"], ["c", "transcript_custom"]]);
    t.enable(false);
  });

  test("an I/O error never sends null", async () => {
    const { state, reader } = fakeReader({ custom: "c" });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    state.next = { ok: false, custom: null, ai: null, atEof: false };
    t.poke();
    await sleep(80);
    expect(sent).toEqual([["c", "transcript_custom"]]);
    t.enable(false);
  });

  test("nothing is sent before a read has reached the end of the file", async () => {
    const { state, reader } = fakeReader({ ai: "half", atEof: false });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    expect(sent).toEqual([]);
    state.next = { ok: true, custom: null, ai: "whole", atEof: true };
    t.poke();
    await sleep(80);
    expect(sent).toEqual([["whole", "transcript_ai"]]);
    t.enable(false);
  });

  test("drift: the hook's value disagrees with the reader at EOF → drift once, the hook's value is sent until the reader's custom moves", async () => {
    const { state, reader } = fakeReader({ custom: null, ai: "gen" });
    const { t, sent, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.hookTitle("hooked");
    await sleep(80);
    expect(drifts()).toBe(1);
    expect(sent.at(-1)).toEqual(["hooked", "hook"]);
    t.hookTitle("hooked"); // the same mismatch again: no second report
    await sleep(80);
    expect(drifts()).toBe(1);
    state.next = { ok: true, custom: "later", ai: "gen", atEof: true };
    t.poke();
    await sleep(80);
    expect(sent.at(-1)).toEqual(["later", "transcript_custom"]);
    t.enable(false);
  });

  test("a hook value waits for a read at EOF: no drift while the reader is mid-line, compared once it gets there", async () => {
    const { state, reader } = fakeReader({ custom: null, atEof: false });
    const { t, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    t.hookTitle("x");
    await sleep(80);
    t.poke();
    await sleep(80);
    expect(drifts()).toBe(0);
    state.next = { ok: true, custom: "x", ai: null, atEof: true };
    t.poke();
    await sleep(80);
    expect(drifts()).toBe(0); // the reader got there and agrees
    t.enable(false);
  });

  test("no drift when the hook input had no title field", async () => {
    const { reader } = fakeReader({ custom: "reader-says", atEof: true });
    const { t, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    t.hookTitle(undefined);
    await sleep(80);
    t.hookTitle(undefined);
    await sleep(80);
    expect(drifts()).toBe(0);
    t.enable(false);
  });

  test("/rename, then a prompt inside the throttle window: the hook is compared with a read made after it → no drift (real file)", async () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, custom("old"));
    const { w, watch } = fakeWatch(); // events never fire: the rename's watch event is lost
    const { t, sent, drifts } = tracker({ watch });
    t.attach(file);
    t.enable(true);
    await sleep(80);
    expect(sent).toEqual([["old", "transcript_custom"]]);
    appendFileSync(file, custom("new"));
    t.hookTitle("new");
    await sleep(100);
    expect(drifts()).toBe(0);
    expect(sent.at(-1)).toEqual(["new", "transcript_custom"]);
    void w;
    t.enable(false);
  });

  test("replay: a new Session gets the current value; nothing before there is one", async () => {
    const { reader } = fakeReader({ custom: "c" });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    t.replay();
    expect(sent).toEqual([]);
    await sleep(80);
    t.replay();
    expect(sent).toEqual([["c", "transcript_custom"], ["c", "transcript_custom"]]);
    t.enable(false);
  });

  test("a new conversation: the old reader's late answer is dropped, the new transcript is read", async () => {
    const a = fakeReader({ custom: "old-conv" });
    const b = fakeReader({ custom: "new-conv" });
    let slow: (() => void) | null = null;
    const slowA: TitleReaderLike = { read: () => new Promise((r) => (slow = () => r({ ok: true, custom: "old-conv", ai: null, atEof: true }))) };
    const { t, sent } = tracker({ reader: (p) => (p === "/a" ? slowA : b.reader), watch: fakeWatch().watch });
    t.attach("/a");
    t.enable(true);
    await sleep(60); // the read of /a is in flight
    t.attach("/b");
    await sleep(60);
    slow!();
    await sleep(60);
    expect(sent).toEqual([["new-conv", "transcript_custom"]]);
    void a;
    t.enable(false);
  });

  test("a stat change on the tick reads (a dropped watch event)", async () => {
    const { state, reader } = fakeReader({ custom: "c" });
    let size = 1;
    const { t } = tracker({ reader: () => reader, watch: fakeWatch().watch, tickMs: 30, stat: async () => ({ size, mtimeMs: 1 }) });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(150);
    const reads = state.reads;
    await sleep(100);
    expect(state.reads).toBe(reads); // unchanged stat: no read
    size = 2;
    await sleep(120);
    expect(state.reads).toBe(reads + 1);
    t.enable(false);
  });

  test("another hook names the window after our prompt's value: no drift, the reader's name (real file)", async () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, custom("Y"));
    const { t, sent, drifts } = tracker({ watch: fakeWatch().watch });
    t.attach(file);
    t.enable(true);
    await sleep(80);
    t.hookTitle("Y"); // the name before this UserPromptSubmit's hooks ran
    appendFileSync(file, custom("Z")); // another plugin's hook renamed the window in the same event
    await sleep(100);
    expect(drifts()).toBe(0);
    expect(sent.at(-1)).toEqual(["Z", "transcript_custom"]);
    t.hookTitle("Z");
    await sleep(100);
    expect(drifts()).toBe(0);
    expect(sent.at(-1)).toEqual(["Z", "transcript_custom"]);
    t.enable(false);
  });

  test("after a drift, a later prompt that agrees with the reader again ends the hook's override", async () => {
    const { reader } = fakeReader({ custom: "B" });
    const { t, sent, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.hookTitle("A");
    await sleep(80);
    expect(drifts()).toBe(1);
    expect(sent.at(-1)).toEqual(["A", "hook"]);
    t.hookTitle("B");
    await sleep(80);
    expect(sent.at(-1)).toEqual(["B", "transcript_custom"]);
    t.enable(false);
  });

  test("a hook value that arrives while a read is in flight waits for the next read", async () => {
    let answer: ((r: TranscriptTitles) => void) | null = null;
    let custom_: string | null = "old";
    const reader: TitleReaderLike = {
      read: () =>
        answer === null && custom_ === "pending"
          ? new Promise((r) => (answer = r))
          : Promise.resolve({ ok: true, custom: custom_, ai: null, atEof: true }),
    };
    const { t, sent, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80); // "old" read at EOF
    custom_ = "pending";
    t.poke();
    await sleep(60); // that read is in flight now
    expect(answer).not.toBeNull();
    t.hookTitle("new"); // /rename new, then a prompt: arrived after the in-flight read began
    custom_ = "new";
    answer!({ ok: true, custom: "old", ai: null, atEof: true }); // what the file held when that read began
    await sleep(100);
    expect(drifts()).toBe(0);
    expect(sent.at(-1)).toEqual(["new", "transcript_custom"]);
    t.enable(false);
  });

  test("a drift found with no Session is owed: the next replay reports it, once", async () => {
    const { reader } = fakeReader({ custom: null });
    let has = false;
    const { t, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch }, () => has);
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.hookTitle("hooked");
    await sleep(80);
    expect(drifts()).toBe(0); // no Session to report it on
    has = true;
    t.replay();
    expect(drifts()).toBe(1);
    t.replay();
    expect(drifts()).toBe(1);
    t.enable(false);
  });

  test("the tick follows the mapping to a new conversation with no hook op (a lost SessionStart)", async () => {
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    writeFileSync(a, custom("first"));
    writeFileSync(b, custom("second"));
    let mapped = a;
    const { t, sent } = tracker({ lookup: () => mapped, watch: fakeWatch().watch, tickMs: 30 });
    t.enable(true);
    await sleep(100);
    expect(sent.at(-1)).toEqual(["first", "transcript_custom"]);
    mapped = b;
    await sleep(150);
    expect(sent.at(-1)).toEqual(["second", "transcript_custom"]);
    t.enable(false);
  });

  test("follow(): the mapped conversation is attached before a replay, so a new Session never gets the old name", async () => {
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    writeFileSync(a, custom("first"));
    writeFileSync(b, custom("second"));
    let mapped = a;
    const { t, sent } = tracker({ lookup: () => mapped, watch: fakeWatch().watch, tickMs: 60_000 });
    t.enable(true);
    await sleep(100);
    mapped = b;
    sent.length = 0;
    t.follow();
    t.replay();
    expect(sent).toEqual([]);
    await sleep(100);
    expect(sent).toEqual([["second", "transcript_custom"]]);
    t.enable(false);
  });

  test("an old conversation's watch ending does not close the new conversation's watch", async () => {
    const gone: Array<() => void> = [];
    let open = 0;
    const watch: TitleTrackerDeps["watch"] = (_p, _c, onGone) => {
      open++;
      gone.push(onGone);
      return { close: () => open-- };
    };
    const { reader } = fakeReader({ custom: "c" });
    const { t } = tracker({ reader: () => reader, watch });
    t.enable(true);
    t.attach("/a");
    t.attach("/b");
    expect(open).toBe(1);
    gone[0]!(); // /a's watcher reports its end late
    expect(open).toBe(1);
    t.enable(false);
  });

  test("D7 emitted(name): sent now as `hook`; the reader's older custom title never sends the old name back; followed once the transcript shows it", async () => {
    const { state, reader } = fakeReader({ custom: "old" });
    const { t, sent, drifts } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.hookTitle("old"); // that prompt's title: the name before the emit
    t.emitted("new");
    expect(sent.at(-1)).toEqual(["new", "hook"]);
    t.poke();
    await sleep(80); // the transcript does not show it yet
    expect(sent.at(-1)).toEqual(["new", "hook"]);
    expect(drifts()).toBe(0);
    state.next = { ok: true, custom: "new", ai: null, atEof: true };
    t.poke();
    await sleep(80);
    expect(sent.at(-1)).toEqual(["new", "transcript_custom"]);
    expect(sent.filter(([n]) => n === "old")).toEqual([["old", "transcript_custom"]]); // only the first read's
    t.enable(false);
  });

  test("D7 emitted(name) before any read reached the end: held until the reader shows it", async () => {
    const { state, reader } = fakeReader({ custom: "old", atEof: false });
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch });
    t.attach("/x/t.jsonl");
    t.enable(true);
    t.emitted("new");
    state.next = { ok: true, custom: "old", ai: null, atEof: true };
    t.poke();
    await sleep(80);
    expect(sent).toEqual([["new", "hook"]]);
    state.next = { ok: true, custom: "new", ai: null, atEof: true };
    t.poke();
    await sleep(80);
    expect(sent.at(-1)).toEqual(["new", "transcript_custom"]);
    t.enable(false);
  });

  test("D7 before the transcript exists (`claude -w` before its first prompt): the name a hook gave the window is sent, then the transcript decides", async () => {
    const { state, reader } = fakeReader();
    state.next = { ok: false, custom: null, ai: null, atEof: false };
    let asked = 0;
    const { t, sent } = tracker({ reader: () => reader, watch: fakeWatch().watch, named: () => (asked++, "9999-x") });
    t.attach("/x/t.jsonl");
    t.enable(true);
    await sleep(80);
    t.poke();
    await sleep(80);
    expect(sent).toEqual([["9999-x", "hook"]]);
    expect(asked).toBe(1); // once: nothing re-read per failed read
    state.next = { ok: true, custom: "9999-x", ai: null, atEof: true };
    t.poke();
    await sleep(80);
    expect(sent.at(-1)).toEqual(["9999-x", "transcript_custom"]);
    // A transcript seen once: a later I/O error is an error, never the old name again.
    state.next = { ok: false, custom: null, ai: null, atEof: false };
    t.poke();
    await sleep(80);
    expect(sent.length).toBe(2);
    t.enable(false);
  });

  test("D7 before the transcript exists: no name given (none, or a person's) sends nothing; a hook name sent since wins", async () => {
    const { state, reader } = fakeReader();
    state.next = { ok: false, custom: null, ai: null, atEof: false };
    const none = tracker({ reader: () => reader, watch: fakeWatch().watch, named: () => null });
    none.t.attach("/x/t.jsonl");
    none.t.enable(true);
    await sleep(80);
    expect(none.sent).toEqual([]);
    none.t.enable(false);
    const later = tracker({ reader: () => reader, watch: fakeWatch().watch, named: () => "stale" });
    later.t.attach("/x/t.jsonl");
    later.t.enable(true);
    later.t.emitted("fresh");
    await sleep(80);
    expect(later.sent).toEqual([["fresh", "hook"]]);
    later.t.enable(false);
  });
});
