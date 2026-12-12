/**
 * The local layer of the session view (plan 2026-12-12 Phase 1b, D3; research 2026-12-11 §R4): every Claude Code
 * window on THIS machine, from `claude agents --json` (documented as the supported way to read session state from
 * outside Claude Code), each joined to the einweave session it is on, if any.
 *
 * A window is ON EINWEAVE iff a live, VERIFIED einweave proc record (proc-registry.ts) belongs to it: the record's pid
 * passes the pid + procStart check AND its `claudePid` is the window's pid AND still in the record's own ancestry now
 * (a reused Claude pid is someone else). A window without a pid (background) is matched by its conversation id = the
 * record's `sessionKey`: a headless session is ONE row, not a local row beside its einweave one.
 *
 * The join to a `/sessions` row is the record's `grantId` [B2], read only while the record says `connected` [Nm5]:
 * - in this agent's list -> that session;
 * - connected without one -> an older plugin (it never writes it): "unmatched", never "local";
 * - connected with one this agent does not list -> another agent or profile on this machine;
 * - not connected -> the plugin is there, the socket is not.
 *
 * Local rows never leave the machine on their own: the mod pane shows them; the model's tool output carries them
 * only after a person opts in (local-share.ts) [M4].
 */
import { listProcs, type ListedProc } from "./proc-registry";

export interface ClaudeWindow {
  /** The Claude Code process; null for a background session (it has none of its own). */
  pid: number | null;
  /** The conversation id. */
  sessionId: string;
  name: string | null;
  cwd: string;
  kind: "interactive" | "background";
  /** Claude Code's own word: idle | busy | waiting (interactive), blocked | … (background). */
  status: string | null;
}

export type OnEinweave =
  | { on: false }
  | { on: true; match: "session"; sessionId: string }
  | { on: true; match: "older" }
  | { on: true; match: "elsewhere"; profile: string }
  | { on: true; match: "offline"; state: string };

export interface LocalRow {
  window: ClaudeWindow;
  einweave: OnEinweave;
}

/** `claude agents --json`, parsed; null when Claude Code has no such command (older) or it failed. */
export function parseAgents(raw: string | null): ClaudeWindow[] | null {
  if (raw === null) return null;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const out: ClaudeWindow[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (typeof r.sessionId !== "string" || !r.sessionId) continue;
    const kind = r.kind === "background" ? "background" : "interactive";
    const pid = typeof r.pid === "number" && Number.isSafeInteger(r.pid) && r.pid > 0 ? r.pid : null;
    const status = typeof r.status === "string" ? r.status : typeof r.state === "string" ? r.state : null;
    out.push({ pid, sessionId: r.sessionId, name: typeof r.name === "string" && r.name ? r.name : null, cwd: typeof r.cwd === "string" ? r.cwd : "", kind, status });
  }
  return out;
}

/** `ps -A -o pid=,ppid=` as a parent map; null when `ps` failed (then nothing joins: fail closed). */
export function parseParents(raw: string | null): Map<number, number> | null {
  if (raw === null) return null;
  const map = new Map<number, number>();
  for (const line of raw.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) map.set(Number(m[1]), Number(m[2]));
  }
  return map.size > 0 ? map : null;
}

function inAncestry(parents: Map<number, number>, pid: number, ancestor: number): boolean {
  let p: number | undefined = pid;
  for (let i = 0; i < 64 && p !== undefined && p > 1; i++) {
    if (p === ancestor) return true;
    p = parents.get(p);
  }
  return false;
}

function belongs(w: ClaudeWindow, p: ListedProc, parents: Map<number, number> | null): boolean {
  if (!p.verified) return false;
  if (w.pid !== null) return p.claudePid === w.pid && parents !== null && inAncestry(parents, p.pid, w.pid);
  return p.sessionKey === w.sessionId;
}

const STATE_RANK: Record<string, number> = { connected: 0, standby: 1, disconnected: 2, superseded: 3 };

/** The join, pure: each window once, with what it is on einweave. */
export function joinLocal(input: { windows: ClaudeWindow[]; procs: ListedProc[]; parents: Map<number, number> | null; sessionIds: ReadonlySet<string> }): LocalRow[] {
  return input.windows.map((w) => {
    // A /reload-plugins leaves the old copy a moment, a duplicate stands by: the connected one speaks for the window.
    const mine = input.procs.filter((p) => belongs(w, p, input.parents)).sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9));
    const p = mine[0];
    if (!p) return { window: w, einweave: { on: false } };
    if (p.state !== "connected") return { window: w, einweave: { on: true, match: "offline", state: p.state } };
    if (typeof p.grantId !== "string" || !p.grantId) return { window: w, einweave: { on: true, match: "older" } };
    if (input.sessionIds.has(p.grantId)) return { window: w, einweave: { on: true, match: "session", sessionId: p.grantId } };
    return { window: w, einweave: { on: true, match: "elsewhere", profile: p.profile } };
  });
}

/** The commands, one object so tests can inject them. Production never replaces them. */
export const __run = {
  agents(): string | null {
    try {
      // The window's own binary first: a VS Code window's PATH often has no `claude` on it.
      const r = Bun.spawnSync([process.env.CLAUDE_CODE_EXECPATH || "claude", "agents", "--json"], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
      return r.success ? r.stdout.toString() : null;
    } catch {
      return null;
    }
  },
  parents(): string | null {
    try {
      const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
      return r.success ? r.stdout.toString() : null;
    } catch {
      return null;
    }
  },
};

/** Every window on this machine, joined; null when Claude Code cannot list them (missing or older): one line, skip. */
export function readLocal(stateDir: string, sessionIds: ReadonlySet<string>): LocalRow[] | null {
  const windows = parseAgents(__run.agents());
  if (windows === null) return null;
  return joinLocal({ windows, procs: listProcs(stateDir), parents: parseParents(__run.parents()), sessionIds });
}
