/**
 * Who sees the local layer (plan 2026-12-12 Phase 1b; decided while building 1b-2, Jörgen 2026-12-12):
 *
 * - "Claude sees other windows on this machine" is set PER WINDOW: a file per Claude Code window
 *   (`local-view/<claudePid>.json`, with the window's start time), so it lasts across /clear (which starts a new
 *   einweave session) and ends with the window. Unset, it follows the session's kind: a gateway sees them (it routes
 *   the agent's work), any other session does not. Only a person sets it: the pane's Session tab, over the mod
 *   server; no MCP tool writes it.
 * - "Hide from Claude" is set PER FOLDER on this machine (`local-hidden.json`): a window in a hidden folder never
 *   reaches any Claude, whatever a window's switch says. A folder, not a window: client work is a checkout, and a
 *   window's ids change with every /clear and restart.
 *
 * Both files carry `format` (format-guard.ts): a newer plugin's file is neither read as ours nor rewritten.
 */
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readdirSync } from "fs";
import { join } from "path";
import { readVersioned } from "./format-guard";
import { pidAlive } from "./proc-registry";

const FORMAT = 0;

function writeJson(path: string, dir: string, body: object): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ format: FORMAT, ...body }) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

function viewDir(stateDir: string): string {
  return join(stateDir, "local-view");
}

/** The window: its Claude pid and that process's start (`ps` lstart) -- a reused pid is another window. */
export interface WindowId {
  claudePid: number;
  start: string;
}

/** A person's choice for this window: true / false, or null = not set (the kind decides). */
export function readSees(stateDir: string, w: WindowId | null): boolean | null {
  if (!w || !w.start) return null;
  const f = readVersioned<{ start?: unknown; sees?: unknown }>(join(viewDir(stateDir), `${w.claudePid}.json`), FORMAT);
  if (f.kind !== "ok" || f.data.start !== w.start || typeof f.data.sees !== "boolean") return null;
  return f.data.sees;
}

/** Set it for this window (null clears it: the kind decides again). False when the window is not known (headless). */
export function writeSees(stateDir: string, w: WindowId | null, sees: boolean | null): boolean {
  if (!w || !w.start) return false;
  const path = join(viewDir(stateDir), `${w.claudePid}.json`);
  if (readVersioned(path, FORMAT).kind === "newer") return false;
  try {
    if (sees === null) unlinkSync(path);
    else writeJson(path, viewDir(stateDir), { start: w.start, sees });
    return true;
  } catch {
    return sees === null;
  }
}

/** The switch as it stands: the person's choice, else on for a gateway only. */
export function seesLocal(choice: boolean | null, kind: string | null): boolean {
  return choice ?? kind === "gateway";
}

/** Files of windows that are gone (dead pid, or a reused one): housekeeping, never a newer plugin's file. */
export function sweepSees(stateDir: string, startOf: (pid: number) => string, alive: (pid: number) => boolean = pidAlive): void {
  let names: string[];
  try {
    names = readdirSync(viewDir(stateDir));
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const path = join(viewDir(stateDir), name);
    const f = readVersioned<{ start?: unknown }>(path, FORMAT);
    if (f.kind === "newer") continue;
    const pid = Number(m[1]);
    // A dead pid goes (its `ps` answers "" too); a live one whose start `ps` cannot tell stays (never sweep on a guess).
    if (alive(pid)) {
      const now = startOf(pid);
      if (now === "" || (f.kind === "ok" && f.data.start === now)) continue;
    }
    try {
      unlinkSync(path);
    } catch {}
  }
}

function hiddenPath(stateDir: string): string {
  return join(stateDir, "local-hidden.json");
}

/**
 * Folders whose windows never reach the model (this einweave state dir). Null = it cannot tell: a newer plugin's
 * file, or one it cannot read. Then every window counts as hidden (fail closed: `hiddenBy`), never none.
 */
export function readHidden(stateDir: string): Set<string> | null {
  const path = hiddenPath(stateDir);
  const f = readVersioned<{ folders?: unknown }>(path, FORMAT);
  if (f.kind === "absent") return existsSync(path) ? null : new Set();
  if (f.kind === "newer" || !Array.isArray(f.data.folders)) return null;
  return new Set(f.data.folders.filter((x): x is string => typeof x === "string" && x.length > 0));
}

/** Hide or show a folder. False when the file is a newer plugin's or unreadable (not ours to rewrite) or the write failed. */
export function writeHidden(stateDir: string, folder: string, hidden: boolean): boolean {
  const set = readHidden(stateDir);
  if (!set) return false;
  if (hidden) set.add(folder);
  else set.delete(folder);
  try {
    writeJson(hiddenPath(stateDir), stateDir, { folders: [...set].sort() });
    return true;
  } catch {
    return false;
  }
}

/**
 * The hidden folder a window is in (its own, or the nearest one above it: a checkout's subfolder, its worktrees),
 * null when none: what Show must post to show it again.
 */
export function hiddenBy(hidden: ReadonlySet<string> | null, cwd: string): string | null {
  // The list cannot be read: every window counts as hidden, by its own folder (what Show would post).
  if (hidden === null) return cwd;
  let by: string | null = null;
  for (const f of hidden) if ((cwd === f || cwd.startsWith(f.endsWith("/") ? f : `${f}/`)) && (by === null || f.length > by.length)) by = f;
  return by;
}
