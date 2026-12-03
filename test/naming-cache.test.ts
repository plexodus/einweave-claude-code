/** RFC-039 D2 read side: the profile's cached naming settings (naming-cache.ts). */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentInstallationId, deleteNamingCache, readNamingCache, writeNamingCache } from "../naming-cache";

const ON = { nameFollowsRuntime: true, runtimeNameFollowsCheckout: true };
const OFF = { nameFollowsRuntime: false, runtimeNameFollowsCheckout: false };
const install = (dir: string, id: string) => writeFileSync(join(dir, "installation.json"), JSON.stringify({ apiUrl: "http://x", installationId: id, jkt: "k" }));

let a: string;
let b: string;
beforeEach(() => {
  a = mkdtempSync(join(tmpdir(), "nc-a-"));
  b = mkdtempSync(join(tmpdir(), "nc-b-"));
});
afterEach(() => {
  rmSync(a, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });
});

describe("naming cache", () => {
  test("written 0600 and read back for the installation that read it", () => {
    install(a, "inst-1");
    writeNamingCache(a, "inst-1", ON, new Date("2026-12-04T00:00:00Z"));
    expect(readNamingCache(a)).toEqual({ naming: ON, readAt: Date.parse("2026-12-04T00:00:00Z") });
    expect(statSync(join(a, "naming.json")).mode & 0o777).toBe(0o600);
  });

  test("a cache of another installation (a sign-in as another agent since) is not believed", () => {
    install(a, "inst-1");
    writeNamingCache(a, "inst-1", ON);
    install(a, "inst-2");
    expect(readNamingCache(a)).toBeNull();
  });

  test("beside a logged-out marker (an older plugin's logout does not delete the file) it is not believed", () => {
    install(a, "inst-1");
    writeNamingCache(a, "inst-1", ON);
    writeFileSync(join(a, "logged-out"), "");
    expect(currentInstallationId(a)).toBeNull();
    expect(readNamingCache(a)).toBeNull();
  });

  test("two profiles keep their own settings", () => {
    install(a, "inst-a");
    install(b, "inst-b");
    writeNamingCache(a, "inst-a", ON);
    writeNamingCache(b, "inst-b", OFF);
    expect(readNamingCache(a)?.naming).toEqual(ON);
    expect(readNamingCache(b)?.naming).toEqual(OFF);
  });

  test("no cache, a torn one, or one deleted: none (= off)", () => {
    install(a, "inst-1");
    expect(readNamingCache(a)).toBeNull();
    writeFileSync(join(a, "naming.json"), "{");
    expect(readNamingCache(a)).toBeNull();
    writeNamingCache(a, "inst-1", ON);
    deleteNamingCache(a);
    expect(readNamingCache(a)).toBeNull();
  });

  test("a newer format is never overwritten", () => {
    install(a, "inst-1");
    writeFileSync(join(a, "naming.json"), JSON.stringify({ format: 7, x: 1 }));
    writeNamingCache(a, "inst-1", ON);
    expect(JSON.parse(readFileSync(join(a, "naming.json"), "utf8"))).toEqual({ format: 7, x: 1 });
  });
});
