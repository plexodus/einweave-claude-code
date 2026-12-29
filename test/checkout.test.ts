/** RFC-039 D7: the one checkout reader, on real git repos. */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckoutSource, checkoutDetails, readCheckout, repoNameOf, type GitRunner } from "../checkout";

const run = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const git: GitRunner = (cwd, args) => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  const out = r.stdout.toString().trim();
  return r.exitCode === 0 && out ? out : null;
};

let root: string;
let main: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "co-")));
  main = join(root, "myrepo");
  mkdirSync(join(main, "sub"), { recursive: true });
  run(main, "init", "-q", "-b", "main");
  run(main, "config", "user.email", "t@t");
  run(main, "config", "user.name", "t");
  writeFileSync(join(main, "sub", "f"), "x");
  run(main, "add", ".");
  run(main, "commit", "-qm", "c");
  run(main, "branch", "tasks/4427-unit-key");
  run(main, "worktree", "add", "-q", join(root, "myrepo-4427"), "tasks/4427-unit-key");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("readCheckout", () => {
  test("main checkout on main: named after its branch, repo = its folder", async () => {
    const c = await readCheckout(main, git);
    expect(c).toMatchObject({ toplevel: main, folder: "myrepo", repoName: "myrepo", branch: "main", linked: false, name: "main" });
    expect(c.headShortSha).toMatch(/^[0-9a-f]{7,}$/);
  });

  test("linked worktree: named after its folder; the repo is the MAIN checkout's folder", async () => {
    const c = await readCheckout(join(root, "myrepo-4427"), git);
    expect(c).toMatchObject({ folder: "myrepo-4427", repoName: "myrepo", branch: "tasks/4427-unit-key", linked: true, name: "myrepo-4427" });
    expect(checkoutDetails(c)).toMatchObject({ repoName: "myrepo", worktreeName: "myrepo-4427", branchName: "tasks/4427-unit-key" });
  });

  test("key: one per repo, the same from every worktree and subfolder; another repo's and a plain folder's are their own", async () => {
    const at = async (p: string) => (await readCheckout(p, git)).key;
    const here = await at(main);
    expect(await at(join(root, "myrepo-4427"))).toBe(here);
    expect(await at(join(main, "sub"))).toBe(here);
    const twin = join(root, "elsewhere", "myrepo"); // the same folder name, another repo
    mkdirSync(twin, { recursive: true });
    run(twin, "init", "-q", "-b", "main");
    expect(await at(twin)).not.toBe(here);
    const loose = join(root, "loose");
    mkdirSync(loose);
    expect(await at(loose)).toBe(loose);
  });

  // Red: name the repo after its folder → "old-name"; send the main checkout's folder → the server shows "einweave/old-name".
  test("the repo is called what origin calls it, whatever the clone's folder; a main checkout is the repo alone", async () => {
    const clone = join(root, "old-name");
    mkdirSync(clone);
    run(clone, "init", "-q", "-b", "main");
    run(clone, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
    expect(checkoutDetails(await readCheckout(clone, git))).toMatchObject({ repoName: "old-name", worktreeName: "old-name" }); // no remote
    run(clone, "remote", "add", "origin", "https://github.com/plexodus/einweave.git");
    run(clone, "worktree", "add", "-q", "-b", "fix-1", join(root, "old-name-fix"));
    const c = await readCheckout(clone, git);
    expect(c).toMatchObject({ folder: "old-name", repoName: "einweave", name: "main" });
    expect(checkoutDetails(c)).toMatchObject({ repoName: "einweave", worktreeName: "einweave" });
    expect(checkoutDetails(await readCheckout(join(root, "old-name-fix"), git))).toMatchObject({ repoName: "einweave", worktreeName: "old-name-fix" });
  });

  test("repoNameOf: https, ssh, Azure DevOps, a path, a trailing slash; nothing usable is null", () => {
    for (const [url, name] of [
      ["https://github.com/plexodus/einweave.git", "einweave"],
      ["git@github.com:plexodus/einweave.git", "einweave"],
      ["git@host:einweave.git", "einweave"],
      ["https://org@dev.azure.com/org/proj/_git/My%20Repo", "My Repo"],
      ["https://host/a/vacanz.web/", "vacanz.web"],
      ["/srv/git/tools", "tools"],
      ["https://host/a/100%", "100%"],
      ["https://user:secret@host", null], // a login is never a name
      ["", null],
      [null, null],
    ] as const) expect(repoNameOf(url), String(url)).toBe(name);
  });

  test("a branch with slashes in the main checkout: the part after the last `/`", async () => {
    const other = join(root, "slashes");
    mkdirSync(other);
    run(other, "init", "-q", "-b", "tasks/x");
    run(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
    expect((await readCheckout(other, git)).name).toBe("x");
  });

  test("detached HEAD in a main checkout: no name, no branch", async () => {
    const det = join(root, "det-main");
    mkdirSync(det);
    run(det, "init", "-q", "-b", "main");
    run(det, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
    run(det, "checkout", "-q", "--detach");
    expect(await readCheckout(det, git)).toMatchObject({ branch: null, name: null, linked: false, folder: "det-main" });
  });

  test("detached HEAD in a linked worktree: still its folder (a worktree is named by where it is)", async () => {
    const det = join(root, "detached");
    run(main, "worktree", "add", "-q", "--detach", det);
    expect(await readCheckout(det, git)).toMatchObject({ branch: null, name: "detached", linked: true });
  });

  test("a subdirectory root reads as its checkout (never a worktree named after the subdir)", async () => {
    const c = await readCheckout(join(main, "sub"), git);
    expect(c).toMatchObject({ toplevel: main, folder: "myrepo", name: "main" });
  });

  test("not a git checkout: the folder, no name", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await readCheckout(plain, git)).toMatchObject({ toplevel: null, folder: "plain", repoName: "plain", name: null, branch: null });
  });
});

describe("CheckoutSource", () => {
  test("a read for an older root is discarded: a slow read of A never overwrites the new root B", async () => {
    let releaseA!: () => void;
    const slowA = new Promise<void>((r) => (releaseA = r));
    const gated: GitRunner = async (cwd, args) => {
      if (cwd.endsWith("/myrepo") && args[0] === "rev-parse" && args[1] === "--path-format=absolute") await slowA;
      return git(cwd, args);
    };
    const src = new CheckoutSource(main, gated);
    const a = src.read();
    const b = src.setRoot(join(root, "myrepo-4427"));
    releaseA();
    expect(await a).toBeNull();
    expect((await b)?.name).toBe("myrepo-4427");
    expect(src.current?.name).toBe("myrepo-4427");
  });

  test("the same root again reads again (a checkout made in another terminal)", async () => {
    const wt = join(root, "switching");
    run(main, "worktree", "add", "-q", "-b", "feat/one", wt);
    const src = new CheckoutSource(wt, git);
    expect((await src.read())?.branch).toBe("feat/one");
    run(wt, "switch", "-q", "-c", "feat/two");
    expect((await src.setRoot(wt))?.branch).toBe("feat/two");
  });
});
