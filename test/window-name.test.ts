/** RFC-039 D7: naming the window after its checkout, and stopping once a person names it. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, emittedAnywhere, readState, sweepStates, windowNamesDir, writeState, type WindowNameState } from "../window-name";

const T = "/x/conv.jsonl";
const none = () => false;
const st = (emitted: string[], manual = false): WindowNameState => ({ format: 0, emitted, manual, transcript: T });

describe("decide", () => {
  test("setting off, or the hook did not say the title: nothing", () => {
    expect(decide({ on: false, name: "wt", hookTitle: null, state: null, transcript: T, ours: none })).toEqual({});
    expect(decide({ on: true, name: "wt", hookTitle: undefined, state: null, transcript: T, ours: none })).toEqual({});
  });

  test("no custom title yet: the window is named after the checkout, and the name is remembered as ours", () => {
    expect(decide({ on: true, name: "4427-x", hookTitle: null, state: null, transcript: T, ours: none })).toEqual({ title: "4427-x", state: st(["4427-x"]) });
  });

  test("already named so: nothing", () => {
    expect(decide({ on: true, name: "wt", hookTitle: "wt", state: st(["wt"]), transcript: T, ours: none })).toEqual({});
  });

  test("the checkout moved: our old name is replaced by the new one", () => {
    expect(decide({ on: true, name: "feat-b", hookTitle: "feat-a", state: st(["feat-a"]), transcript: T, ours: none })).toEqual({
      title: "feat-b",
      state: st(["feat-a", "feat-b"]),
    });
  });

  test("a lost emit (the window still shows our older name) is not a person's name: emitted again", () => {
    const d = decide({ on: true, name: "feat-b", hookTitle: "feat-a", state: st(["feat-a", "feat-b"]), transcript: T, ours: none });
    expect(d.title).toBe("feat-b");
    expect(d.state?.manual).toBe(false);
  });

  test("a title nobody here emitted is a person's: manual, and nothing is emitted again", () => {
    const d = decide({ on: true, name: "feat-b", hookTitle: "my name", state: st(["feat-a"]), transcript: T, ours: none });
    expect(d).toEqual({ state: st(["feat-a"], true) });
    expect(decide({ on: true, name: "feat-c", hookTitle: "feat-a", state: d.state!, transcript: T, ours: none })).toEqual({});
  });

  test("a title another conversation emitted (carried by /clear or a fork) is adopted: the window keeps following", () => {
    const d = decide({ on: true, name: "other-wt", hookTitle: "main", state: null, transcript: T, ours: (t) => t === "main" });
    expect(d).toEqual({ title: "other-wt", state: st(["main", "other-wt"]) });
    // Same name as carried: adopted, nothing to emit.
    expect(decide({ on: true, name: "main", hookTitle: "main", state: null, transcript: T, ours: (t) => t === "main" })).toEqual({ state: st(["main"]) });
  });

  test("nothing to name it after (detached main checkout, no git): nothing, and a person's title still counts as manual", () => {
    expect(decide({ on: true, name: null, hookTitle: null, state: null, transcript: T, ours: none })).toEqual({});
    expect(decide({ on: true, name: null, hookTitle: "mine", state: null, transcript: T, ours: none }).state?.manual).toBe(true);
  });
});

describe("state files", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "wn-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("written 0600 in a 0700 dir, read back; a bad conversation id is never a path", () => {
    writeState(dir, "conv-1", st(["a"]));
    expect(readState(dir, "conv-1")).toEqual(st(["a"]));
    expect(statSync(join(windowNamesDir(dir), "conv-1.json")).mode & 0o777).toBe(0o600);
    expect(statSync(windowNamesDir(dir)).mode & 0o777).toBe(0o700);
    writeState(dir, "../escape", st(["a"]));
    expect(readState(dir, "../escape")).toBeNull();
  });

  test("a newer format is never rewritten", () => {
    mkdirSync(windowNamesDir(dir), { recursive: true });
    const f = join(windowNamesDir(dir), "conv-2.json");
    writeFileSync(f, JSON.stringify({ format: 9, other: true }));
    expect(readState(dir, "conv-2")).toBe("newer");
    writeState(dir, "conv-2", st(["a"]));
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ format: 9, other: true });
  });

  test("emittedAnywhere looks across this profile's conversations", () => {
    writeState(dir, "c1", st(["x"]));
    writeState(dir, "c2", st(["y", "z"]));
    expect(emittedAnywhere(dir, "z")).toBe(true);
    expect(emittedAnywhere(dir, "w")).toBe(false);
    expect(emittedAnywhere(join(dir, "none"), "z")).toBe(false);
  });

  test("sweep removes the state of a conversation whose transcript is gone, keeps the rest", () => {
    const live = join(dir, "live.jsonl");
    writeFileSync(live, "");
    writeState(dir, "alive", { ...st(["a"]), transcript: live });
    writeState(dir, "gone", { ...st(["b"]), transcript: join(dir, "gone.jsonl") });
    sweepStates(dir);
    expect(readState(dir, "alive")).not.toBeNull();
    expect(readState(dir, "gone")).toBeNull();
  });
});
