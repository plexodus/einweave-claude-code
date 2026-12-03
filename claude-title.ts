/**
 * RFC-039 D6 — the ONE reader of Claude Code's window name from a conversation's transcript.
 *
 * Claude Code appends the name as its own records (measured, 2.1.335):
 *   {"type":"custom-title","customTitle":"…"}  — /rename (bare /rename generates one), a hook-set title
 *   {"type":"ai-title","aiTitle":"…"}          — the generated title
 * The window shows the last custom title, else the last generated one; so does einweave.
 *
 * Transcripts reach hundreds of MB and carry lines of several MB (measured: all 40 largest local ones have lines
 * over 64 KiB, the largest 11 MB). So: read only what was appended since the last read (a byte offset); read in
 * fixed chunks; never buffer a line longer than `maxLine` (a title record is tiny), dropping it to its newline
 * even across reads; a partial last line waits for its newline; a file that shrank is read again from the start.
 *
 * `read()` never throws. An I/O error (no file yet, removed, unreadable) is `ok: false` with the titles last known:
 * a caller must never take an error for "no title" and clear the name.
 */
import { open as fsOpen, type FileHandle } from "node:fs/promises";

export type TranscriptTitles = {
  /** false: this read failed (I/O); the titles are the last known ones. */
  ok: boolean;
  custom: string | null;
  ai: string | null;
  /** This read consumed the file to its end (no partial line left). */
  atEof: boolean;
};

export type TitleReaderOptions = {
  /** Bytes per read call (default 64 KiB). */
  chunk?: number;
  /** A line longer than this is skipped unread (default 64 KiB). */
  maxLine?: number;
  /** How the file is opened (RFC-039 A4 passes the checked open). */
  open?: (path: string) => Promise<FileHandle>;
};

const NL = 0x0a;
const MARKERS = [Buffer.from('"custom-title"'), Buffer.from('"ai-title"')];

export class TitleReader {
  /** Start of the first line not yet consumed. */
  private offset = 0;
  private custom: string | null = null;
  private ai: string | null = null;
  /** Inside an over-long line: drop bytes up to its newline (persists across reads). */
  private skipping = false;
  private readonly chunk: number;
  private readonly maxLine: number;
  private readonly openFile: (path: string) => Promise<FileHandle>;
  private tail: Promise<unknown> = Promise.resolve();
  /** For tests: JSON.parse calls, and the most bytes a line ever held. */
  readonly stats = { parses: 0, peakCarry: 0 };

  constructor(
    readonly path: string,
    opts: TitleReaderOptions = {}
  ) {
    this.chunk = opts.chunk ?? 64 * 1024;
    this.maxLine = opts.maxLine ?? 64 * 1024;
    this.openFile = opts.open ?? ((p) => fsOpen(p, "r"));
  }

  /** Reads from the offset to the end of the file. Calls are serialized. */
  read(): Promise<TranscriptTitles> {
    const next = this.tail.then(() => this.readOnce());
    this.tail = next.catch(() => {});
    return next;
  }

  private snapshot(ok: boolean, atEof: boolean): TranscriptTitles {
    return { ok, custom: this.custom, ai: this.ai, atEof };
  }

  private async readOnce(): Promise<TranscriptTitles> {
    let fh: FileHandle | null = null;
    try {
      fh = await this.openFile(this.path);
      const { size } = await fh.stat();
      if (size < this.offset) {
        this.offset = 0;
        this.custom = null;
        this.ai = null;
        this.skipping = false;
      }
      const buf = Buffer.allocUnsafe(this.chunk);
      let pos = this.offset;
      let carry: Buffer[] = [];
      let carryLen = 0;
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(this.chunk, size - pos), pos);
        if (bytesRead === 0) break;
        const view = buf.subarray(0, bytesRead);
        let i = 0;
        while (i < bytesRead) {
          const nl = view.indexOf(NL, i);
          const end = nl === -1 ? bytesRead : nl;
          if (!this.skipping) {
            if (carryLen + (end - i) > this.maxLine) {
              this.skipping = true;
              carry = [];
              carryLen = 0;
            } else {
              carry.push(Buffer.from(view.subarray(i, end)));
              carryLen += end - i;
              if (carryLen > this.stats.peakCarry) this.stats.peakCarry = carryLen;
            }
          }
          if (nl === -1) break;
          if (!this.skipping) this.line(Buffer.concat(carry, carryLen));
          this.skipping = false;
          carry = [];
          carryLen = 0;
          this.offset = pos + nl + 1;
          i = nl + 1;
        }
        pos += bytesRead;
      }
      // Bytes of an over-long line are consumed; a partial line waits at `offset` for its newline.
      if (this.skipping) this.offset = pos;
      return this.snapshot(true, this.offset === size);
    } catch {
      return this.snapshot(false, false);
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  private line(line: Buffer): void {
    if (!MARKERS.some((m) => line.includes(m))) return;
    let rec: unknown;
    try {
      this.stats.parses++;
      rec = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    if (!rec || typeof rec !== "object") return;
    const r = rec as { type?: unknown; customTitle?: unknown; aiTitle?: unknown };
    if (r.type === "custom-title" && typeof r.customTitle === "string" && r.customTitle.trim()) this.custom = r.customTitle;
    else if (r.type === "ai-title" && typeof r.aiTitle === "string" && r.aiTitle.trim()) this.ai = r.aiTitle;
  }
}
