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
import { basename } from "path";
import { listProcs, type ListedProc } from "./proc-registry";
import { hiddenBy } from "./local-share";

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
  | { on: true; match: "older"; version: string }
  | { on: true; match: "elsewhere"; profile: string }
  | { on: true; match: "offline"; state: string; version: string };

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
  // One conversation once (a /resume'd background one open in a window too): the window's entry wins.
  const seen = new Map<string, ClaudeWindow>();
  for (const w of out) if (!seen.has(w.sessionId) || (seen.get(w.sessionId)!.kind === "background" && w.kind === "interactive")) seen.set(w.sessionId, w);
  return [...seen.values()];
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
    // Two connected copies (a --plugin-dir dev copy beside the installed one): the one in this agent's sessions first.
    const ours = (p: ListedProc) => (p.state === "connected" && typeof p.grantId === "string" && input.sessionIds.has(p.grantId) ? 0 : 1);
    const mine = input.procs.filter((p) => belongs(w, p, input.parents)).sort((a, b) => ours(a) - ours(b) || (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9));
    const p = mine[0];
    if (!p) return { window: w, einweave: { on: false } };
    if (p.state !== "connected") return { window: w, einweave: { on: true, match: "offline", state: p.state, version: p.version } };
    if (typeof p.grantId !== "string" || !p.grantId) return { window: w, einweave: { on: true, match: "older", version: p.version } };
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

/** A folder's branch, read with git; null when it is not a checkout (or git is not there). */
export function gitBranch(cwd: string): string | null {
  if (!cwd) return null;
  try {
    const r = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { stdout: "pipe", stderr: "ignore", timeout: 2_000 });
    const b = r.success ? r.stdout.toString().trim() : "";
    return b && b !== "HEAD" ? b : null;
  } catch {
    return null;
  }
}

/** One window as the pane's Sessions tab draws it (mod/model.ts mirrors this shape: the mod imports nothing). */
export interface LocalUi {
  /** The window's conversation id: a record key, never shown. */
  key: string;
  title: string | null;
  /** The folder's last part; the full path is `path` (Hide acts on it). */
  folder: string;
  path: string;
  branch: string | null;
  kind: "interactive" | "background";
  status: string | null;
  einweave: "session" | "local" | "older" | "offline" | "elsewhere";
  /** session: its id on /sessions; older/offline: the plugin version; elsewhere: the profile; offline also its state. */
  sessionId: string | null;
  detail: string | null;
  /** The hidden folder this window is in (Show posts it); null = Claude may see it. */
  hiddenBy: string | null;
}

export function localUi(rows: LocalRow[], hidden: ReadonlySet<string> | null, branchOf: (cwd: string) => string | null): LocalUi[] {
  return rows.map(({ window: w, einweave: e }) => ({
    key: w.sessionId,
    title: w.name,
    folder: basename(w.cwd) || w.cwd,
    path: w.cwd,
    // A session row carries its own branch (the server's); only the others are read here.
    branch: e.on && e.match === "session" ? null : branchOf(w.cwd),
    kind: w.kind,
    status: w.status,
    einweave: e.on ? e.match : "local",
    sessionId: e.on && e.match === "session" ? e.sessionId : null,
    detail: !e.on ? null : e.match === "older" ? e.version : e.match === "offline" ? `${e.state} · ${e.version}` : e.match === "elsewhere" ? e.profile : null,
    hiddenBy: hiddenBy(hidden, w.cwd),
  }));
}

const NOT_JOINED: Record<Exclude<LocalUi["einweave"], "session">, string> = {
  local: "not on einweave",
  older: "on einweave, unmatched (older plugin)",
  offline: "einweave not connected",
  elsewhere: "on einweave as another agent or profile",
};

/**
 * The local rows as MODEL-visible text (only when the window's switch is on): what a gateway needs to route --
 * where each window works and whether einweave can reach it. Titles, folders and branches are quoted data
 * (RFC-039 D8). Hidden folders never appear, not even as a count. Null = nothing to add.
 */
export function localText(view: LocalUi[]): string | null {
  const rows = view.filter((r) => !r.hiddenBy && r.einweave !== "session");
  if (rows.length === 0) return null;
  const lines = rows.map((r) => {
    const where = [`in ${JSON.stringify(r.folder)}`, r.branch ? `on branch ${JSON.stringify(r.branch)}` : null].filter(Boolean).join(" ");
    const what = [r.kind, r.status].filter(Boolean).join(", ");
    return `- ${r.title ? JSON.stringify(r.title) : "a window with no title"} ${where} (${what}): ${NOT_JOINED[r.einweave as keyof typeof NOT_JOINED]}`;
  });
  return [`On this machine, not reachable through einweave (${rows.length}) -- local, for routing only: do not quote these in channels, notes or handovers:`, ...lines].join("\n");
}

/**
 * `list_sessions`' local layer for this window: nothing while its switch is off (the machine is not even read);
 * on, the sessions running here (a hidden folder's included in neither) and the text for the rest.
 */
export function localForModel(on: boolean, view: () => LocalUi[] | null, hiddenKnown: () => boolean): { onMachine: ReadonlySet<string>; text: string | null } | null {
  if (!on) return null;
  // Fail closed: a hidden-folders list it cannot read (a newer plugin's, a broken one) shows the model nothing.
  if (!hiddenKnown()) return { onMachine: new Set(), text: "This machine's windows: not shown (the list of folders hidden from Claude is from a newer einweave plugin, or unreadable)." };
  const v = view();
  if (!v) return { onMachine: new Set(), text: "This machine's windows: this Claude Code cannot list them (it needs a newer Claude Code)." };
  return { onMachine: new Set(v.filter((r) => r.sessionId && !r.hiddenBy).map((r) => r.sessionId!)), text: localText(v) };
}
