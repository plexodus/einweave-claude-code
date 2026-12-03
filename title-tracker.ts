/**
 * RFC-039 D6 — follows this window's name and hands it to the Session (`setTitle`), which sends it only while the
 * agent's `nameFollowsRuntime` is on (the SDK's gate; it also dedupes per socket).
 *
 * The name lives in the conversation's transcript (claude-title.ts reads it). When to read:
 * - `fs.watch` on the transcript, THROTTLED, not debounced: the first event schedules ONE read `throttleMs` later and
 *   events until then join it. A resetting debounce never reads while Claude Code streams a long turn (measured).
 * - every hook op (`poke`) and a `tickMs` timer: attach the watch once the file exists (a fresh conversation's
 *   transcript appears later than the first hook), and `stat` (size, mtime) to backstop a dropped watch event. With
 *   no path known, the tick asks `lookup` (the mapping file) again.
 *
 * The hook's own value (`session_title`, UserPromptSubmit / SessionStart) is authoritative when present: it is
 * compared with the reader's custom title only after a read that started AFTER it reached the end of the file (a
 * `/rename` just before the prompt is then already read), and a mismatch means Claude Code's format moved: `drift()`
 * once per conversation, and the hook's value is sent until the reader's custom title changes.
 *
 * Off (`enable(false)`) reads nothing and watches nothing. Nothing is sent before a read has reached the end of the
 * file, and a failed read sends nothing: an I/O error is never "the window has no name".
 */
import { watch as fsWatch } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { TitleReader, type TranscriptTitles } from "./claude-title";
import type { TitleSource } from "./vendor/einweave-agent-sdk/core/index.js";

export type TitleReaderLike = { read(): Promise<TranscriptTitles> };
type Closable = { close(): void };

export type TitleTrackerDeps = {
  setTitle(title: string | null, source: TitleSource): void;
  drift(): void;
  /** The transcript path when none is attached (the mapping file); asked on `poke` and on the tick. */
  lookup?: () => string | null;
  reader?: (path: string) => TitleReaderLike;
  /** Watches `path`; `onChange` per event, `onGone` when the watch ended (re-attached on the next poke or tick). */
  watch?: (path: string, onChange: () => void, onGone: () => void) => Closable;
  stat?: (path: string) => Promise<{ size: number; mtimeMs: number } | null>;
  throttleMs?: number;
  tickMs?: number;
};

type Value = { title: string | null; source: TitleSource };

function defaultWatch(path: string, onChange: () => void, onGone: () => void): Closable {
  const w = fsWatch(path, { persistent: false }, (event) => {
    onChange();
    if (event === "rename") onGone(); // replaced or removed: watch the path again later
  });
  w.on("error", onGone);
  return w;
}

const defaultStat = async (path: string) => {
  try {
    const s = await fsStat(path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
};

export class TitleTracker {
  private path: string | null = null;
  private reader: TitleReaderLike | null = null;
  private on = false;
  private watcher: Closable | null = null;
  private throttle: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private again = false;
  /** Bumped by attach/enable: a read that was in flight for an older reader is discarded. */
  private gen = 0;
  private seenEof = false;
  private value: Value | undefined;
  /** A hook value waiting for a read that reaches the end of the file. */
  private hookPending: string | null | undefined;
  /** After a drift: the hook's value, kept until the reader's custom title moves off `readerCustom`. */
  private override: { title: string | null; readerCustom: string | null } | null = null;
  private drifted = false;
  private lastStat = "";
  private readonly throttleMs: number;
  private readonly tickMs: number;

  constructor(private readonly deps: TitleTrackerDeps) {
    this.throttleMs = deps.throttleMs ?? 250;
    this.tickMs = deps.tickMs ?? 15_000;
  }

  /** On: the window's name is being read (status). */
  get reading(): boolean {
    return this.on;
  }

  /** The conversation's transcript (a new conversation = a new path); null = none known. */
  attach(path: string | null): void {
    if (path === this.path) return;
    this.path = path;
    this.reset();
    if (this.on && path) this.start();
  }

  /** The agent's live `nameFollowsRuntime`. */
  enable(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.reset();
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    if (!on) return;
    this.tick = setInterval(() => void this.onTick(), this.tickMs);
    (this.tick as { unref?: () => void }).unref?.();
    if (this.path) this.start();
    else this.poke(); // no path known yet: ask the mapping now, not at the first tick
  }

  /** A hook op's `session_title`: a string or null = the field was there; undefined = the input had none. */
  hookTitle(title: string | null | undefined): void {
    if (title !== undefined && this.on) this.hookPending = title;
    this.poke();
  }

  /** A hook op ran: attach if the file is there now, and read what was appended. */
  poke(): void {
    if (!this.on) return;
    if (!this.path) {
      const p = this.deps.lookup?.() ?? null;
      if (p) return this.attach(p);
      return;
    }
    this.ensureWatch();
    this.schedule();
  }

  /** A new Session object: its title is unset until told, so the current value goes again. */
  replay(): void {
    if (this.on && this.value) this.deps.setTitle(this.value.title, this.value.source);
  }

  private reset(): void {
    this.gen++;
    this.unwatch();
    if (this.throttle) clearTimeout(this.throttle);
    this.throttle = null;
    this.reader = null;
    this.seenEof = false;
    this.value = undefined;
    this.hookPending = undefined;
    this.override = null;
    this.drifted = false;
    this.lastStat = "";
  }

  private start(): void {
    this.reader = (this.deps.reader ?? ((p) => new TitleReader(p)))(this.path!);
    this.ensureWatch();
    this.schedule();
  }

  private ensureWatch(): void {
    if (this.watcher || !this.path || !this.on) return;
    const gen = this.gen;
    try {
      this.watcher = (this.deps.watch ?? defaultWatch)(
        this.path,
        () => {
          if (gen === this.gen) this.schedule();
        },
        () => {
          if (gen === this.gen) this.unwatch();
        }
      );
    } catch {
      this.watcher = null; // not there yet: the next poke or tick tries again
    }
  }

  private unwatch(): void {
    try {
      this.watcher?.close();
    } catch {}
    this.watcher = null;
  }

  private async onTick(): Promise<void> {
    if (!this.on) return;
    if (!this.path) return this.poke();
    this.ensureWatch();
    const gen = this.gen;
    const s = await (this.deps.stat ?? defaultStat)(this.path);
    if (!s || gen !== this.gen) return;
    const key = `${s.size}:${s.mtimeMs}`;
    if (key === this.lastStat) return;
    this.lastStat = key;
    this.schedule();
  }

  private schedule(): void {
    if (!this.on || !this.reader || this.throttle) return;
    this.throttle = setTimeout(() => {
      this.throttle = null;
      void this.run();
    }, this.throttleMs);
  }

  private async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    const reader = this.reader;
    if (!reader) return;
    const gen = this.gen;
    // A hook value is compared only against a read that started after it arrived.
    const hook = this.hookPending;
    this.running = true;
    let res: TranscriptTitles;
    try {
      res = await reader.read();
    } finally {
      this.running = false;
    }
    if (gen === this.gen) this.handle(res, hook);
    if (this.again) {
      this.again = false;
      this.schedule();
    }
  }

  private handle(res: TranscriptTitles, hook: string | null | undefined): void {
    if (!res.ok) return;
    if (res.atEof) this.seenEof = true;
    if (this.override && res.custom !== this.override.readerCustom) this.override = null;
    if (hook !== undefined && res.atEof && this.hookPending === hook) {
      this.hookPending = undefined;
      if (hook !== res.custom) {
        if (!this.drifted) {
          this.drifted = true;
          this.deps.drift();
        }
        this.override = { title: hook, readerCustom: res.custom };
      }
    }
    if (!this.seenEof) return;
    const custom = this.override ? this.override.title : res.custom;
    const next: Value = custom
      ? { title: custom, source: this.override ? "hook" : "transcript_custom" }
      : res.ai
        ? { title: res.ai, source: "transcript_ai" }
        : { title: null, source: "transcript_custom" };
    if (this.value && this.value.title === next.title && this.value.source === next.source) return;
    this.value = next;
    this.deps.setTitle(next.title, next.source);
  }
}
