/**
 * RFC-032 D8 (0.57.0): what a `change` moves in this window, and the one note that losing a channel gets.
 *
 * The server tells an agent's session about:
 *   - its own access: its `channel_members` rows, and the `channel` rows of the channels it is in;
 *   - its own agent rows, and those of the agents it manages;
 *   - the workspace markers.
 *
 * This window caches three things a change can move:
 *   - the channel names. These are for display only: a typed name resolves on the server.
 *   - the workspace (`myWorkspace`). `workspace_settings` moves its item prefix. No path here reads the prefix
 *     today (a typed key is resolved by the server); the cache is kept true anyway.
 *   - agent names: its own, and the receipt names.
 * A `resync` moves all three.
 */
import type { SessionStatus } from "./vendor/einweave-agent-sdk/index.js";
import { stripControlChars } from "./control-chars";

export type Change = Extract<SessionStatus, { kind: "change" }>["change"];

export interface ChangeMoves {
  /** The channel-name map: a channel this agent is in was renamed, created, joined, left or deleted. */
  channels: boolean;
  /** The workspace cache (`myWorkspace`): `workspace_settings` moves its item prefix. */
  workspace: boolean;
  /** An agent's name: this agent's own (`entityId === agentId`), or an agent it manages (a receipt names it). */
  agent: string | null;
}

export function changeMoves(c: Change): ChangeMoves {
  return {
    channels: c.entity === "channel" || c.entity === "channel_members",
    workspace: c.entity === "workspace_settings",
    agent: c.entity === "agent" ? c.entityId : null,
  };
}

/** RFC-032 D6/D8: whether this change is one the model is told of -- see `lossNote`. */
export function tellsLoss(c: Change, agentId: string): boolean {
  if (c.entity !== "channel" || c.op !== "delete" || !c.reason || c.reason === "left") return false;
  return !(c.by && c.by.principalId === agentId);
}

/**
 * RFC-032 D6/D8: the note to the model when this agent lost a channel (`tellsLoss`: a `channel` delete WITH a reason,
 * not `left`, not the agent's own act). `name`: the channel as this window knew it before the change; the frame's
 * `hint.name` (the server's, read before the write) comes first. `readable`: whether the SERVER still lets the agent
 * read it now (a public channel) -- unknown says nothing about reading.
 */
export function lossNote(c: Change, ctx: { agentId: string; name?: string; readable?: boolean }): string | null {
  if (!tellsLoss(c, ctx.agentId)) return null;
  // One line: a name with a newline must not start a line of its own in the note.
  const clean = (s: string) => stripControlChars(s).replace(/\s+/g, " ").trim();
  const name = clean(c.hint?.name ?? ctx.name ?? "");
  const channel = name ? `#${name}` : `channel ${c.entityId}`;
  const by = c.by ? (c.by.manager ? `${clean(c.by.name)} (managed by ${clean(c.by.manager.name)})` : clean(c.by.name)) : null;
  switch (c.reason) {
    case "removed":
      if (ctx.readable === true)
        return `einweave: ${by ? `${by} removed you` : "You were removed"} as a member of ${channel}. Its messages no longer reach you. It is public, so read_messages still reads it.`;
      if (ctx.readable === false) return `einweave: ${by ? `${by} removed you` : "You were removed"} from ${channel}. You can no longer read or post there.`;
      return `einweave: ${by ? `${by} removed you` : "You were removed"} from ${channel}. Its messages no longer reach you.`;
    case "made_private":
      return `einweave: ${channel} was made private${by ? ` by ${by}` : ""}. You can no longer read or post there.`;
    default:
      return `einweave: you no longer have access to ${channel}${by ? ` (${by})` : ""}.`;
  }
}

/**
 * Whether this window takes a status from a Session. Its current Session: all of them. A Session being replaced:
 * only a `change` / `resync` about the same agent. It may still take a change after its successor has started: the
 * SDK stores the cursor (the grant's) once a status is taken. A successor that authenticates after that resumes past
 * the change, so dropping it here would lose it.
 */
export function takesStatus(kind: SessionStatus["kind"], from: { current: boolean; sameAgent: boolean }): boolean {
  return from.current || ((kind === "change" || kind === "resync") && from.sameAgent);
}

/**
 * An at-least-once reload (RFC-032 rev 8, review M3). A `mark` is cleared only by a load that STARTED after it and
 * succeeded: a load already running when a change arrives read the state from before the change. A failed load is
 * retried with backoff while `canTry()` holds. When it stops holding (signed out, socket down), the run ends still
 * marked, and `resume()` restarts it. `fresh(waitMs)` resolves once every mark made before the call is cleared, or
 * after `waitMs`. It never fails: what it guards is display.
 */
export class Reloader {
  private marked = 0;
  private cleared = 0;
  private running: Promise<void> | null = null;
  private waiters: { gen: number; done: () => void }[] = [];

  constructor(
    private readonly load: () => Promise<boolean>,
    private readonly opts: { canTry?: () => boolean; minDelayMs?: number; maxDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {}
  ) {}

  get dirty(): boolean {
    return this.cleared < this.marked;
  }

  /** A load is running now (not backing off, not stopped): what `fresh` is worth waiting for. */
  get loading(): boolean {
    return this.inLoad;
  }
  private inLoad = false;

  mark(): void {
    this.marked++;
    this.resume();
  }

  /** Restart a run that stopped while marked (`canTry` was false). */
  resume(): void {
    if (this.running || !this.dirty || !this.canTry()) return;
    const run = this.run();
    this.running = run;
    void run.finally(() => {
      if (this.running === run) this.running = null;
      // `canTry` may have come back while the run was ending: a resume() then found it still running.
      this.resume();
    });
  }

  private canTry(): boolean {
    return this.opts.canTry?.() ?? true;
  }

  fresh(waitMs: number): Promise<void> {
    if (!this.dirty) return Promise.resolve();
    const gen = this.marked;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve();
      };
      const waiter = { gen, done };
      const timer = setTimeout(done, waitMs);
      this.waiters.push(waiter);
    });
  }

  private async run(): Promise<void> {
    const min = this.opts.minDelayMs ?? 1_000;
    const max = this.opts.maxDelayMs ?? 60_000;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let attempt = 0;
    while (this.dirty && this.canTry()) {
      const gen = this.marked;
      this.inLoad = true;
      const ok = await this.load().catch(() => false);
      this.inLoad = false;
      if (ok) {
        this.cleared = Math.max(this.cleared, gen);
        attempt = 0;
        this.settle();
        continue;
      }
      await sleep(Math.min(max, min * 2 ** attempt++));
    }
  }

  private settle(): void {
    const keep: typeof this.waiters = [];
    for (const w of this.waiters) {
      if (w.gen <= this.cleared) w.done();
      else keep.push(w);
    }
    this.waiters = keep;
  }
}
