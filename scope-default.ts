/**
 * "Save as default" in the pane's Scope checklist (plan 2026-12-29-scope-folder-default.md): the scope a new
 * conversation in this repo starts with, set by a person per repo instead of once for the machine
 * (`EINWEAVE_CHANNELS`).
 *
 * - The place is `Checkout.key`: every worktree of a repo has the same one, two repos never do.
 * - Kept in the profile's directory: channel ids belong to the workspace that profile signs in to.
 * - One file per place, so two windows saving at once never lose each other's.
 * - Ids, never names: read at connect with nothing to look up.
 * - Only the mod server writes it: no MCP tool does, so a channel message cannot ask Claude to widen it.
 *
 * Carries `format` (format-guard.ts): a newer plugin's file is neither read as ours nor rewritten.
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readVersioned } from "./format-guard";

const FORMAT = 0;
/** The server's limit on a scope. */
export const MAX_SCOPE_CHANNELS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StoredScope = { mode: "all" | "none"; channelIds: [] } | { mode: "channels"; channelIds: string[] };

/** A scope as given (a file, a request body), or null when it is not one: never widened by a guess. */
export function asScope(v: { mode?: unknown; channelIds?: unknown } | null | undefined): StoredScope | null {
  if (v?.mode === "all" || v?.mode === "none") return { mode: v.mode, channelIds: [] };
  if (v?.mode !== "channels" || !Array.isArray(v.channelIds)) return null;
  const ids = v.channelIds;
  if (ids.length === 0 || ids.length > MAX_SCOPE_CHANNELS || !ids.every((x): x is string => typeof x === "string" && UUID.test(x))) return null;
  return { mode: "channels", channelIds: [...new Set(ids.map((x) => x.toLowerCase()))] };
}

export function scopeDefaultFile(profileDir: string, place: string): string {
  return join(profileDir, "scope-defaults", `${createHash("sha256").update(place).digest("hex").slice(0, 32)}.json`);
}

/**
 * Does a scope saved while signed in to `savedIn` mean anything in `now`? Channels belong to a workspace: in another one
 * their ids match nothing, and the window would take no work and never say why. Every channel, or none, holds anywhere.
 */
export function holdsIn(scope: StoredScope, savedIn: unknown, now: string | null): boolean {
  return scope.mode !== "channels" || typeof savedIn !== "string" || now === null || savedIn === now;
}

/** The place's default; null = none set (or not one we can read, or another workspace's channels); "newer" = a newer plugin's file. */
export function readScopeDefault(profileDir: string, place: string, workspace: string | null = null): StoredScope | null | "newer" {
  const f = readVersioned<{ place?: unknown; mode?: unknown; channelIds?: unknown; workspace?: unknown }>(scopeDefaultFile(profileDir, place), FORMAT);
  if (f.kind === "newer") return "newer";
  if (f.kind !== "ok" || !f.data || f.data.place !== place) return null;
  const scope = asScope(f.data);
  return scope && holdsIn(scope, f.data.workspace, workspace) ? scope : null;
}

/** False when it could not be written, or the file there is a newer plugin's. */
export function writeScopeDefault(profileDir: string, place: string, scope: StoredScope, workspace: string | null = null): boolean {
  const path = scopeDefaultFile(profileDir, place);
  if (readVersioned(path, FORMAT).kind === "newer") return false;
  try {
    mkdirSync(join(profileDir, "scope-defaults"), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ format: FORMAT, place, ...scope, ...(workspace ? { workspace } : {}) }) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}
