/** local-sessions.ts (plan 2026-12-12 Phase 1b, D3): the local layer's join, in isolation. */
import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinLocal, parseAgents, parseParents, readLocal, __run, type ClaudeWindow } from "../local-sessions";
import { writeProc, patchProc, __ps, type ListedProc } from "../proc-registry";

const savedRun = { ...__run };
const savedPs = { ...__ps };
afterEach(() => {
  Object.assign(__run, savedRun);
  Object.assign(__ps, savedPs);
});

function win(over: Partial<ClaudeWindow> = {}): ClaudeWindow {
  return { pid: 100, sessionId: "conv-a", name: "fix login", cwd: "/repo", kind: "interactive", status: "idle", ...over };
}

function proc(over: Partial<ListedProc> = {}): ListedProc {
  return {
    format: 0, startedAt: "2026-12-12T00:00:00.000Z", verified: true,
    pid: 200, procStart: "s", software: "einweave-claude-code", version: "0.60.0", sessionKey: "conv-a", profile: "default",
    claudePid: 100, tty: "ttys001", termProgram: "vscode", cwd: "/repo", state: "connected", grantId: "grant-1",
    ...over,
  };
}

// 200 (the MCP server) -> 150 (`bun run` wrapper) -> 100 (Claude) -> 1
const parents = new Map([[200, 150], [150, 100], [100, 1]]);
const ids = new Set(["grant-1"]);

describe("joinLocal", () => {
  test("a verified connected record with a listed grant joins its window to that session", () => {
    expect(joinLocal({ windows: [win()], procs: [proc()], parents, sessionIds: ids })[0].einweave).toEqual({ on: true, match: "session", sessionId: "grant-1" });
  });

  test("no record -> local", () => {
    expect(joinLocal({ windows: [win()], procs: [], parents, sessionIds: ids })[0].einweave).toEqual({ on: false });
  });

  test("guard: pid reuse -- a record that fails the pid + procStart check never joins", () => {
    expect(joinLocal({ windows: [win()], procs: [proc({ verified: false })], parents, sessionIds: ids })[0].einweave).toEqual({ on: false });
  });

  test("guard: a claudePid that is no longer in the record's ancestry (a reused Claude pid) never joins", () => {
    const moved = new Map([[200, 150], [150, 99], [99, 1], [100, 1]]);
    expect(joinLocal({ windows: [win()], procs: [proc()], parents: moved, sessionIds: ids })[0].einweave).toEqual({ on: false });
  });

  test("guard: no process table (ps failed) -> nothing joins (fail closed)", () => {
    expect(joinLocal({ windows: [win()], procs: [proc()], parents: null, sessionIds: ids })[0].einweave).toEqual({ on: false });
  });

  test("guard: headless -- a window with no pid joins by conversation id: one row, not a local row beside its einweave one", () => {
    const rows = joinLocal({ windows: [win({ pid: null, kind: "background" })], procs: [proc({ claudePid: null })], parents, sessionIds: ids });
    expect(rows).toHaveLength(1);
    expect(rows[0].einweave).toEqual({ on: true, match: "session", sessionId: "grant-1" });
    expect(joinLocal({ windows: [win({ pid: null, sessionId: "conv-z" })], procs: [proc({ claudePid: null })], parents, sessionIds: ids })[0].einweave).toEqual({ on: false });
  });

  test("guard: an older record (connected, no grant id) is 'older' -- on einweave, unmatched -- never 'local'", () => {
    const { grantId: _, ...older } = proc();
    expect(joinLocal({ windows: [win()], procs: [older as ListedProc], parents, sessionIds: ids })[0].einweave).toEqual({ on: true, match: "older" });
  });

  test("[Nm5] the grant id is read only while connected: a disconnected record's leftover grant does not join", () => {
    expect(joinLocal({ windows: [win()], procs: [proc({ state: "disconnected" })], parents, sessionIds: ids })[0].einweave).toEqual({ on: true, match: "offline", state: "disconnected" });
  });

  test("a grant this agent does not list is another agent or profile on this machine", () => {
    expect(joinLocal({ windows: [win()], procs: [proc({ grantId: "grant-x", profile: "work" })], parents, sessionIds: ids })[0].einweave).toEqual({ on: true, match: "elsewhere", profile: "work" });
  });

  test("two records for one window (a reload's old copy, a standby): the connected one speaks", () => {
    const old = proc({ pid: 201, state: "standby", grantId: undefined });
    const rows = joinLocal({ windows: [win()], procs: [old, proc()], parents: new Map([...parents, [201, 150]]), sessionIds: ids });
    expect(rows[0].einweave).toEqual({ on: true, match: "session", sessionId: "grant-1" });
  });
});

describe("parsing", () => {
  test("claude agents --json: interactive (pid, status) and background (no pid, state); junk rows skipped", () => {
    const raw = JSON.stringify([
      { cwd: "/r", kind: "interactive", name: "a", pid: 9955, sessionId: "s1", startedAt: 1, status: "idle" },
      { cwd: "/r", kind: "background", id: "447099d1", name: "b", sessionId: "s2", startedAt: 1, state: "blocked" },
      { kind: "interactive", pid: 1 },
      null,
    ]);
    expect(parseAgents(raw)).toEqual([
      { pid: 9955, sessionId: "s1", name: "a", cwd: "/r", kind: "interactive", status: "idle" },
      { pid: null, sessionId: "s2", name: "b", cwd: "/r", kind: "background", status: "blocked" },
    ]);
  });

  test("missing or older Claude Code (no command, not JSON, not a list) -> null", () => {
    expect(parseAgents(null)).toBeNull();
    expect(parseAgents("error: unknown command 'agents'")).toBeNull();
    expect(parseAgents("{}")).toBeNull();
  });

  test("ps parent table", () => {
    expect(parseParents("  200   150\n150 100\n")).toEqual(new Map([[200, 150], [150, 100]]));
    expect(parseParents(null)).toBeNull();
    expect(parseParents("")).toBeNull();
  });
});

describe("readLocal", () => {
  test("joins real proc records on disk; missing `claude agents` -> null", () => {
    const dir = mkdtempSync(join(tmpdir(), "local-sessions-"));
    try {
      __ps.pidAlive = () => true;
      __ps.procStartOf = () => "s";
      writeProc(dir, { pid: 200, procStart: "s", software: "einweave-claude-code", version: "0.60.0", sessionKey: "conv-a", profile: "default", claudePid: 100, tty: "", termProgram: "", cwd: "/repo", state: "disconnected" });
      patchProc(dir, 200, { state: "connected", grantId: "grant-1" });
      __run.agents = () => JSON.stringify([{ cwd: "/repo", kind: "interactive", name: "a", pid: 100, sessionId: "conv-a", status: "busy" }]);
      __run.parents = () => "200 150\n150 100\n100 1\n";
      expect(readLocal(dir, ids)?.[0].einweave).toEqual({ on: true, match: "session", sessionId: "grant-1" });
      __run.agents = () => null;
      expect(readLocal(dir, ids)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
