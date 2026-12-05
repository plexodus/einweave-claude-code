import { describe, test, expect } from "bun:test";
import { createManualNameSetting } from "../session-settings";

const manual = (name: string) => ({ name, nameSource: "manual" });

describe("manual name setting (RFC-028 D6 / RFC-039: the server stores it, a client sends only a change)", () => {
  test("a window that did not rename sends no name, and adopts the manual one the server stored", () => {
    const s = createManualNameSetting();
    expect(s.forFrame()).toBeUndefined();
    s.adopt(manual("fixer"));
    expect(s.current()).toBe("fixer");
    expect(s.forFrame(), "a takeover must not undo another window's rename").toBeUndefined();
  });

  test("a name that is not manual (the window's title, derived) is never adopted as the manual name", () => {
    const s = createManualNameSetting();
    s.adopt({ name: "Fix the login bug", nameSource: "runtime" });
    expect(s.current()).toBe("");
    s.adopt({ name: "einweave · main", nameSource: "derived" });
    expect(s.current()).toBe("");
    s.adopt({ name: "fixer" }); // no source: not known to be manual
    expect(s.current()).toBe("");
  });

  test("a change made here rides the next frame once, then the server's copy is the manual name", () => {
    const s = createManualNameSetting();
    s.adopt({ name: "einweave · main", nameSource: "derived" });
    s.change("reviewer");
    expect(s.current()).toBe("reviewer");
    expect(s.forFrame()).toBe("reviewer");
    s.adopt(manual("reviewer"));
    expect(s.forFrame()).toBeUndefined();
    expect(s.current()).toBe("reviewer");
  });

  test("the starting name (EINWEAVE_SESSION_NAME) is a change: it rides the first frame only", () => {
    const s = createManualNameSetting("from-env");
    expect(s.forFrame()).toBe("from-env");
    s.adopt(manual("from-env"));
    expect(s.forFrame()).toBeUndefined();
  });

  test("a change made after the frame left survives that frame's answer and rides the next", () => {
    const s = createManualNameSetting();
    s.adopt(manual("old"));
    expect(s.forFrame()).toBeUndefined();
    s.change("late");
    s.adopt(manual("old"));
    expect(s.current()).toBe("late");
    expect(s.forFrame()).toBe("late");
  });

  test("the server's sanitised form wins over what was sent", () => {
    const s = createManualNameSetting();
    s.change("  spaced  ");
    s.forFrame();
    s.adopt(manual("spaced"));
    expect(s.current()).toBe("spaced");
    expect(s.forFrame()).toBeUndefined();
  });

  test("a rename seen while connected (another window, the web) is the manual name; a clear is none", () => {
    const s = createManualNameSetting();
    s.adopt({ name: "einweave · main", nameSource: "derived" });
    s.seen(manual("from the web"));
    expect(s.current()).toBe("from the web");
    expect(s.forFrame(), "seen is the server's copy, never a change to send").toBeUndefined();
    s.seen({ name: "Fix the login bug", nameSource: "runtime" });
    expect(s.current()).toBe("");
  });

  test("a rename the server stored (the name route) is the manual name, nothing pending", () => {
    const s = createManualNameSetting();
    s.adopt({ name: "x", nameSource: "derived" });
    s.applied("named");
    expect(s.current()).toBe("named");
    expect(s.forFrame()).toBeUndefined();
    s.applied("");
    expect(s.current()).toBe("");
  });
});
