/**
 * The read path's cache of immutable table objects, shared by every lookup of one store (on
 * Workers: every request of an isolate). Iceberg never rewrites an object in place: a manifest
 * list, a manifest, a data file and a deletion vector are new objects with new paths, so an entry
 * keyed by path is never stale. What changes, the table's head, is loaded from the catalog for
 * every lookup and never cached here, so a read still sees each commit (a new batch, a deletion
 * vector) as soon as the catalog does.
 *
 * Bounded by bytes (least recently used first out) and by age: an entry older than `ttlMs` is
 * dropped, which also bounds how long the bytes of a data file an erasure rewrote stay in memory.
 * Concurrent misses of one key share one load; a failed load is not kept. Workers-safe.
 */

export interface ReadCacheOptions {
  /** Upper bound of the bytes the entries hold. */
  maxBytes: number;
  /** Age after which an entry is loaded again. */
  ttlMs: number;
  now?: () => number;
}

/** A loaded value and the bytes it holds; `bytes` is read again on eviction (a buffer grows). */
export interface Cached<T> {
  value: T;
  bytes: () => number;
}

interface Entry {
  loaded: Promise<Cached<unknown>>;
  settled?: Cached<unknown>;
  expires: number;
}

export class ReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  constructor(private readonly options: ReadCacheOptions) {
    this.now = options.now ?? Date.now;
  }

  async get<T>(key: string, load: () => Promise<Cached<T>>): Promise<T> {
    const now = this.now();
    const found = this.entries.get(key);
    if (found && found.expires > now) {
      // Most recently used last, so eviction takes from the front.
      this.entries.delete(key);
      this.entries.set(key, found);
      return (await found.loaded).value as T;
    }
    if (found) this.entries.delete(key);
    const entry: Entry = {
      loaded: load(),
      expires: now + this.options.ttlMs,
    };
    this.entries.set(key, entry);
    try {
      const cached = await entry.loaded;
      entry.settled = cached;
      this.evict();
      return cached.value as T;
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }

  /** Bytes the settled entries hold now. */
  bytes(): number {
    let total = 0;
    for (const entry of this.entries.values())
      total += entry.settled?.bytes() ?? 0;
    return total;
  }

  /** Drop expired entries, then the least recently used until the bytes fit. */
  evict(): void {
    const now = this.now();
    for (const [key, entry] of this.entries)
      if (entry.expires <= now) this.entries.delete(key);
    let total = this.bytes();
    for (const [key, entry] of this.entries) {
      if (total <= this.options.maxBytes) break;
      if (!entry.settled) continue;
      total -= entry.settled.bytes();
      this.entries.delete(key);
    }
  }
}
