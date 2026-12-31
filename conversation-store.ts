/**
 * What a person chose for ONE conversation: on einweave or not (`connect` / `disconnect`), the kind they named, the
 * scope they set. `<profile>/conversations/<session key>/<choice>.json`.
 *
 * - The CHOICE is kept, never a mark that one was made: a window declares it again at every start, so it holds when the
 *   server no longer knows the session (a new sign-in, a grant past its retention). Without it the server's own
 *   starting scope is `all`.
 * - The files are the one source: read when a choice is used, not copied at start. Two processes may run one
 *   conversation (a second window standing by); whichever connects declares what the person chose last, in either.
 * - One file per choice, so two processes writing at once never lose each other's.
 * - Kept as long as the conversation can come back (`sweepConversations`): while a running window has it, and while
 *   Claude Code still has its transcript. How long the window was closed says nothing.
 * - Each carries `format` (format-guard.ts): a newer plugin's file is neither read as ours, rewritten nor swept.
 */
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOver } from "./delivery/transcript-path";
import { readVersioned } from "./format-guard";
import { asScope, holdsIn, type StoredScope } from "./scope-default";

const FORMAT = 0;
export type ConnectKind = "gateway" | "session";

export type Choices = {
  connect?: boolean;
  kind?: ConnectKind;
  scope?: StoredScope;
  /** Claude Code's transcript of this conversation; absent when the key is not a conversation's (EINWEAVE_SESSION_KEY, no hook). */
  transcript?: string;
};
type Choice = keyof Choices;
const CHOICES: readonly Choice[] = ["connect", "kind", "scope", "transcript"];

export const conversationsDir = (dir: string) => join(dir, "conversations");
/** `key` is a session key ([A-Za-z0-9_-]): a safe name. */
export const conversationDir = (dir: string, key: string) => join(conversationsDir(dir), key);
const fileOf = (dir: string, key: string, choice: Choice) => join(conversationDir(dir, key), `${choice}.json`);

/**
 * What was chosen; `{}` = nothing (no file, one we cannot read, or a newer plugin's). `workspace`: the one this profile
 * is signed in to now; channels chosen in another are no choice here (scope-default.ts `holdsIn`).
 */
export function readChoices(dir: string, key: string, workspace: string | null = null): Choices {
  const read = (choice: Choice) => {
    const f = readVersioned<{ value?: unknown; workspace?: unknown }>(fileOf(dir, key, choice), FORMAT);
    return f.kind === "ok" ? f.data : {};
  };
  const connect = read("connect").value;
  const kind = read("kind").value;
  const transcript = read("transcript").value;
  const s = read("scope");
  const scope = asScope(s.value as Parameters<typeof asScope>[0]);
  return {
    ...(typeof connect === "boolean" ? { connect } : {}),
    ...(kind === "gateway" || kind === "session" ? { kind } : {}),
    ...(scope && holdsIn(scope, s.workspace, workspace) ? { scope } : {}),
    ...(typeof transcript === "string" && transcript ? { transcript } : {}),
  };
}

/** Keep these; the others stay as they are. Best effort: a disk problem must never cost the person their connection. */
export function writeChoices(dir: string, key: string, choices: Choices, workspace: string | null = null): void {
  for (const choice of CHOICES) {
    const value = choices[choice];
    const path = fileOf(dir, key, choice);
    if (value === undefined || readVersioned(path, FORMAT).kind === "newer") continue;
    const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      mkdirSync(conversationDir(dir, key), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ format: FORMAT, value, ...(choice === "scope" && workspace ? { workspace } : {}) }) + "\n", { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
}

/** The window is in use: its choices are as young as that, and know their transcript. Nothing chosen: nothing kept. */
export function touchChoices(dir: string, key: string, transcript?: string): void {
  try {
    const now = new Date();
    utimesSync(conversationDir(dir, key), now, now);
  } catch {
    return;
  }
  if (transcript && readChoices(dir, key).transcript !== transcript) writeChoices(dir, key, { transcript });
}

/** Boot: forget the choices of conversations that are over. `running`: does a window on this machine have `key`? */
export function sweepConversations(dir: string, running: (key: string) => boolean, now = Date.now()): void {
  let keys: string[];
  try {
    keys = readdirSync(conversationsDir(dir));
  } catch {
    return;
  }
  for (const key of keys) {
    const path = conversationDir(dir, key);
    try {
      if (!isOver(readChoices(dir, key).transcript, now - statSync(path).mtimeMs)) continue;
      if (readdirSync(path).some((f) => readVersioned(join(path, f), FORMAT).kind === "newer") || running(key)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {}
  }
}

/** Plugin <= 0.65.0 kept these in `<state>/.connect-{state,kind,scope}-<key>`: read by no one now (a running old window keeps its own young). */
export function removeOldChoices(stateDir: string, now = Date.now()): void {
  try {
    for (const f of readdirSync(stateDir)) {
      if (!/^\.connect-(state|kind|scope)-/.test(f)) continue;
      try {
        if (now - statSync(join(stateDir, f)).mtimeMs > 24 * 60 * 60 * 1000) unlinkSync(join(stateDir, f));
      } catch {}
    }
  } catch {}
}
