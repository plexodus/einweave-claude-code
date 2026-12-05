/**
 * RFC-028 D6 / RFC-039: a session's settings belong to the server. Its MANUAL name (what a person
 * typed; RFC-039 D1) is stored on the grant (`agent_grants.manual_name`): an auth frame that carries
 * `sessionInfo.manualName` replaces it, one that omits it keeps it, and `authenticated` reports it as
 * `name` with `nameSource: "manual"`. So a client sends the manual name only as a CHANGE and adopts
 * what the server stored on every auth -- a window taking a session back never undoes a rename made
 * in another.
 *
 * Pure: server.ts reads `forFrame()` as each auth frame is built, calls `adopt()` on each
 * `authenticated` and `seen()` on each `name` status. A change counts as delivered only once a frame
 * CARRIED it and the server answered that frame; a change made while a frame was in flight rides the
 * next one.
 */
export type ManualNameSetting = ReturnType<typeof createManualNameSetting>;

/** What the server says this session is named, and from where (`manual` | `runtime` | `derived`). */
export interface NameSaid {
  name?: string | null;
  nameSource?: string | null;
}

/** The manual name in what the server said: its `name` when a person set it, else none (""). */
const manualOf = (s: NameSaid): string => (s.nameSource === "manual" ? (s.name ?? "").trim() : "");

/** `initial` is a change made at launch (EINWEAVE_SESSION_NAME): it rides the first frame. */
export function createManualNameSetting(initial = "") {
  /** The server's copy; "" = none (the name follows the window or is derived). */
  let stored = "";
  /** A change made here the server has not answered yet. */
  let pending: string | undefined = initial || undefined;
  /** What the last frame carried. */
  let sent: string | undefined;

  return {
    /** The manual name this session goes by ("" = none). */
    current: (): string => pending ?? stored,

    /** What the next auth frame's `sessionInfo.manualName` carries; undefined = keep the stored one. */
    forFrame(): string | undefined {
      sent = pending;
      return pending;
    },

    /** An `authenticated` answered: its `name` is the manual name when `nameSource` is `manual`. */
    adopt(said: NameSaid): void {
      if (pending !== undefined && pending === sent) pending = undefined;
      sent = undefined;
      stored = manualOf(said);
    },

    /** A `name` status: the name changed while connected (a rename here, in another window or on the web). */
    seen(said: NameSaid): void {
      stored = manualOf(said);
    },

    /** A change made while no rename can reach the server (not authenticated). "" is ignored: a frame cannot clear. */
    change(name: string): void {
      if (name) pending = name;
    },

    /** The name route stored `name` ("" = cleared): it is the server's copy now. */
    applied(name: string): void {
      stored = name;
      pending = undefined;
      sent = undefined;
    },
  };
}
