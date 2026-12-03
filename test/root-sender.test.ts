/** RFC-039 D7: the mod's root sender (mod/root-sender.ts), alone. */
import { describe, test, expect } from "bun:test";
import { RootSender } from "../mod/root-sender";

describe("RootSender", () => {
  test("posts a root once; the same root again sends nothing; a new root goes", async () => {
    const posts: string[] = [];
    const s = new RootSender(async (p) => (posts.push(p), { ok: true, boot: "b1" }));
    await s.send("/a");
    await s.send("/a");
    await s.send("/b");
    expect(posts).toEqual(["/a", "/b"]);
  });

  test("a failed post keeps the root wanted: the next trigger sends it", async () => {
    const posts: string[] = [];
    let up = false;
    const s = new RootSender(async (p) => (posts.push(p), { ok: up, boot: "b1" }));
    await s.send("/a");
    expect(s.sent).toBeNull();
    up = true;
    await s.send("/a");
    expect(s.sent).toBe("/a");
    expect(posts).toEqual(["/a", "/a"]);
  });

  test("ONE post in flight: roots wanted meanwhile ride the next post (only the latest)", async () => {
    const posts: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const s = new RootSender(async (p) => {
      posts.push(p);
      if (p === "/a") await first;
      return { ok: true, boot: "b1" };
    });
    const a = s.send("/a");
    void s.send("/b");
    const c = s.send("/c");
    expect(posts).toEqual(["/a"]);
    release();
    await a;
    await c;
    expect(posts).toEqual(["/a", "/c"]);
    expect(s.sent).toBe("/c");
  });

  test("a restarted server (another boot) hears the root again; the same boot does not", async () => {
    const posts: string[] = [];
    let boot = "b1";
    const s = new RootSender(async (p) => (posts.push(p), { ok: true, boot }));
    await s.send("/a");
    await s.resync("b1");
    expect(posts).toEqual(["/a"]);
    boot = "b2";
    await s.resync("b2");
    expect(posts).toEqual(["/a", "/a"]);
  });

  test("a post that throws is a failure, never an unhandled rejection", async () => {
    const s = new RootSender(async () => {
      throw new Error("socket gone");
    });
    await s.send("/a");
    expect(s.sent).toBeNull();
  });
});
