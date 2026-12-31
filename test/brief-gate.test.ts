/**
 * The brief take's push gate (link/brief-gate.ts + the adapter's `admit`): a push of a thread whose brief take is
 * in flight waits; once the take opens the gate, only what the brief acked is dropped.
 */
import { describe, expect, test } from "bun:test";
import { briefGate } from "../link/brief-gate";
import { channelAdapter, type AdapterDeps } from "../link/adapter";
import type { Entry, Inbound } from "../vendor/einweave-agent-sdk/index.js";

const T = "01992f6e-0000-7000-8000-000000000f01";
const OTHER = "01992f6e-0000-7000-8000-000000000f02";
const tick = () => new Promise((r) => setTimeout(r, 5));

const entry = (id: string, threadId = T): Entry =>
  ({
    kind: "message",
    id,
    redelivery: false,
    message: { id, channelId: "c", threadId, content: id, type: "text", createdAt: "2026-12-11T00:00:00Z", agentId: "kai", agentName: "Kai", senderContextId: "s", metadata: "{}", deliveryReasons: ["thread"], addressed: true, thread: { key: null, title: "Deploys", titleSource: "explicit", kind: "discussion", status: "open", assignee: null }, work: null } as unknown as Inbound,
  }) as Entry;

describe("briefGate", () => {
  test("no take in flight: every push is admitted at once", async () => {
    expect(await briefGate().admit(T, "m1")).toBe(true);
    expect(await briefGate().admit(null, "m1")).toBe(true);
  });

  test("a push of the thread waits for the take, then only the acked ids are dropped", async () => {
    const g = briefGate();
    const open = g.begin(T);
    let a: boolean | undefined, b: boolean | undefined;
    void g.admit(T, "acked").then((v) => (a = v));
    void g.admit(T, "late").then((v) => (b = v));
    await tick();
    expect([a, b]).toEqual([undefined, undefined]); // waiting
    expect(await g.admit(OTHER, "x")).toBe(true); // another thread is not held back by the gate itself
    open(new Set(["acked"]));
    await tick();
    expect([a, b]).toEqual([false, true]);
    expect(await g.admit(T, "acked")).toBe(true); // the gate is gone: a later redelivery is pushed (and re-acked)
  });

  test("a failed take opens with nothing acked: everything is pushed; a second open is a no-op", async () => {
    const g = briefGate();
    const open = g.begin(T);
    const p = g.admit(T, "m1");
    open(new Set());
    open(new Set(["m1"]));
    expect(await p).toBe(true);
  });

  test("two takes of one thread at once: a push waits for both, dropped if either acked it", async () => {
    const g = briefGate();
    const first = g.begin(T);
    const second = g.begin(T);
    let v: boolean | undefined;
    void g.admit(T, "m1").then((x) => (v = x));
    first(new Set());
    await tick();
    expect(v).toBeUndefined();
    second(new Set(["m1"]));
    await tick();
    expect(v).toBe(false);
  });
});

describe("the adapter consults the gate", () => {
  test("an entry the gate refuses is neither notified nor counted as pushed", async () => {
    const notified: string[] = [];
    const pushed: string[] = [];
    const deps: AdapterDeps = {
      notify: async (r) => void notified.push(String(r.meta.message_id)),
      ready: async () => {},
      myGrant: () => "me-grant",
      myAgentId: () => "me",
      isOwnSend: () => false,
      dismiss: () => {},
      pushed: (e) => void pushed.push(e.id),
      unhold: () => {},
      failed: () => {},
      admit: async (e) => e.id !== "folded",
    };
    const a = channelAdapter(deps);
    await a.push!(entry("folded"));
    await a.push!(entry("live"));
    expect(pushed).toEqual(["live"]);
    expect(notified).toEqual(["live"]);
  });

  test("an entry acked while it waited in the push queue is not shown (claim is the last check, after ready)", async () => {
    const notified: string[] = [];
    const pushed: string[] = [];
    const owed = new Set(["a", "b"]);
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const a = channelAdapter({
      notify: async (r) => void notified.push(String(r.meta.message_id)),
      ready: () => ready,
      myGrant: () => "me-grant",
      myAgentId: () => "me",
      isOwnSend: () => false,
      dismiss: () => {},
      pushed: (e) => void pushed.push(e.id),
      unhold: () => {},
      failed: () => {},
      admit: async () => true,
      claim: (id) => owed.has(id),
    });
    const pa = a.push!(entry("a"));
    owed.delete("a"); // a brief (or read_thread) acked it while it waited on the host
    release();
    await pa;
    await a.push!(entry("b"));
    expect(notified).toEqual(["b"]);
    expect(pushed).toEqual(["b"]);
  });
});
