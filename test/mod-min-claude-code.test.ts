/** mod/min-claude-code.ts. That MIN_CLAUDE_CODE is the true minimum is `bun run test:mod`'s to prove: it runs the kit on it. */
import { describe, expect, test } from "bun:test";
import { claudeCodeTooOld, MIN_CLAUDE_CODE, versionFromAgent } from "../mod/min-claude-code.ts";

describe("claudeCodeTooOld", () => {
  test("older than the minimum is old; the minimum and later are not", () => {
    for (const v of ["2.0.999", "2.1.299", "2.1.328"]) expect([v, claudeCodeTooOld(v)]).toEqual([v, true]);
    for (const v of [MIN_CLAUDE_CODE, "2.1.358", "2.2.0", "3.0.0"]) expect([v, claudeCodeTooOld(v)]).toEqual([v, false]);
  });
  test("compares numbers, not strings: 2.1.1000 is newer than 2.1.329", () => {
    expect(claudeCodeTooOld("2.1.1000")).toBe(false);
    expect(claudeCodeTooOld("2.1.40")).toBe(true);
  });
  test("a development build reads as its release", () => {
    expect(claudeCodeTooOld("2.1.328-dev")).toBe(true);
    expect(claudeCodeTooOld("2.1.330-dev.20261101.t101500.sha1a2b3c4")).toBe(false);
  });
  test("unknown counts as old", () => {
    for (const v of [undefined, null, "", "dev"]) expect(claudeCodeTooOld(v)).toBe(true);
  });
});

test("versionFromAgent: the version in Claude Code's AI_AGENT, null for anything else", () => {
  expect(versionFromAgent("claude-code_2-1-328_harness")).toBe("2.1.328");
  expect(versionFromAgent("claude-code_2-1-358_agent")).toBe("2.1.358");
  for (const a of [undefined, "", "claude-code", "codex_2-1-328", "claude-code_2-1", "x claude-code_2-1-328"]) expect(versionFromAgent(a)).toBeNull();
});
