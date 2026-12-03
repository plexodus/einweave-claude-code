/**
 * The per-session control socket between this plugin's hooks and its MCP server
 * (RFC-027 D7): `<state>/ctl/c<claude-pid>.sock`, 0600. One NDJSON request and one
 * response per connection.
 *
 * Five operations, nothing else:
 * - `prompt` (UserPromptSubmit): `id` is the entry the prompt delivered, if any
 *   (`tags.ts`). The server confirms it ONLY if this process holds it pending,
 *   then answers with the missed notice, if any. Sent on every prompt, so its
 *   arrival also proves the hooks run.
 * - `stop` (Stop): the turn ended.
 * - `pending`: metadata of what this process holds pending (`status`, debugging).
 * - `session` (SessionStart): `id` is the conversation id Claude Code now runs. `/clear`
 *   and an interactive `/resume` change it WITHOUT restarting this server, which keeps
 *   the id it was spawned with; the server re-keys if it differs (RFC-028 B4). `source` is
 *   the hook's (startup | resume | clear | compact): only a `clear` declares that the new
 *   conversation replaces the old one (RFC-028 §11). An unknown source is dropped, never a
 *   refusal: a newer Claude Code adding one must not cost the re-key. The answer's `context`
 *   is the note the hook gives the conversation (after `/clear`, after a compaction), or null;
 *   it may take a few seconds (the new session's first `authenticated`).
 *
 * RFC-039 D6: `prompt`, `stop` and `session` also say what the hook knows about the window's conversation: `sid`
 * (its id; `session`'s is `id`), `transcript` (Claude Code's `transcript_path`) and `title` (the hook input's
 * `session_title`: a string, `null` = present and null; ABSENT = the input had no such field, which never means
 * "cleared"). A line over the cap drops `transcript` first, then `title` (fitCtlRequest), never the op.
 *
 * - `watch` (the einweave mod's relay, ui/ctl-watch.ts): the one op that keeps the connection
 *   open. The server writes the current UI snapshot (ui/ui-state.ts) at once and again on every
 *   change, one line each, until either side closes. It is not a hook: it never counts as one.
 *
 * Time is the server's clock at receipt, never the caller's.
 */
/**
 * RFC-039 D6: what a hook op knows about the window's conversation. `title` undefined = not in the hook input.
 * D7: `printsTitle` = this hook prints a `title` the reply carries as its `sessionTitle` (0.55+; a 0.54 hook sends
 * `sid` but prints none, so `sid` cannot be the proof).
 */
export type HookInfo = { sid?: string; transcript?: string; title?: string | null; printsTitle?: true };

export type CtlRequest =
  | ({ op: "prompt"; id: string | null } & HookInfo)
  | ({ op: "stop" } & HookInfo)
  | { op: "pending" }
  | ({ op: "session"; id: string; source?: SessionSource } & Omit<HookInfo, "sid">)
  | { op: "watch" };

export type CtlResponse =
  /** `context` is for the model; `display` (a part of it) is also shown to the person. */
  | { ok: true; op: "prompt"; confirmed: boolean; context: string | null; display: string | null; title?: string }
  | { ok: true; op: "stop" }
  | { ok: true; op: "pending"; entries: unknown[] }
  | { ok: true; op: "session"; rekeyed: boolean; context: string | null; title?: string }
  /** One per snapshot; `rev` grows by one per change. */
  | { ok: true; op: "watch"; rev: number; state: unknown }
  | { ok: false; error: string };

/** SessionStart's `source` values this build knows. */
export const SESSION_SOURCES = ["startup", "resume", "clear", "compact", "fork"] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

/** A request line is tiny; anything longer is not ours. */
export const MAX_REQUEST_BYTES = 1024;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The hook-info keys of a parsed request object: anything malformed is dropped, never a refusal. */
function hookInfo(o: Record<string, unknown>, withSid: boolean): HookInfo {
  const info: HookInfo = {};
  if (withSid && typeof o.sid === "string" && ID.test(o.sid)) info.sid = o.sid;
  if (typeof o.transcript === "string" && o.transcript.length > 0) info.transcript = o.transcript;
  if (o.title === null || typeof o.title === "string") info.title = o.title;
  if (o.printsTitle === true) info.printsTitle = true;
  return info;
}

/**
 * A hook's stdin payload → what it tells the server (RFC-039 D6): `session_id`, `transcript_path`, and
 * `session_title` only when the input HAS the field (null stays null; absent stays absent).
 */
export function hookInfoFrom(payload: Record<string, unknown>): HookInfo {
  const info: HookInfo = {};
  if (typeof payload.session_id === "string" && ID.test(payload.session_id)) info.sid = payload.session_id;
  if (typeof payload.transcript_path === "string" && payload.transcript_path) info.transcript = payload.transcript_path;
  if (payload.session_title === null || typeof payload.session_title === "string") info.title = payload.session_title;
  return info;
}

/** The line a hook sends: over the cap, `transcript` goes first, then `title` (absent ≠ null), the op itself stays. */
export function fitCtlRequest(req: CtlRequest): string {
  let line = JSON.stringify(req);
  if (line.length <= MAX_REQUEST_BYTES) return line;
  const { transcript: _t, ...noTranscript } = req as CtlRequest & HookInfo;
  line = JSON.stringify(noTranscript);
  if (line.length <= MAX_REQUEST_BYTES) return line;
  const { title: _ti, ...bare } = noTranscript;
  return JSON.stringify(bare);
}

export function parseCtlRequest(line: string): CtlRequest | null {
  if (line.length > MAX_REQUEST_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  switch (o.op) {
    case "prompt":
      if (o.id === null || o.id === undefined) return { op: "prompt", id: null, ...hookInfo(o, true) };
      return typeof o.id === "string" && ID.test(o.id) ? { op: "prompt", id: o.id, ...hookInfo(o, true) } : null;
    case "stop":
      return { op: "stop", ...hookInfo(o, true) };
    case "pending":
      return { op: "pending" };
    case "watch":
      return { op: "watch" };
    case "session": {
      if (typeof o.id !== "string" || !ID.test(o.id)) return null;
      const source = (SESSION_SOURCES as readonly unknown[]).includes(o.source) ? (o.source as SessionSource) : undefined;
      const { sid: _sid, ...info } = hookInfo(o, false);
      return source ? { op: "session", id: o.id, source, ...info } : { op: "session", id: o.id, ...info };
    }
    default:
      return null;
  }
}
