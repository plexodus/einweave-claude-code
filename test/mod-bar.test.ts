/** The pane's scroll bar, its arithmetic (mod/bar.ts). The bar itself, its drag and its wiring: mod/register.test.tsx. */
import { describe, expect, test } from "bun:test";
import { barGeo, barHit, barMove, thumbRow, thumbStart, topAt } from "../mod/bar";

const geo = (room: number, total: number) => barGeo({ room, total })!;

describe("barGeo", () => {
  test("no bar while all of the body shows", () => {
    expect(barGeo({ room: 20, total: 20 })).toBeNull();
    expect(barGeo({ room: 20, total: 3 })).toBeNull();
    expect(barGeo({ room: 20, total: 21 })).not.toBeNull();
  });

  test("the thumb is the window's share of the body, between two arrows", () => {
    expect(geo(22, 44)).toEqual({ arrow: 1, thumb: 10, free: 10, max: 22 });
  });

  test("a bar too short for arrows is all track", () => {
    expect(geo(4, 8)).toEqual({ arrow: 0, thumb: 2, free: 2, max: 4 });
    expect(geo(5, 10).arrow).toBe(1);
  });

  test("any overflow, at any size: the parts fill the bar, the thumb is at least a row and can always move", () => {
    for (let room = 2; room <= 60; room++)
      for (const total of [room + 1, room + 2, room * 2, room * 50, 100_000]) {
        const g = geo(room, total);
        expect(2 * g.arrow + g.thumb + g.free).toBe(room);
        expect(g.thumb).toBeGreaterThanOrEqual(1);
        expect(g.free).toBeGreaterThanOrEqual(1);
      }
  });
});

describe("the thumb's place", () => {
  test("it touches an end only when the window does", () => {
    const g = geo(22, 1000);
    expect(thumbRow(0, g)).toBe(0);
    expect(thumbRow(1, g)).toBe(1);
    expect(thumbRow(g.max - 1, g)).toBe(g.free - 1);
    expect(thumbRow(g.max, g)).toBe(g.free);
  });

  test("a track with two places for it has only the ends", () => {
    const g = geo(5, 9);
    expect(g).toEqual({ arrow: 1, thumb: 2, free: 1, max: 4 });
    expect([0, 1, 2, 3, 4].map((top) => thumbRow(top, g))).toEqual([0, 0, 1, 1, 1]);
  });

  test("it never goes back as the window goes on", () => {
    for (const [room, total] of [[3, 9], [5, 6], [22, 30], [22, 1000]] as const) {
      const g = geo(room, total);
      let last = 0;
      for (let top = 0; top <= g.max; top++) {
        const row = thumbRow(top, g);
        expect(row).toBeGreaterThanOrEqual(last);
        last = row;
      }
      expect(last).toBe(g.free);
    }
  });

  test("a drag that goes nowhere moves nothing: the place a thumb's start stands for is the place it was drawn for", () => {
    const g = geo(22, 1000);
    for (let top = 0; top <= g.max; top++) expect(topAt(thumbStart(top, g), g)).toBe(top);
  });

  test("past either end of the track is that end", () => {
    const g = geo(22, 100);
    expect(topAt(-5, g)).toBe(0);
    expect(topAt(999, g)).toBe(g.max);
  });
});

test("barHit: arrows at the ends, the thumb where it is drawn, track around it", () => {
  const g = geo(22, 44); // thumb 10 of a 20-row track
  expect([0, 1, 10, 11, 20, 21].map(y => barHit(y, 0, g))).toEqual(["up", "thumb", "thumb", "track", "track", "down"]);
  expect([1, 10, 11, 20].map(y => barHit(y, g.max, g))).toEqual(["track", "track", "thumb", "thumb"]);
  const short = geo(4, 8);
  expect([0, 1, 2, 3].map(y => barHit(y, 0, short))).toEqual(["thumb", "thumb", "track", "track"]);
});

test("barMove takes a bar's own post and nothing else", () => {
  const move = { tab: "inbox", top: 4, seq: 1, held: true };
  expect(barMove({ ...move, more: 1 })).toEqual(move);
  for (const bad of [null, undefined, 4, "x", [], {}, { ...move, tab: 1 }, { ...move, top: NaN }, { ...move, top: "4" }, { ...move, seq: undefined }, { ...move, held: 1 }])
    expect(barMove(bad)).toBeNull();
});
