/**
 * RFC-039 D6: which transcript this server may read. The path comes from a hook (Claude Code's `transcript_path`),
 * over a socket any process of this user can reach, so it is checked twice:
 *
 * - `acceptTranscript` (lexical; the file may not exist yet, a fresh conversation's appears after its first hook):
 *   absolute, named `<conversation id>.jsonl`, under `<Claude config dir>/projects/`.
 * - `openTranscript`, on every read: the REAL path is still under the real `projects/`, and what opened is a regular
 *   file (no symlink out, no directory, no fifo).
 *
 * The config dir is Claude Code's: `CLAUDE_CONFIG_DIR` (measured 2026-12-03: it reaches the MCP server's
 * environment), else `~/.claude`.
 */
import { constants, readdirSync, realpathSync, statSync } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

const under = (path: string, dir: string) => path.startsWith(dir + sep);

/** `projects/` as Claude Code names it, and its real path (the config dir, or `projects` itself, may be a link). */
function projectsDirs(configDir: string): string[] {
  const dirs = [join(resolve(configDir), "projects")];
  try {
    dirs.push(realpathSync(join(configDir, "projects")));
  } catch {}
  return dirs;
}

/** The candidate path, or null when it cannot be this conversation's transcript. */
export function acceptTranscript(path: unknown, sid: string, configDir = claudeConfigDir()): string | null {
  if (typeof path !== "string" || !isAbsolute(path)) return null;
  if (basename(path) !== `${sid}.jsonl`) return null;
  const p = resolve(path);
  return projectsDirs(configDir).some((d) => under(p, d)) ? p : null;
}

/** Opens a candidate for reading; throws when its real path left `projects/` or it is not a regular file. */
export async function openTranscript(candidate: string, configDir = claudeConfigDir()): Promise<FileHandle> {
  const real = await realpath(candidate);
  const projects = await realpath(join(configDir, "projects"));
  if (!under(real, projects)) throw new Error("transcript outside the Claude config dir");
  // Non-blocking: opening a fifo for reading would otherwise wait for a writer, and every later read with it.
  const fh = await open(real, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await fh.stat()).isFile()) throw new Error("transcript is not a regular file");
    return fh;
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

/**
 * Can this conversation come back? Only while Claude Code has its transcript. It moves one to another project folder
 * (EnterWorktree: the new worktree's), and a window that closed before its next prompt left the old path here: same
 * file name, any folder under `projects/`. `gone` is proof, never a guess: what could not be read is `unknown`.
 */
export function transcriptState(transcript: string): "here" | "gone" | "unknown" {
  const projects = dirname(dirname(transcript));
  if (basename(projects) !== "projects") return "unknown";
  let unread = false;
  const isHere = (path: string): boolean => {
    try {
      return statSync(path).isFile();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") unread = true;
      return false;
    }
  };
  try {
    if (isHere(transcript) || readdirSync(projects).some((d) => isHere(join(projects, d, basename(transcript))))) return "here";
  } catch {
    return "unknown";
  }
  return unread ? "unknown" : "gone";
}

/** Kept this long though the transcript is missing: a new conversation's appears after its first prompt. */
const NEW_MS = 24 * 60 * 60 * 1000;
/** Nothing says whether it can come back: as long as the server keeps an ended session. */
export const UNUSED_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Is this conversation over, so that what a window kept for it can go? THE rule for every such file
 * (conversation-store.ts, window-name.ts); `unusedMs`: since a window last used it.
 */
export function isOver(transcript: string | undefined, unusedMs: number): boolean {
  if (unusedMs < NEW_MS) return false;
  const state = transcript ? transcriptState(transcript) : "unknown";
  return state === "gone" || (state === "unknown" && unusedMs >= UNUSED_MS);
}
