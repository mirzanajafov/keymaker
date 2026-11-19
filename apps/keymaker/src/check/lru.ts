interface Entry<V> {
  readonly key: string
  value: V
  weight: number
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

  get size(): number {
    return this.entries.size
  }

  get weight(): number {
    return this.total
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.moveToNewest(entry)
    return entry.value
  }

  set(key: string, value: V): void {
    const weight = this.weigh(value)
    const existing = this.entries.get(key)
    if (existing) {
      this.total += weight - existing.weight
      existing.value = value
      existing.weight = weight
      this.moveToNewest(existing)
    } else {
      const entry: Entry<V> = { key, value, weight, newer: undefined, older: undefined }
      this.entries.set(key, entry)
      this.pushNewest(entry)
      this.total += weight
    }
    while (this.oldest && this.total > this.capacity) this.remove(this.oldest)
  }

  private remove(entry: Entry<V>): void {
    this.unlink(entry)
    this.entries.delete(entry.key)
    this.total -= entry.weight
  }

  private moveToNewest(entry: Entry<V>): void {
    if (entry === this.newest) return
    this.unlink(entry)
    this.pushNewest(entry)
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
