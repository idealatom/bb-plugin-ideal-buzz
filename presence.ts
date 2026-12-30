const RECENT_MS = 90_000;

/** One relay session. Only a change in the set of recent clients needs a UI refresh. */
export class RecentPeers {
  #members = new Set<string>();
  #until = new Map<string, number>();
  #timer?: NodeJS.Timeout;

  constructor(private readonly changed: () => void) {}

  setMembers(members: { pubkey: string }[]): void {
    this.#members = new Set(members.map(({ pubkey }) => pubkey));
    for (const key of this.#until.keys())
      if (!this.#members.has(key)) this.#until.delete(key);
    // The member list change already refreshes the UI.
    this.#schedule();
  }

  heard(pubkey: string, sentAt: number): void {
    const now = Date.now();
    const until = sentAt + RECENT_MS;
    if (!this.#members.has(pubkey) || sentAt > now || until <= now) return;
    const previous = this.#until.get(pubkey);
    if (previous !== undefined && previous >= until) return;
    this.#until.set(pubkey, until);
    this.#schedule();
    // A read after sleep may already have omitted a peer before the timer ran.
    if (previous === undefined || previous <= now) this.changed();
  }

  keys(): string[] {
    const now = Date.now();
    return [...this.#until].filter(([, until]) => until > now).map(([key]) => key);
  }

  /** A single timeout for the next expiry, even with many peers. */
  #schedule(): void {
    clearTimeout(this.#timer);
    if (!this.#until.size) return;
    const first = Math.min(...this.#until.values());
    this.#timer = setTimeout(() => {
      const now = Date.now();
      const size = this.#until.size;
      for (const [key, until] of this.#until)
        if (until <= now) this.#until.delete(key);
      this.#schedule();
      if (size !== this.#until.size) this.changed();
    }, first - Date.now());
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#members.clear();
    this.#until.clear();
  }
}
