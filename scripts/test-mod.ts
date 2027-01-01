/**
 * `bun run test:mod` — the einweave mod's kit tests (`mod/*.test.tsx`, `claude plugin test`), on the
 * installed Claude Code AND on the oldest one the mod claims to run on (mod/min-claude-code.ts).
 *
 * WHY THE OLDEST TOO: a mod using an event its Claude Code lacks is refused whole, and nothing else
 * notices. 0.51.0 began using one from 2.1.329 while the minimum still said 2.1.299 (found 2027-01-01).
 *
 * WHY NOT `claude plugin test .`: the kit loads the plugin from the directory it is given and runs
 * EVERY `*.test.ts(x)` under it, so at the repo root it also tries the plugin's bun tests
 * (`test/`, which import `bun:test`) and fails each with "the file did not load". It cannot be
 * pointed at `mod/` either: it needs the `hooks/hooks.json` that names the module.
 *
 * So the kit gets a copy holding only what the mod is: the manifest, hooks.json, mod/ and types/.
 * A copy, not symlinks: the kit refuses a module whose real path leaves the plugin (path-traversal).
 *
 * Needs the `claude` CLI, so CI (which has none) does not run it: run it before pushing a mod change.
 * The oldest one comes from npm (~340 MB, once per version) into the system's temp directory.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MIN_CLAUDE_CODE } from "../mod/min-claude-code";

const root = resolve(import.meta.dir, "..");

const bin = (home: string) => join(home, "node_modules/.bin/claude");
const versionOf = async (claude: string, env: Record<string, string | undefined>) =>
  (await new Response(Bun.spawn([claude, "--version"], { env, stdout: "pipe", stderr: "ignore" }).stdout).text()).split(" ")[0] || "unknown";

/**
 * The oldest Claude Code, installed once. Staged, then renamed: a broken download is never taken for an install. One
 * that no longer answers (the system prunes its temp directory file by file) is installed anew.
 */
async function oldest(): Promise<string> {
  const home = join(tmpdir(), `einweave-claude-${MIN_CLAUDE_CODE}`);
  const works = () => versionOf(bin(home), { ...process.env, CLAUDE_CONFIG_DIR: join(home, "config"), DISABLE_AUTOUPDATER: "1" }).then((v) => v === MIN_CLAUDE_CODE, () => false);
  if (!existsSync(bin(home)) || !(await works())) {
    console.log(`Installing Claude Code ${MIN_CLAUDE_CODE}, the mod's minimum …`);
    const staged = mkdtempSync(join(tmpdir(), "einweave-claude-"));
    writeFileSync(join(staged, "package.json"), JSON.stringify({ private: true, trustedDependencies: ["@anthropic-ai/claude-code"] }));
    const add = Bun.spawn(["bun", "add", "--no-summary", "--exact", `@anthropic-ai/claude-code@${MIN_CLAUDE_CODE}`], { cwd: staged, stdout: "ignore", stderr: "inherit" });
    if ((await add.exited) !== 0) {
      rmSync(staged, { recursive: true, force: true });
      throw new Error(`could not install Claude Code ${MIN_CLAUDE_CODE}`);
    }
    rmSync(home, { recursive: true, force: true });
    renameSync(staged, home);
  }
  mkdirSync(join(home, "config"), { recursive: true });
  return home;
}

const dir = mkdtempSync(join(tmpdir(), "einweave-mod-"));
/**
 * One kit run, its output kept whole (two at once would interleave) under the version that says it ran: PATH can hold
 * another `claude` than the one meant. `want` is the version it must be.
 */
async function kit(name: string, claude: string, env: Record<string, string> = {}, want?: string): Promise<number> {
  const opts = { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" } as const;
  const version = await versionOf(claude, opts.env);
  if (want && version !== want) throw new Error(`${claude} is ${version}, not ${want}`);
  const run = Bun.spawn([claude, "plugin", "test", dir], opts);
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  console.log(`\n── ${name}: Claude Code ${version} ──\n${out}${err}`);
  return code;
}
try {
  for (const part of [".claude-plugin", "hooks/hooks.json", "mod", "types", "delivery/tags.ts", "vendor/einweave-agent-sdk"]) cpSync(join(root, part), join(dir, part), { recursive: true });
  const min = await oldest();
  const codes = await Promise.all([
    kit("installed", "claude"),
    kit("the mod's minimum", bin(min), { CLAUDE_CONFIG_DIR: join(min, "config"), DISABLE_AUTOUPDATER: "1" }, MIN_CLAUDE_CODE),
  ]);
  process.exitCode = codes.every((c) => c === 0) ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
