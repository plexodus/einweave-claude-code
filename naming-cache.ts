/**
 * RFC-039 D2 (read side): the agent's naming settings as this profile last read them, for what runs with no socket
 * to einweave — a window that is not connected (connect-on-demand) and the SessionStart hook (B6), both of which
 * still name the window after its checkout (D7) when the agent says so.
 *
 * `<profile>/naming.json` `{format: 1, installationId, naming, readAt}`, 0600, written atomically. Keyed by the
 * installation: believed only while `installation.json` names the same one and there is no `logged-out` marker (a
 * 0.54 logout deletes the file; an older one does not know it, R2-M7). No cache = off.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { KNOWN_FORMAT, readVersioned } from "./format-guard";
import { NAMING_CACHE_FILE } from "./session-name";

export type Naming = { nameFollowsRuntime: boolean; runtimeNameFollowsCheckout: boolean };
type CacheFile = { format: 1; installationId: string; naming: Naming; readAt: string };

const CACHE_FORMAT = 1;

/** The installation this profile is signed in as now; null = none (or a newer format, or logged out). */
export function currentInstallationId(profileDir: string): string | null {
  if (existsSync(join(profileDir, "logged-out"))) return null;
  const v = readVersioned<{ installationId?: unknown }>(join(profileDir, "installation.json"), KNOWN_FORMAT);
  return v.kind === "ok" && typeof v.data.installationId === "string" ? v.data.installationId : null;
}

/** The workspace this profile is signed in to now; null = not signed in, or not said. */
export function currentWorkspaceId(profileDir: string): string | null {
  if (existsSync(join(profileDir, "logged-out"))) return null;
  const v = readVersioned<{ workspace?: { id?: unknown } | null }>(join(profileDir, "installation.json"), KNOWN_FORMAT);
  return v.kind === "ok" && typeof v.data.workspace?.id === "string" ? v.data.workspace.id : null;
}

/** The cached settings when they are this profile's current installation's; null = none to believe. */
export function readNamingCache(profileDir: string): { naming: Naming; readAt: number } | null {
  const v = readVersioned<Partial<CacheFile>>(join(profileDir, NAMING_CACHE_FILE), CACHE_FORMAT);
  if (v.kind !== "ok") return null;
  const d = v.data;
  const n = d.naming;
  if (!n || typeof n.nameFollowsRuntime !== "boolean" || typeof n.runtimeNameFollowsCheckout !== "boolean") return null;
  const installation = currentInstallationId(profileDir);
  if (!installation || d.installationId !== installation) return null;
  const readAt = Date.parse(String(d.readAt));
  return { naming: { nameFollowsRuntime: n.nameFollowsRuntime, runtimeNameFollowsCheckout: n.runtimeNameFollowsCheckout }, readAt: Number.isFinite(readAt) ? readAt : 0 };
}

export function writeNamingCache(profileDir: string, installationId: string, naming: Naming, now = new Date()): void {
  const path = join(profileDir, NAMING_CACHE_FILE);
  if (readVersioned(path, CACHE_FORMAT).kind === "newer") return;
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const body: CacheFile = { format: 1, installationId, naming: { nameFollowsRuntime: naming.nameFollowsRuntime, runtimeNameFollowsCheckout: naming.runtimeNameFollowsCheckout }, readAt: now.toISOString() };
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(body) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function deleteNamingCache(profileDir: string): void {
  rmSync(join(profileDir, NAMING_CACHE_FILE), { force: true });
}
