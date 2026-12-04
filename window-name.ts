/**
 * RFC-039 D7: name the WINDOW after its checkout (when the agent's "name the window after its checkout" is on), and
 * stop for good once a person names it.
 *
 * Claude Code takes a window name only from a hook's output (`hookSpecificOutput.sessionTitle`, UserPromptSubmit and
 * SessionStart; no host API renames a session, measured on 2.1.336), so a decision is made per hook op, here, and the
 * hook prints it. The window's title as the hook saw it (`session_title`: Claude Code's CUSTOM title only, never the
 * generated one) tells us what the window is called now.
 *
 * Which titles are OURS: the names this conversation emitted (`emitted`, per conversation, on disk). A window whose
 * custom title is none of them was named by a person (`/rename`, `claude -n`, another hook): `manual`, and nothing is
 * emitted for that conversation again until `/einweave:window-name auto`.
 *
 * A conversation that carries its parent's title over starts from its parent's state: in the same window (`/clear`,
 * `/branch`) the server knows the parent (server.ts `nameWindow`; `/branch` titles the fork itself, see `inherit`). A fresh `--fork-session` process does not (its hook
 * input names no parent, measured): its carried title is adopted only when a conversation that still follows its
 * checkout emitted it (`followerEmitted`), else it is a person's. `claude -n`, `--resume` and a startup never adopt.
 *
 * State `<profile>/window-names/<conversation>.json`, 0600, written atomically; a file of a newer format is never
 * rewritten. Swept when its transcript is gone (from every project folder: EnterWorktree moves it) and the state is
 * older than a day (a fresh start writes its state before Claude Code creates the transcript).
 */
import { mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readVersioned } from "./format-guard";

export type WindowNameState = { format: 0; emitted: string[]; manual: boolean; transcript: string };

/** The names a conversation keeps (the newest win): a window rarely moves through more checkouts than this. */
const MAX_EMITTED = 32;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export const windowNamesDir = (profileDir: string) => join(profileDir, "window-names");
const fileOf = (profileDir: string, conversation: string) => join(windowNamesDir(profileDir), `${conversation}.json`);

function parse(path: string): WindowNameState | "newer" | null {
  const v = readVersioned<Partial<WindowNameState>>(path);
  if (v.kind === "newer") return "newer";
  if (v.kind !== "ok") return null;
  const d = v.data;
  const emitted = Array.isArray(d.emitted) ? d.emitted.filter((e): e is string => typeof e === "string") : [];
  return { format: 0, emitted, manual: d.manual === true, transcript: typeof d.transcript === "string" ? d.transcript : "" };
}

export function readState(profileDir: string, conversation: string): WindowNameState | "newer" | null {
  if (!ID.test(conversation)) return null;
  return parse(fileOf(profileDir, conversation));
}

export function writeState(profileDir: string, conversation: string, state: WindowNameState): void {
  if (!ID.test(conversation)) return;
  const path = fileOf(profileDir, conversation);
  if (parse(path) === "newer") return;
  mkdirSync(windowNamesDir(profileDir), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * A fresh fork's carried title is ours if a conversation of this profile that still follows its checkout emitted it.
 * A manual conversation's names prove nothing: its window shows a person's name, which may equal one it emitted once.
 */
export function followerEmitted(profileDir: string, title: string): boolean {
  let names: string[];
  try {
    names = readdirSync(windowNamesDir(profileDir));
  } catch {
    return false;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const s = parse(join(windowNamesDir(profileDir), n));
    if (s && s !== "newer" && !s.manual && s.emitted.includes(title)) return true;
  }
  return false;
}

/**
 * The state a conversation takes over from its parent in the same window (`/clear`, `/branch`). In-window `/branch`
 * never carries the parent's custom title: `/branch <name>` gives the person's name, a bare `/branch` gives
 * `<first prompt> (Branch)` or `(Branch N)` (measured, Claude Code 2.1.336). That one is Claude Code's, not a person's:
 * it counts as ours, so the fork keeps following.
 */
export function inherit(parent: WindowNameState, source: string, title: string, transcript: string): WindowNameState {
  const generated = source === "fork" && / \(Branch(?: \d+)?\)$/.test(title) && !parent.emitted.includes(title);
  return { ...parent, emitted: generated ? [...parent.emitted, title].slice(-MAX_EMITTED) : parent.emitted, transcript };
}

/** A state this young is kept though its transcript is missing: a fresh start's transcript appears after its first hook. */
const SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;

/** Boot: a conversation whose transcript is gone keeps no state (its window can never come back). */
export function sweepStates(profileDir: string, now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(windowNamesDir(profileDir));
  } catch {
    return;
  }
  for (const n of names) {
    const path = join(windowNamesDir(profileDir), n);
    if (n.includes(".tmp-")) {
      try {
        if (Date.now() - statSync(path).mtimeMs > 60_000) unlinkSync(path);
      } catch {}
      continue;
    }
    if (!n.endsWith(".json")) continue;
    const s = parse(path);
    if (!s || s === "newer" || !s.transcript) continue;
    try {
      if (now - statSync(path).mtimeMs < SWEEP_GRACE_MS) continue;
      statSync(s.transcript);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && !movedTranscript(s.transcript)) {
        try {
          unlinkSync(path);
        } catch {}
      }
    }
  }
}

/**
 * Claude Code moves a transcript to another project folder (EnterWorktree: the new worktree's); a window that closed
 * before its next prompt left the old path in its state. Same file name, any sibling folder under `projects/`.
 */
function movedTranscript(transcript: string): boolean {
  const projects = dirname(dirname(transcript));
  if (basename(projects) !== "projects") return false;
  try {
    return readdirSync(projects).some((d) => {
      try {
        return statSync(join(projects, d, basename(transcript))).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export type Decision = {
  /** The name to give the window now (the hook prints it); absent = leave it. */
  title?: string;
  /** The state to keep; absent = unchanged. */
  state?: WindowNameState;
};

/**
 * One hook op. `hookTitle`: the window's custom title as the hook saw it (null = none; undefined = the hook did not
 * say, e.g. dropped at the request cap: unknown is never "different"). `name`: the checkout's D7 name (null = nothing
 * to name it after). `adopt(t)`: only for a fresh fork (no parent known): may its carried title `t` count as ours?
 * Asked only while the conversation has no state.
 */
export function decide(i: {
  on: boolean;
  name: string | null;
  hookTitle: string | null | undefined;
  state: WindowNameState | null;
  transcript: string;
  adopt?: (title: string) => boolean;
}): Decision {
  if (!i.on || i.hookTitle === undefined) return {};
  const state: WindowNameState = i.state ?? { format: 0, emitted: [], manual: false, transcript: i.transcript };
  if (state.manual) return {};
  const transcript = i.transcript || state.transcript;
  let adopted: WindowNameState | undefined;
  if (typeof i.hookTitle === "string" && !state.emitted.includes(i.hookTitle)) {
    if (i.state !== null || !i.adopt?.(i.hookTitle)) return { state: { ...state, manual: true, transcript } };
    // A fresh fork's title, carried from a conversation that follows its checkout: ours here too.
    adopted = { ...state, emitted: [...state.emitted, i.hookTitle].slice(-MAX_EMITTED), transcript };
  }
  const base = adopted ?? state;
  if (!i.name || i.hookTitle === i.name) return adopted ? { state: adopted } : {};
  const emitted = [...base.emitted.filter((e) => e !== i.name), i.name].slice(-MAX_EMITTED);
  return { title: i.name, state: { ...base, emitted, transcript } };
}
