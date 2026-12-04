/**
 * RFC-039 D7: tells the plugin's server the window's root (`POST /root`, the mod server) — `$.session.root()`, which
 * `/cd`, a host's directory change and a worktree move change, and a shell `cd` does not.
 *
 * - A root goes once per server process: the acked value is `{boot, path}`, so a restarted server (another
 *   snapshot `boot`) hears it again (`resync`).
 * - ONE post in flight: a hung server holds a fetch for long; a later trigger only updates the wanted root, which
 *   rides the next post. A failed post keeps the root wanted; the next trigger tries again.
 */
export type RootPost = (path: string) => Promise<{ ok: boolean; boot: string | null }>

export class RootSender {
  private acked: { boot: string | null; path: string } | null = null
  private wanted: string | null = null
  private inFlight: Promise<void> | null = null

  constructor(private readonly post: RootPost) {}

  /** The window's root now: posted unless the server has it already. Resolves when it was posted (or failed). */
  send(path: string): Promise<void> {
    this.wanted = path
    return this.kick()
  }

  /** A snapshot landed from server process `boot`: another process has not heard the root. */
  resync(boot: string | null): Promise<void> {
    if (this.acked && this.acked.boot !== boot) this.acked = null
    return this.kick()
  }

  /** What the server has (for a test). */
  get sent(): string | null {
    return this.acked?.path ?? null
  }

  private kick(): Promise<void> {
    if (this.inFlight) return this.inFlight
    if (this.wanted === null || this.acked?.path === this.wanted) return Promise.resolve()
    this.inFlight = (async () => {
      try {
        while (this.wanted !== null && this.acked?.path !== this.wanted) {
          const path = this.wanted
          const r = await this.post(path).catch(() => ({ ok: false, boot: null }))
          if (!r.ok) return
          this.acked = { boot: r.boot, path }
        }
      } finally {
        this.inFlight = null
      }
    })()
    return this.inFlight
  }
}
