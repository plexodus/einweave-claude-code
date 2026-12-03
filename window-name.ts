/**
 * RFC-039 D7: name the WINDOW after its checkout (when the agent's "name the window after its checkout" is on), and
 * stop for good once a person names it.
 *
 * Claude Code takes a window name only from a hook's output (`hookSpecificOutput.sessionTitle`, UserPromptSubmit and
 * SessionStart; no host API renames a session, measured on 2.1.336), so a decision is made per hook op, here, and the
 * hook prints it. The window's title as the hook saw it (`session_title`: Claude Code's CUSTOM title only, never the
 * generated one) tells us what the window is called now.
 *
 * Which titles are OURS: every name this profile's windows emitted (`emitted`, per conversation, on disk). A window
 * whose custom title is none of them was named by a person (`/rename`, `claude -n`, another hook): `manual`, and
 * nothing is emitted for that conversation again until `/einweave:window-name auto`. A conversation that carries a
 * title over (`/clear`, `/branch`, `--fork-session`, `--resume`) is judged by the same rule, so no parent id is
 * needed (a fork's hook input names none, measured).
 *
 * State `<profile>/window-names/<conversation>.json`, 0600, written atomically; a file of a newer format is never
 * rewritten. Swept when its transcript is gone.
 */
import { mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/** Every name this profile's windows emitted: a carried-over title is ours if any of them emitted it. */
export function emittedAnywhere(profileDir: string, title: string): boolean {
  let names: string[];
  try {
    names = readdirSync(windowNamesDir(profileDir));
  } catch {
    return false;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const s = parse(join(windowNamesDir(profileDir), n));
    if (s && s !== "newer" && s.emitted.includes(title)) return true;
  }
  return false;
}

/** Boot: a conversation whose transcript is gone keeps no state (its window can never come back). */
export function sweepStates(profileDir: string): void {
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
      statSync(s.transcript);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          unlinkSync(path);
        } catch {}
      }
    }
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
 * say, e.g. dropped at the request cap: unknown is never "different"). `ours(t)`: some conversation of this profile
 * emitted `t`. `name`: the checkout's D7 name (null = nothing to name it after).
 */
export function decide(i: {
  on: boolean;
  name: string | null;
  hookTitle: string | null | undefined;
  state: WindowNameState | null;
  transcript: string;
  ours: (title: string) => boolean;
}): Decision {
  if (!i.on || i.hookTitle === undefined) return {};
  const state: WindowNameState = i.state ?? { format: 0, emitted: [], manual: false, transcript: i.transcript };
  if (state.manual) return {};
  const transcript = i.transcript || state.transcript;
  let adopted: WindowNameState | undefined;
  if (typeof i.hookTitle === "string" && !state.emitted.includes(i.hookTitle)) {
    if (!i.ours(i.hookTitle)) return { state: { ...state, manual: true, transcript } };
    // Carried over from a conversation that emitted it (/clear, a fork): ours here too.
    adopted = { ...state, emitted: [...state.emitted, i.hookTitle].slice(-MAX_EMITTED), transcript };
  }
  const base = adopted ?? state;
  if (!i.name || i.hookTitle === i.name) return adopted ? { state: adopted } : {};
  const emitted = [...base.emitted.filter((e) => e !== i.name), i.name].slice(-MAX_EMITTED);
  return { title: i.name, state: { ...base, emitted, transcript } };
}
