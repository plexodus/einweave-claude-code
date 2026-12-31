/** RFC-039 D7: naming the window after its checkout, and stopping once a person names it. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, followerEmitted, inherit, readState, sweepStates, windowNamesDir, writeState, type WindowNameState } from "../window-name";

const T = "/x/conv.jsonl";
const st = (emitted: string[], manual = false): WindowNameState => ({ format: 0, emitted, manual, transcript: T });

describe("decide", () => {
  test("setting off, or the hook did not say the title: nothing", () => {
    expect(decide({ on: false, name: "wt", hookTitle: null, state: null, transcript: T })).toEqual({});
    expect(decide({ on: true, name: "wt", hookTitle: undefined, state: null, transcript: T })).toEqual({});
  });

  test("no custom title yet: the window is named after the checkout, and the name is remembered as ours", () => {
    expect(decide({ on: true, name: "4427-x", hookTitle: null, state: null, transcript: T })).toEqual({ title: "4427-x", state: st(["4427-x"]) });
  });

  test("already named so: nothing", () => {
    expect(decide({ on: true, name: "wt", hookTitle: "wt", state: st(["wt"]), transcript: T })).toEqual({});
  });

  test("the checkout moved: our old name is replaced by the new one", () => {
    expect(decide({ on: true, name: "feat-b", hookTitle: "feat-a", state: st(["feat-a"]), transcript: T })).toEqual({
      title: "feat-b",
      state: st(["feat-a", "feat-b"]),
    });
  });

  test("a lost emit (the window still shows our older name) is not a person's name: emitted again", () => {
    const d = decide({ on: true, name: "feat-b", hookTitle: "feat-a", state: st(["feat-a", "feat-b"]), transcript: T });
    expect(d.title).toBe("feat-b");
    expect(d.state?.manual).toBe(false);
  });

  test("a title nobody here emitted is a person's: manual, and nothing is emitted again", () => {
    const d = decide({ on: true, name: "feat-b", hookTitle: "my name", state: st(["feat-a"]), transcript: T });
    expect(d).toEqual({ state: st(["feat-a"], true) });
    expect(decide({ on: true, name: "feat-c", hookTitle: "feat-a", state: d.state!, transcript: T })).toEqual({});
  });

  test("a fresh fork's carried title (no parent known) is adopted when a following conversation emitted it", () => {
    const adopt = (t: string) => t === "main";
    const d = decide({ on: true, name: "other-wt", hookTitle: "main", state: null, transcript: T, adopt });
    expect(d).toEqual({ title: "other-wt", state: st(["main", "other-wt"]) });
    // Same name as carried: adopted, nothing to emit.
    expect(decide({ on: true, name: "main", hookTitle: "main", state: null, transcript: T, adopt })).toEqual({ state: st(["main"]) });
  });

  test("adoption is only for a conversation with no state: one with state that shows a name it never emitted was named by a person", () => {
    const d = decide({ on: true, name: "feat-b", hookTitle: "main", state: st(["feat-a"]), transcript: T, adopt: () => true });
    expect(d).toEqual({ state: st(["feat-a"], true) });
  });

  test("nothing to name it after (detached main checkout, no git): nothing, and a person's title still counts as manual", () => {
    expect(decide({ on: true, name: null, hookTitle: null, state: null, transcript: T })).toEqual({});
    expect(decide({ on: true, name: null, hookTitle: "mine", state: null, transcript: T }).state?.manual).toBe(true);
  });
});

describe("inherit (/clear, in-window /branch)", () => {
  test("a bare /branch's own title (`<first prompt> (Branch[ N])`) is Claude Code's: counted as ours, so the fork follows", () => {
    expect(inherit(st(["a"]), "fork", "hi (Branch)", "/y.jsonl")).toEqual({ ...st(["a", "hi (Branch)"]), transcript: "/y.jsonl" });
    expect(inherit(st(["a"]), "fork", "fix it (Branch 3)", T).emitted).toEqual(["a", "fix it (Branch 3)"]);
    const d = decide({ on: true, name: "b", hookTitle: "hi (Branch)", state: inherit(st(["a"]), "fork", "hi (Branch)", T), transcript: T });
    expect(d.title).toBe("b");
  });

  test("`/branch <name>` is a person's name, and /clear never generates one: the parent's names only", () => {
    expect(inherit(st(["a"]), "fork", "mine", T).emitted).toEqual(["a"]);
    expect(inherit(st(["a"]), "fork", "hi (Branch) later", T).emitted).toEqual(["a"]);
    expect(inherit(st(["a"]), "clear", "hi (Branch)", T).emitted).toEqual(["a"]);
    expect(decide({ on: true, name: "b", hookTitle: "mine", state: inherit(st(["a"]), "fork", "mine", T), transcript: T }).state?.manual).toBe(true);
  });

  test("a manual parent's fork stays manual, whatever its title", () => {
    expect(decide({ on: true, name: "b", hookTitle: "hi (Branch)", state: inherit(st(["a"], true), "fork", "hi (Branch)", T), transcript: T })).toEqual({});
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

  test("followerEmitted looks across this profile's conversations that still follow their checkout", () => {
    writeState(dir, "c1", st(["x"]));
    writeState(dir, "c2", st(["y", "z"]));
    writeState(dir, "c3", st(["m"], true));
    expect(followerEmitted(dir, "z")).toBe(true);
    expect(followerEmitted(dir, "w")).toBe(false);
    expect(followerEmitted(dir, "m")).toBe(false); // a person named that window: its names prove nothing
    expect(followerEmitted(join(dir, "none"), "z")).toBe(false);
  });

  test("sweep removes the state of a conversation whose transcript is gone, keeps the rest", () => {
    const live = join(dir, "live.jsonl");
    writeFileSync(live, "");
    writeState(dir, "alive", { ...st(["a"]), transcript: live });
    mkdirSync(join(dir, "projects", "-wt"), { recursive: true });
    writeState(dir, "gone", { ...st(["b"]), transcript: join(dir, "projects", "-wt", "gone.jsonl") });
    const day = (Date.now() - 25 * 3600_000) / 1000;
    utimesSync(join(windowNamesDir(dir), "gone.json"), day, day);
    // A fresh start's state is written before its transcript exists (that appears after the first hook): kept.
    writeState(dir, "fresh", { ...st(["c"]), transcript: join(dir, "projects", "-wt", "fresh.jsonl") });
    sweepStates(dir);
    expect(readState(dir, "alive")).not.toBeNull();
    expect(readState(dir, "gone")).toBeNull();
    expect(readState(dir, "fresh")).not.toBeNull();
  });

  test("sweep keeps a conversation whose transcript moved to another project folder (EnterWorktree moves it)", () => {
    const projects = join(dir, "projects");
    mkdirSync(join(projects, "-wt-b"), { recursive: true });
    writeFileSync(join(projects, "-wt-b", "conv-m.jsonl"), "");
    writeState(dir, "conv-m", { ...st(["a"]), transcript: join(projects, "-wt-a", "conv-m.jsonl") });
    const day = (Date.now() - 25 * 3600_000) / 1000;
    utimesSync(join(windowNamesDir(dir), "conv-m.json"), day, day);
    sweepStates(dir);
    expect(readState(dir, "conv-m")).not.toBeNull();
  });

  // Red: keep every `unknown` → these files stay for ever once the Claude config dir is gone.
  test("sweep: no way to tell whether the transcript exists (projects/ unreadable): kept 30 days, not for ever", () => {
    for (const [id, days] of [["recent", 29], ["old", 31]] as const) {
      writeState(dir, id, { ...st(["a"]), transcript: join(dir, "nowhere", "projects", "-wt", `${id}.jsonl`) });
      const at = Date.now() / 1000 - days * 86_400;
      utimesSync(join(windowNamesDir(dir), `${id}.json`), at, at);
    }
    sweepStates(dir);
    expect(readState(dir, "recent")).not.toBeNull();
    expect(readState(dir, "old")).toBeNull();
  });
});
