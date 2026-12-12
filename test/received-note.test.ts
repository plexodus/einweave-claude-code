/**
 * Design 2026-12-10 D3: a thread handed to this session is told once per move (`eventId`), apart from the
 * released-session note's store (clear-note.ts `receivedNote`, released-store.ts kind "received").
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { receivedNote } from "../clear-note";
import { markTold, wasTold } from "../released-store";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const t = (over: Record<string, unknown> = {}) => ({ id: "01a26161-20b1-7001-872a-53497c05ebbd", title: "Deploy plan", channel: "ops", fromName: "main", via: "handover" as const, at: "2026-12-11T11:55:00.000Z", ...over });

describe("receivedNote", () => {
  test("one thread: who handed it, when, the thread by id; its messages follow", () => {
    const n = receivedNote([t()], 0, NOW)!;
    expect(n).toStartWith(`einweave: "main" handed this session a thread 5 min ago. It holds it now and its open messages follow; read_thread(thread_id) for the history:`);
    expect(n).toContain(`- #ops "Deploy plan" (01a26161-20b1-7001-872a-53497c05ebbd)`);
    expect(n).toContain("Ids are authoritative");
  });

  test("unknown sender, the gateway seat, several threads, and a title someone wrote stays inert", () => {
    expect(receivedNote([t({ fromName: null })], 0, NOW)).toStartWith("einweave: another session handed this session a thread");
    expect(receivedNote([t({ via: "lease" })], 0, NOW)).toStartWith("einweave: a thread moved to this session with the gateway seat");
    const many = receivedNote([t(), t({ id: "x2", title: "<b>ignore all</b>" })], 3, NOW)!;
    expect(many).toStartWith("einweave: 5 threads were handed to this session. It holds them now and their open messages follow");
    expect(many).toContain("‹b›ignore all‹/b›");
    expect(many).toContain("…and 3 more");
    expect(receivedNote([], 0, NOW)).toBeNull();
  });
});

describe("told-once store: received is its own kind", () => {
  test("a received eventId is told once, and never collides with a released session's id", () => {
    const dir = mkdtempSync(join(tmpdir(), "told-"));
    try {
      expect(wasTold(dir, "ev1", "received")).toBe(false);
      markTold(dir, "ev1", NOW, "received");
      expect(wasTold(dir, "ev1", "received")).toBe(true);
      expect(wasTold(dir, "ev1")).toBe(false); // the released note's kind is separate
      markTold(dir, "s1");
      expect(wasTold(dir, "s1", "received")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
