/**
 * RFC-039 D7: the ONE checkout reader. Every path that asks "what does this window work on" comes here: the
 * session details (repo, worktree, branch, HEAD), and the name a window follows when the agent's "name the window
 * after its checkout" is on.
 *
 * - `toplevel` is git's (`--show-toplevel` from the root): a `/cd sub` reads as the checkout it is in, never as a
 *   worktree named `sub`. Not a git checkout: `folder` = the root's basename, no name.
 * - `linked` = a linked worktree (`--git-dir` ≠ `--git-common-dir`). Its name is its folder; a main checkout's is the
 *   branch after its last `/` (`tasks/4427-x` → `4427-x`); detached HEAD or no git → no name. Never a path match.
 * - `repoName` is what `origin` calls the repo (a clone's folder may be named anything, or after an old name), else the
 *   MAIN checkout's folder (`dirname(--git-common-dir)` for a linked worktree): the same from every worktree.
 * - The details name a linked worktree by its folder, a main checkout by the repo alone: the server shows
 *   `repo/worktree` when the two differ (einweave `session-derive.ts`), and a main checkout is no worktree.
 *
 * `git` is sync in the SessionStart hook (spawnSync, bounded) and async in the server; both go through here.
 */
import { basename, dirname } from "node:path";

/** Runs `git -C cwd …args`; trimmed stdout, or null when it failed or printed nothing. */
export type GitRunner = (cwd: string, args: string[]) => string | null | Promise<string | null>;

export type Checkout = {
  /** git's toplevel; null = not a git checkout. */
  toplevel: string | null;
  /** The checkout's folder name (the root's, outside git). */
  folder: string;
  /** The repo's name: `origin`'s, else the main checkout's folder (outside git, `folder`). */
  repoName: string;
  branch: string | null;
  headShortSha: string | null;
  linked: boolean;
  /** D7: what the window is named after; null = nothing to name it after. */
  name: string | null;
  /** The repo itself: git's common dir, the same from every worktree and no other repo's; outside git, the root. */
  key: string;
};

/** `https://host/a/x.git`, `git@host:a/x.git`, `https://dev.azure.com/o/p/_git/My%20Repo` → the last part, no `.git`. */
export function repoNameOf(url: string | null): string | null {
  const last = (url ?? "").trim().replace(/\/+$/, "").split(/[/:]/).pop()!.replace(/\.git$/, "");
  if (last.includes("@")) return null; // no path: what is left is the login, never a name
  try {
    return decodeURIComponent(last).trim() || null;
  } catch {
    return last || null;
  }
}

const lastSegment = (p: string) => p.split("/").filter(Boolean).pop() ?? "";

export async function readCheckout(root: string, git: GitRunner): Promise<Checkout> {
  const paths = await git(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  const [toplevel, gitDir, commonDir] = (paths ?? "").split("\n").map((l) => l.trim());
  if (!toplevel || !gitDir || !commonDir) {
    const folder = lastSegment(root);
    return { toplevel: null, folder, repoName: folder, branch: null, headShortSha: null, linked: false, name: null, key: root };
  }
  const linked = gitDir !== commonDir;
  const folder = basename(toplevel);
  // A main checkout's common dir is `<toplevel>/.git`; a linked worktree's is the main checkout's `.git`.
  const repoName = repoNameOf(await git(toplevel, ["remote", "get-url", "origin"])) ?? (linked ? basename(dirname(commonDir)) : folder);
  const branch = (await git(toplevel, ["branch", "--show-current"])) || null;
  const headShortSha = (await git(toplevel, ["rev-parse", "--short", "HEAD"])) || null;
  const name = linked ? folder : branch ? lastSegment(branch) || null : null;
  return { toplevel, folder, repoName, branch, headShortSha, linked, name, key: commonDir };
}

/** The session details a checkout reports (`sessionInfo` keys); absent = unknown. */
export function checkoutDetails(c: Checkout): Record<string, string> {
  const d: Record<string, string> = {};
  if (c.repoName) d.repoName = c.repoName;
  const place = c.linked ? c.folder : c.repoName;
  if (place) d.worktreeName = place;
  if (c.branch) d.branchName = c.branch;
  if (c.headShortSha) d.headShortSha = c.headShortSha;
  return d;
}

/**
 * One reader, serialized, with a root generation: the details tick, a `/root` from the mod and boot all read
 * through it, one at a time, and a read for an older root is discarded (a slow tick read of root A must never
 * overwrite `/root B`).
 */
export class CheckoutSource {
  private root: string;
  private gen = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private latest: Checkout | null = null;

  constructor(root: string, private readonly git: GitRunner) {
    this.root = root;
  }

  get current(): Checkout | null {
    return this.latest;
  }

  get rootPath(): string {
    return this.root;
  }

  /** A new root (the mod's `/root`): read it; resolves with ITS checkout (null when a newer root replaced it). */
  setRoot(root: string): Promise<Checkout | null> {
    if (root !== this.root) {
      this.root = root;
      this.gen++;
    }
    return this.read();
  }

  /** Read the current root again (the tick). */
  read(): Promise<Checkout | null> {
    const root = this.root;
    const gen = this.gen;
    const run = this.tail.then(async () => {
      if (!root) return null;
      const c = await readCheckout(root, this.git).catch(() => null);
      if (gen !== this.gen || !c) return null;
      this.latest = c;
      return c;
    });
    this.tail = run.catch(() => {});
    return run;
  }
}
