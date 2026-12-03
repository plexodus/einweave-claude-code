/** RFC-039 D6: a transcript path from a hook is read only if it is this conversation's, inside Claude's config dir. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptTranscript, openTranscript } from "../delivery/transcript-path";

const SID = "6f1c2d3e-0000-4000-8000-000000000001";
let root: string;
let cfg: string;
let proj: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tp-"))); // macOS: /var is a symlink to /private/var
  cfg = join(root, "claude");
  proj = join(cfg, "projects", "-Users-x-repo");
  mkdirSync(proj, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("acceptTranscript (lexical)", () => {
  test("this conversation's file under projects/, even before it exists", () => {
    expect(acceptTranscript(join(proj, `${SID}.jsonl`), SID, cfg)).toBe(join(proj, `${SID}.jsonl`));
  });
  test("relative, outside projects/, another conversation's name, a dot-dot escape: refused", () => {
    expect(acceptTranscript(`projects/x/${SID}.jsonl`, SID, cfg)).toBeNull();
    expect(acceptTranscript(join(root, `${SID}.jsonl`), SID, cfg)).toBeNull();
    expect(acceptTranscript(join(proj, "other.jsonl"), SID, cfg)).toBeNull();
    expect(acceptTranscript(`${cfg}/projects/../../${SID}.jsonl`, SID, cfg)).toBeNull(); // not join(): it would normalize the escape away
    expect(acceptTranscript(42, SID, cfg)).toBeNull();
  });
  test("a relative path is refused even where it would resolve inside projects/", () => {
    const cwd = process.cwd();
    try {
      process.chdir(proj);
      expect(acceptTranscript(`${SID}.jsonl`, SID, cfg)).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });
  test("a config dir reached through a symlink: its real path counts too", () => {
    const link = join(root, "cfg-link");
    symlinkSync(cfg, link);
    expect(acceptTranscript(join(proj, `${SID}.jsonl`), SID, link)).toBe(join(proj, `${SID}.jsonl`));
  });
});

describe("openTranscript (on every read)", () => {
  test("a regular file under projects/ opens", async () => {
    writeFileSync(join(proj, `${SID}.jsonl`), "{}\n");
    const fh = await openTranscript(join(proj, `${SID}.jsonl`), cfg);
    await fh.close();
  });
  test("a symlink out of projects/ is refused", async () => {
    const outside = join(root, "secret.jsonl");
    writeFileSync(outside, "secret\n");
    symlinkSync(outside, join(proj, `${SID}.jsonl`));
    await expect(openTranscript(join(proj, `${SID}.jsonl`), cfg)).rejects.toThrow("outside");
  });
  test("a directory is refused", async () => {
    mkdirSync(join(proj, `${SID}.jsonl`));
    await expect(openTranscript(join(proj, `${SID}.jsonl`), cfg)).rejects.toThrow("regular file");
  });
  test("a fifo is refused at once (opening one for reading must not wait for a writer)", async () => {
    const fifo = join(proj, `${SID}.jsonl`);
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const hung = new Promise<string>((r) => setTimeout(() => r("hung"), 2_000));
    const got = await Promise.race([openTranscript(fifo, cfg).then(() => "opened", (e: Error) => e.message), hung]);
    expect(got).toContain("regular file");
  });
  test("projects/ itself a symlink (a dotfiles or volume setup): its files open, and its real path is accepted", async () => {
    const cfg2 = join(root, "claude2");
    const realProjects = join(root, "elsewhere", "projects");
    mkdirSync(join(realProjects, "-r"), { recursive: true });
    mkdirSync(cfg2);
    symlinkSync(realProjects, join(cfg2, "projects"));
    writeFileSync(join(realProjects, "-r", `${SID}.jsonl`), "{}\n");
    const fh = await openTranscript(join(cfg2, "projects", "-r", `${SID}.jsonl`), cfg2);
    await fh.close();
    expect(acceptTranscript(join(realProjects, "-r", `${SID}.jsonl`), SID, cfg2)).toBe(join(realProjects, "-r", `${SID}.jsonl`));
  });
});
