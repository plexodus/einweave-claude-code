/**
 * RFC-039 contract: a session's short tag is ONE rule, the server's (`@einweave/protocol` `sessionTag`, which the
 * SDK inlines): a UUID id → its last 4, any other id (pre-RFC-028 history) → the id up to 20 characters. Every
 * surface here shows the SDK's, never one composed by hand (`#${id.slice(-4)}` showed `#-aio` for `openclaw-aio`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionTag } from "../vendor/einweave-agent-sdk/core/index.js";

const ROOT = join(import.meta.dir, "..");

describe("sessionTag (the vendored SDK's)", () => {
  // Hardcoded, never computed with the function under test.
  test.each([
    ["00000000-0000-7000-8000-00000000cd34", "#cd34"],
    ["0199AAAA-0000-7000-8000-00000000AB12", "#AB12"],
    ["openclaw-aio", "#openclaw-aio"],
    ["a-very-long-pre-rfc028-agent-key", "#a-very-long-pre-rfc0"],
  ])("%s → %s", (id, tag) => {
    expect(sessionTag(id)).toBe(tag);
  });
});

describe("no tag is composed by hand", () => {
  test("no source file outside vendor/ and the tests slices an id into a tag", () => {
    const ls = Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx"], { cwd: ROOT });
    expect(ls.exitCode).toBe(0);
    const files = ls.stdout
      .toString()
      .split("\n")
      .filter((f) => f && !/^(vendor|test|node_modules)\//.test(f) && !/\.test\.tsx?$/.test(f));
    expect(files.length, "the scan must see the plugin's sources").toBeGreaterThan(30);
    expect(files).toContain("holds.ts");
    expect(files).toContain("mod/model.ts");
    const offenders = files.flatMap((f) =>
      readFileSync(join(ROOT, f), "utf8")
        .split("\n")
        .map((line, i) => ({ f, n: i + 1, line }))
        .filter(({ line }) => /\.slice\(\s*-4\s*\)/.test(line))
        .map(({ f, n, line }) => `${f}:${n}: ${line.trim()}`)
    );
    expect(offenders, "use the SDK's sessionTag(id) (the mod: the `tag` the plugin server sends)").toEqual([]);
  });
});
