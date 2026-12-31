/**
 * What a person chose for a conversation (conversation-store.ts) is kept as long as that conversation can come back.
 * What the server does with it (what a window declares) is in connection-kind, connect-on-demand and scope-default.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationDir, conversationsDir, readChoices, removeOldChoices, sweepConversations, touchChoices, writeChoices } from "../conversation-store";
import { transcriptState, UNUSED_MS } from "../delivery/transcript-path";

const DAY = 24 * 60 * 60 * 1000;
const A = "01a114fe-ad51-7000-bad0-4475a0306f00";
const scope = { mode: "channels" as const, channelIds: [A] };
const nobody = () => false;

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "conv-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const setAge = (path: string, ms: number) => utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms));
const age = (key: string, ms: number) => setAge(conversationDir(dir, key), ms);
const kept = (key: string) => existsSync(conversationDir(dir, key));
/** A transcript path as Claude Code names it; `where`: the project folder that holds it now, null = deleted. */
const transcript = (key: string, where: string | null, recorded = "-repo") => {
  const projects = join(dir, "claude", "projects");
  mkdirSync(join(projects, recorded), { recursive: true });
  if (where) {
    mkdirSync(join(projects, where), { recursive: true });
    writeFileSync(join(projects, where, `${key}.jsonl`), "");
  }
  return join(projects, recorded, `${key}.jsonl`);
};

describe("the store", () => {
  // Red: one file for all, written whole → a second process's older copy of the others comes back.
  test("each choice is its own file, 0600, with no temp file left; nothing chosen reads as {}", () => {
    expect(readChoices(dir, "k")).toEqual({});
    writeChoices(dir, "k", { connect: false, kind: "gateway" });
    const kindFile = join(conversationDir(dir, "k"), "kind.json");
    const before = statSync(kindFile).ino;
    writeChoices(dir, "k", { scope, connect: undefined });
    expect(readChoices(dir, "k")).toEqual({ connect: false, kind: "gateway", scope });
    writeChoices(dir, "k", { connect: true });
    expect(readChoices(dir, "k")).toEqual({ connect: true, kind: "gateway", scope });
    expect(statSync(kindFile).ino).toBe(before);
    expect(readChoices(dir, "other")).toEqual({});
    expect(statSync(kindFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(conversationDir(dir, "k")).sort()).toEqual(["connect.json", "kind.json", "scope.json"]);
  });

  test("channels chosen in another workspace are no choice in this one, and are again back there; all and none hold anywhere", () => {
    writeChoices(dir, "k", { scope }, "w1");
    expect(readChoices(dir, "k", "w1").scope).toEqual(scope);
    expect(readChoices(dir, "k", "w2").scope).toBeUndefined();
    expect(readChoices(dir, "k", "w1").scope).toEqual(scope);
    expect(readChoices(dir, "k").scope).toEqual(scope); // signed out: nothing to compare with
    writeChoices(dir, "k", { scope: { mode: "none", channelIds: [] } }, "w1");
    expect(readChoices(dir, "k", "w2").scope).toEqual({ mode: "none", channelIds: [] });
  });

  test("a newer plugin's file is not read as ours, rewritten or swept; the choices beside it still work", () => {
    writeChoices(dir, "k", { kind: "gateway" });
    const newer = JSON.stringify({ format: 9, value: "maybe" });
    const file = join(conversationDir(dir, "k"), "connect.json");
    writeFileSync(file, newer);
    writeChoices(dir, "k", { connect: true, kind: "session" });
    expect(readChoices(dir, "k")).toEqual({ kind: "session" });
    age("k", 2 * UNUSED_MS);
    sweepConversations(dir, nobody);
    expect(readFileSync(file, "utf8")).toBe(newer);
  });

  test("a broken file or value is no choice (never `all`), and the next choice repairs it", () => {
    mkdirSync(conversationDir(dir, "k"), { recursive: true });
    for (const bad of ["{", "null", JSON.stringify({ value: "1" }), JSON.stringify({ value: { mode: "channels", channelIds: ["general"] } })]) {
      for (const c of ["connect", "kind", "scope"]) writeFileSync(join(conversationDir(dir, "k"), `${c}.json`), bad);
      expect(readChoices(dir, "k"), bad).toEqual({});
    }
    writeChoices(dir, "k", { kind: "session" });
    expect(readChoices(dir, "k")).toEqual({ kind: "session" });
  });

  test("touch: makes the choices young and learns the transcript, and keeps nothing for a window where nothing was chosen", () => {
    touchChoices(dir, "k", "/x/projects/p/k.jsonl");
    expect(kept("k")).toBe(false);
    writeChoices(dir, "k", { scope });
    age("k", 9 * DAY);
    touchChoices(dir, "k");
    expect(Date.now() - statSync(conversationDir(dir, "k")).mtimeMs).toBeLessThan(60_000);
    touchChoices(dir, "k", "/x/projects/p/k.jsonl");
    expect(readChoices(dir, "k")).toEqual({ scope, transcript: "/x/projects/p/k.jsonl" });
  });
});

describe("the sweep: choices go only when their conversation cannot come back", () => {
  // Red: the rule before (swept by age, and a scope without a connect-state file at any other window's start).
  test("a scope set alone, in a window closed for months, is kept while Claude Code has the transcript", () => {
    writeChoices(dir, "k", { scope, transcript: transcript("k", "-repo") });
    age("k", 90 * DAY);
    sweepConversations(dir, nobody);
    expect(readChoices(dir, "k").scope).toEqual(scope);
  });

  test("the transcript moved to another project folder (EnterWorktree): kept", () => {
    writeChoices(dir, "k", { connect: false, transcript: transcript("k", "-repo-wt") });
    age("k", 90 * DAY);
    sweepConversations(dir, nobody);
    expect(readChoices(dir, "k").connect).toBe(false);
  });

  test("the transcript is gone: swept after a day, not before (a new conversation has none yet)", () => {
    for (const key of ["old", "new"]) writeChoices(dir, key, { scope, transcript: transcript(key, null) });
    age("old", DAY + 60_000);
    sweepConversations(dir, nobody);
    expect(kept("old")).toBe(false);
    expect(readChoices(dir, "new").scope).toEqual(scope);
  });

  test("a running window keeps its choices, whatever their age or transcript says", () => {
    for (const key of ["gone", "unknown", "closed"]) writeChoices(dir, key, { scope, ...(key === "unknown" ? {} : { transcript: transcript(key, null) }) });
    for (const key of ["gone", "unknown", "closed"]) age(key, 2 * UNUSED_MS);
    const asked: string[] = [];
    sweepConversations(dir, (key) => (asked.push(key), key !== "closed"));
    expect(asked.sort()).toEqual(["closed", "gone", "unknown"]);
    expect([kept("gone"), kept("unknown"), kept("closed")]).toEqual([true, true, false]);
  });

  test("no transcript known (a fixed key, no hook), or projects/ unreadable: 30 days without use", () => {
    writeChoices(dir, "fixed", { kind: "gateway" });
    writeChoices(dir, "away", { kind: "gateway", transcript: "/no/such/projects/p/away.jsonl" });
    for (const key of ["fixed", "away"]) age(key, UNUSED_MS - 60_000);
    sweepConversations(dir, nobody);
    expect([kept("fixed"), kept("away")]).toEqual([true, true]);
    for (const key of ["fixed", "away"]) age(key, UNUSED_MS + 60_000);
    sweepConversations(dir, nobody);
    expect(readdirSync(conversationsDir(dir))).toEqual([]);
  });

  test("a missing directory is nothing to do", () => sweepConversations(join(dir, "none"), nobody));

  test("the files of plugin 0.65.0 and before go once no window keeps them young; nothing else in the directory does", () => {
    const names = [".connect-state-a", ".connect-kind-a", ".connect-scope-a", ".connect-state-young", ".connected", ".env"];
    for (const n of names) {
      writeFileSync(join(dir, n), "1\n");
      if (!n.endsWith("young")) setAge(join(dir, n), 2 * DAY);
    }
    removeOldChoices(dir);
    expect(readdirSync(dir).sort()).toEqual([".connect-state-young", ".connected", ".env"]);
  });
});

test("transcriptState: gone is proof; a project folder we may not read is unknown", () => {
  const path = transcript("k", null);
  expect(transcriptState(path)).toBe("gone");
  expect(transcriptState("/elsewhere/p/k.jsonl")).toBe("unknown");
  const locked = join(dir, "claude", "projects", "-locked");
  mkdirSync(locked);
  chmodSync(locked, 0);
  try {
    expect(transcriptState(path)).toBe(process.getuid?.() === 0 ? "gone" : "unknown");
  } finally {
    chmodSync(locked, 0o700);
  }
  transcript("k", "-moved");
  expect(transcriptState(path)).toBe("here");
});
