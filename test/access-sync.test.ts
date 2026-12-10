/**
 * RFC-032 D8 (0.57.0): `access-sync.ts` — what a change moves, the loss note, and the at-least-once reload
 * (review M3: a mark is cleared only by a load that STARTED after it and succeeded).
 */
import { describe, test, expect } from "bun:test";
import { changeMoves, lossNote, tellsLoss, Reloader, takesStatus, type Change } from "../access-sync";
import { agentNames } from "../receipt-line";

const C = "01a11c21-175f-7000-9449-f0a071183001";
const change = (over: Partial<Change>): Change => ({ id: "A".repeat(22), entity: "channel", entityId: C, op: "upsert", cursor: "c1", ...over }) as Change;
const z = { principalId: "p-z", name: "@z" };

describe("changeMoves", () => {
  test("channel rows move the names; workspace_settings the workspace; an agent row its name; the rest nothing", () => {
    expect(changeMoves(change({ entity: "channel" }))).toEqual({ channels: true, workspace: false, agent: null });
    expect(changeMoves(change({ entity: "channel_members" }))).toEqual({ channels: true, workspace: false, agent: null });
    expect(changeMoves(change({ entity: "workspace_settings" }))).toEqual({ channels: false, workspace: true, agent: null });
    expect(changeMoves(change({ entity: "agent", entityId: "a-1" }))).toEqual({ channels: false, workspace: false, agent: "a-1" });
    for (const entity of ["workspace", "agent_settings", "agent_managers", "me"] as const) {
      expect(changeMoves(change({ entity }))).toEqual({ channels: false, workspace: false, agent: null });
    }
  });
});

describe("takesStatus", () => {
  test("the current Session: everything; a replaced one: only change / resync, and only about the same agent", () => {
    expect(takesStatus("authenticated", { current: true, sameAgent: false })).toBe(true);
    expect(takesStatus("change", { current: false, sameAgent: true })).toBe(true);
    expect(takesStatus("resync", { current: false, sameAgent: true })).toBe(true);
    expect(takesStatus("change", { current: false, sameAgent: false })).toBe(false);
    expect(takesStatus("authenticated", { current: false, sameAgent: true })).toBe(false);
    expect(takesStatus("closed", { current: false, sameAgent: true })).toBe(false);
  });
});

describe("lossNote", () => {
  test("tellsLoss: a channel delete with a reason, not `left`, not the agent's own", () => {
    expect(tellsLoss(change({ op: "delete", reason: "removed", by: z }), "agent-1")).toBe(true);
    expect(tellsLoss(change({ op: "delete", reason: "removed", by: { principalId: "agent-1", name: "@me" } }), "agent-1")).toBe(false);
    expect(tellsLoss(change({ op: "delete", reason: "left", by: z }), "agent-1")).toBe(false);
    expect(tellsLoss(change({ op: "delete" }), "agent-1")).toBe(false);
    expect(tellsLoss(change({ reason: "removed" }), "agent-1")).toBe(false);
  });

  const ctx = { agentId: "agent-1" };
  test("a removal names who; the hint's name first, then the window's; readable (public) or not, as the server says", () => {
    expect(lossNote(change({ op: "delete", reason: "removed", by: z, hint: { name: "dev" } }), { ...ctx, name: "old", readable: false })).toBe(
      "einweave: @z removed you from #dev. You can no longer read or post there."
    );
    expect(lossNote(change({ op: "delete", reason: "removed", by: z }), { ...ctx, name: "lobby", readable: true })).toBe(
      "einweave: @z removed you as a member of #lobby. Its messages no longer reach you. It is public, so read_messages still reads it."
    );
    expect(lossNote(change({ op: "delete", reason: "removed" }), { ...ctx, readable: false })).toBe(`einweave: You were removed from channel ${C}. You can no longer read or post there.`);
    // The server could not be asked: nothing is claimed about reading.
    expect(lossNote(change({ op: "delete", reason: "removed", by: z, hint: { name: "dev" } }), ctx)).toBe("einweave: @z removed you from #dev. Its messages no longer reach you.");
  });

  test("an agent actor names its manager; made private; an unknown reason still tells", () => {
    const bot = { principalId: "a-bot", name: "@bot", manager: { principalId: "p-z", name: "@z" } };
    expect(lossNote(change({ op: "delete", reason: "made_private", by: bot, hint: { name: "ops" } }), ctx)).toBe(
      "einweave: #ops was made private by @bot (managed by @z). You can no longer read or post there."
    );
    expect(lossNote(change({ op: "delete", reason: "manager_removed", hint: { name: "ops" } }), ctx)).toBe("einweave: you no longer have access to #ops.");
  });

  test("nothing for: an upsert, no reason, `left`, the agent's own act, another entity", () => {
    expect(lossNote(change({ reason: "removed", by: z }), ctx)).toBeNull();
    expect(lossNote(change({ op: "delete" }), ctx)).toBeNull();
    expect(lossNote(change({ op: "delete", reason: "left", by: z }), ctx)).toBeNull();
    expect(lossNote(change({ op: "delete", reason: "removed", by: { principalId: "agent-1", name: "@me" } }), ctx)).toBeNull();
    expect(lossNote(change({ entity: "channel_members", op: "delete", reason: "removed", by: z }), ctx)).toBeNull();
  });

  test("control characters in names are stripped; a newline is a space", () => {
    expect(lossNote(change({ op: "delete", reason: "removed", by: { principalId: "p", name: "@z\u001b[31m" }, hint: { name: "de\u0007v\nops" } }), { ...ctx, readable: false })).toBe(
      "einweave: @z removed you from #dev ops. You can no longer read or post there."
    );
  });
});

/** A load the test finishes by hand: `next()` resolves the oldest pending one. */
function manualLoads() {
  const pending: ((ok: boolean) => void)[] = [];
  let started = 0;
  return {
    load: () => {
      started++;
      return new Promise<boolean>((r) => pending.push(r));
    },
    finish: async (ok: boolean) => {
      pending.shift()!(ok);
      await Bun.sleep(0);
    },
    started: () => started,
    pending: () => pending.length,
  };
}

describe("Reloader", () => {
  test("a mark during a load is cleared only by the load after it", async () => {
    const l = manualLoads();
    const r = new Reloader(l.load, { sleep: async () => {} });
    r.mark();
    expect(l.started()).toBe(1);
    r.mark(); // the change came after the running load read the state
    await l.finish(true);
    expect(r.dirty).toBe(true);
    expect(l.started()).toBe(2);
    await l.finish(true);
    expect(r.dirty).toBe(false);
    expect(l.started()).toBe(2);
  });

  test("a failed load is retried with backoff until one succeeds", async () => {
    const l = manualLoads();
    const delays: number[] = [];
    const r = new Reloader(l.load, { minDelayMs: 100, maxDelayMs: 250, sleep: async (ms) => void delays.push(ms) });
    r.mark();
    await l.finish(false);
    await l.finish(false);
    await l.finish(false);
    expect(r.dirty).toBe(true);
    await l.finish(true);
    expect(r.dirty).toBe(false);
    expect(delays).toEqual([100, 200, 250]);
  });

  test("not tried while `canTry` is false; `resume` runs it once it is", async () => {
    const l = manualLoads();
    let can = false;
    const r = new Reloader(l.load, { canTry: () => can, sleep: async () => {} });
    r.mark();
    expect(l.started()).toBe(0);
    can = true;
    r.resume();
    expect(l.started()).toBe(1);
    await l.finish(true);
    expect(r.dirty).toBe(false);
  });

  test("`canTry` back while a run is ending: the run's end restarts it", async () => {
    const l = manualLoads();
    let r!: Reloader;
    let checks = 0;
    // The check after the failed load says no; before the run's end is seen, the socket is back and resume() is
    // called -- while the run still counts as running.
    const canTry = () => {
      checks++;
      if (checks !== 3) return true; // 1 = mark's resume, 2 = the loop's first check, 3 = after the failed load
      queueMicrotask(() => r.resume());
      return false;
    };
    r = new Reloader(l.load, { canTry, sleep: async () => {} });
    r.mark();
    expect(l.started()).toBe(1);
    await l.finish(false);
    await Bun.sleep(1);
    expect(l.started()).toBe(2);
    await l.finish(true);
    expect(r.dirty).toBe(false);
  });

  test("`loading` only while a load runs: not while backing off, not when it cannot run", async () => {
    const l = manualLoads();
    let can = true;
    let wake!: () => void;
    const r = new Reloader(l.load, { canTry: () => can, sleep: () => new Promise<void>((w) => (wake = w)) });
    expect(r.loading).toBe(false);
    r.mark();
    expect(r.loading).toBe(true);
    await l.finish(false);
    expect(r.loading).toBe(false); // backing off
    can = false;
    wake();
    await Bun.sleep(1);
    expect(r.dirty).toBe(true);
    expect(r.loading).toBe(false); // stopped
  });

  test("`fresh` waits for the reload, or gives up after its bound", async () => {
    const l = manualLoads();
    const r = new Reloader(l.load, { sleep: async () => {} });
    expect(await Promise.race([r.fresh(1000).then(() => "fresh"), Bun.sleep(5).then(() => "late")])).toBe("fresh"); // nothing marked
    r.mark();
    let done = false;
    void r.fresh(10_000).then(() => (done = true));
    await Bun.sleep(5);
    expect(done).toBe(false);
    await l.finish(true);
    await Bun.sleep(0);
    expect(done).toBe(true);

    r.mark();
    const t0 = Date.now();
    await r.fresh(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(r.dirty).toBe(true);
  });
});

describe("agentNames.forget", () => {
  test("a forgotten name is asked again; a fetch running when it was forgotten is not kept", async () => {
    let name = "Ann";
    let gate: (() => void) | null = null;
    let calls = 0;
    const nameOf = agentNames(async () => {
      calls++;
      const seen = name;
      if (calls === 2) await new Promise<void>((r) => (gate = r));
      return [{ id: "a", name: seen }];
    });
    expect(await nameOf("a")).toBe("Ann");
    nameOf.forget("a");
    name = "Bea";
    const asking = nameOf("a"); // fetch 2 starts, reads "Bea", then waits
    await Bun.sleep(0);
    name = "Cy";
    nameOf.forget("a"); // renamed again while fetch 2 runs: what it read is stale
    gate!();
    expect(await asking).toBe("Cy");
    expect(calls).toBe(3);
  });
});
