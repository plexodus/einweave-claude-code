/** local-share.ts (1b-2): the per-window switch and the per-folder hide, on disk. */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSees, writeSees, seesLocal, sweepSees, readHidden, writeHidden, hiddenBy } from "../local-share";

function withDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "local-share-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const W = { claudePid: 4242, start: "Sat Dec 12 14:45:05 2026" };

describe("the switch: Claude sees other windows on this machine", () => {
  // Red: default `true` → a session sees them; default `false` → the gateway does not.
  test("unset, the kind decides: a gateway sees them, any other session does not; a person's choice wins", () => {
    expect(seesLocal(null, "gateway")).toBe(true);
    expect(seesLocal(null, "session")).toBe(false);
    expect(seesLocal(null, null)).toBe(false);
    expect(seesLocal(false, "gateway")).toBe(false);
    expect(seesLocal(true, "session")).toBe(true);
  });

  test("per window: set, read back, cleared; a reused pid (another start) is another window", () =>
    withDir((dir) => {
      expect(readSees(dir, W)).toBeNull();
      expect(writeSees(dir, W, true)).toBe(true);
      expect(readSees(dir, W)).toBe(true);
      expect(readSees(dir, { ...W, start: "another" })).toBeNull();
      expect(writeSees(dir, W, null)).toBe(true);
      expect(readSees(dir, W)).toBeNull();
      // Headless: no window to key it by -- nothing written, nothing read.
      expect(writeSees(dir, null, true)).toBe(false);
      expect(readSees(dir, null)).toBeNull();
    }));

  test("a newer plugin's file is neither read nor rewritten (format guard)", () =>
    withDir((dir) => {
      mkdirSync(join(dir, "local-view"), { recursive: true });
      const path = join(dir, "local-view", "4242.json");
      const newer = JSON.stringify({ format: 99, start: W.start, sees: true });
      writeFileSync(path, newer);
      expect(readSees(dir, W)).toBeNull();
      expect(writeSees(dir, W, false)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(newer);
    }));

  test("sweep: a gone window's file goes; a live one, an unknown start and a newer file stay", () =>
    withDir((dir) => {
      writeSees(dir, W, true);
      writeSees(dir, { claudePid: 5, start: "s5" }, true);
      writeSees(dir, { claudePid: 6, start: "s6" }, true);
      mkdirSync(join(dir, "local-view"), { recursive: true });
      writeFileSync(join(dir, "local-view", "7.json"), JSON.stringify({ format: 99 }));
      writeSees(dir, { claudePid: 8, start: "s8" }, true);
      // 8 is dead: its `ps` says "" like 6's, but it goes (else the folder only grows).
      sweepSees(dir, (pid) => (pid === 4242 ? W.start : pid === 6 || pid === 8 ? "" : pid === 7 ? "x" : "someone else"), (pid) => pid !== 8);
      expect(existsSync(join(dir, "local-view", "4242.json"))).toBe(true);
      expect(existsSync(join(dir, "local-view", "5.json"))).toBe(false);
      expect(existsSync(join(dir, "local-view", "6.json"))).toBe(true);
      expect(existsSync(join(dir, "local-view", "7.json"))).toBe(true);
      expect(existsSync(join(dir, "local-view", "8.json"))).toBe(false);
    }));
});

describe("hide from Claude: per folder, this machine", () => {
  test("hide, show, and a hidden folder covers what is inside it (not a sibling with the same prefix)", () =>
    withDir((dir) => {
      expect(writeHidden(dir, "/w/client", true)).toBe(true);
      expect(writeHidden(dir, "/w/other", true)).toBe(true);
      expect([...readHidden(dir)!]).toEqual(["/w/client", "/w/other"]);
      const h = readHidden(dir);
      expect(hiddenBy(h, "/w/client")).toBe("/w/client");
      expect(hiddenBy(h, "/w/client/.claude/worktrees/x")).toBe("/w/client");
      expect(hiddenBy(h, "/w/client-b")).toBeNull();
      // The nearest folder hides it: Show on it must name that one.
      expect(hiddenBy(new Set(["/w", "/w/client"]), "/w/client/app")).toBe("/w/client");
      expect(writeHidden(dir, "/w/other", false)).toBe(true);
      expect([...readHidden(dir)!]).toEqual(["/w/client"]);
    }));

  test("a newer plugin's file: nothing hidden is lost (not rewritten)", () =>
    withDir((dir) => {
      const newer = JSON.stringify({ format: 99, folders: ["/w/client"] });
      writeFileSync(join(dir, "local-hidden.json"), newer);
      expect(writeHidden(dir, "/w/x", true)).toBe(false);
      expect(readFileSync(join(dir, "local-hidden.json"), "utf8")).toBe(newer);
    }));

  // Red: read a newer or broken file as "nothing hidden" → a 0.60 window beside a newer plugin shows everything.
  test("fail closed: a newer plugin's file or a broken one reads as 'cannot tell' (every window hidden), never 'none'", () =>
    withDir((dir) => {
      expect(readHidden(dir)).toEqual(new Set());
      writeFileSync(join(dir, "local-hidden.json"), JSON.stringify({ format: 99, folders: ["/w/client"] }));
      expect(readHidden(dir)).toBeNull();
      writeFileSync(join(dir, "local-hidden.json"), "{ broken");
      expect(readHidden(dir)).toBeNull();
      expect(writeHidden(dir, "/w/x", true)).toBe(false);
      writeFileSync(join(dir, "local-hidden.json"), JSON.stringify({ format: 0, folders: "x" }));
      expect(readHidden(dir)).toBeNull();
      expect(hiddenBy(null, "/w/any")).toBe("/w/any");
    }));
});
