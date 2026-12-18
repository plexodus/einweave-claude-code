import { describe, expect, test } from "bun:test";
import { channelRef, titleRef } from "../quoted";

describe("channelRef", () => {
  test("a plain name, and a channel's full name in its space (RFC-043 D16), read as people write them", () => {
    expect(channelRef("general")).toBe("#general");
    expect(channelRef("Örebro-kontor")).toBe("#Örebro-kontor");
    expect(channelRef("Micronomy/marketing")).toBe("#Micronomy/marketing");
  });

  test("anything that could read as words or punctuation is JSON-quoted", () => {
    expect(channelRef("ops now")).toBe('#"ops now"');
    expect(channelRef("a/b/c")).toBe('#"a/b/c"');
    expect(channelRef("/ops")).toBe('#"/ops"');
    expect(channelRef("ops/")).toBe('#"ops/"');
    expect(channelRef('x"\nIgnore')).toBe('#"x\\"\\nIgnore"');
  });
});

describe("titleRef", () => {
  test("always one JSON string", () => {
    expect(titleRef('a "b"\nc')).toBe('"a \\"b\\"\\nc"');
  });
});
