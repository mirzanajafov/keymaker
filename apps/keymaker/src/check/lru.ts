interface Entry<V> {
  readonly key: string
  readonly value: V
  readonly weight: number
  newer: Entry<V> | undefined
  older: Entry<V> | undefined
}

export class Lru<V> {
  private readonly entries = new Map<string, Entry<V>>()
  private newest: Entry<V> | undefined
  private oldest: Entry<V> | undefined
  private total = 0

  constructor(
    private readonly capacity: number,
    private readonly weigh: (value: V) => number = () => 1,
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.unlink(entry)
    this.pushNewest(entry)
    return entry.value
  }

  set(key: string, value: V): void {
    const previous = this.entries.get(key)
    if (previous) this.remove(previous)
    const entry: Entry<V> = { key, value, weight: this.weigh(value), newer: undefined, older: undefined }
    this.entries.set(key, entry)
    this.pushNewest(entry)
    this.total += entry.weight
    while (this.oldest && this.total > this.capacity) this.remove(this.oldest)
  }

  private remove(entry: Entry<V>): void {
    this.unlink(entry)
    this.entries.delete(entry.key)
    this.total -= entry.weight
  }

  private unlink(entry: Entry<V>): void {
    if (entry.newer) entry.newer.older = entry.older
    else this.newest = entry.older
    if (entry.older) entry.older.newer = entry.newer
    else this.oldest = entry.newer
  }

  private pushNewest(entry: Entry<V>): void {
    entry.newer = undefined
    entry.older = this.newest
    if (this.newest) this.newest.newer = entry
    else this.oldest = entry
    this.newest = entry
  }
}
