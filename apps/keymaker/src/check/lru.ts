export class Lru<V> {
  private readonly entries = new Map<string, { value: V; weight: number }>()
  private total = 0

  constructor(
    private readonly capacity: number,
    private readonly weigh: (value: V) => number = () => 1,
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: V): void {
    const previous = this.entries.get(key)
    if (previous) {
      this.total -= previous.weight
      this.entries.delete(key)
    }
    const weight = this.weigh(value)
    this.entries.set(key, { value, weight })
    this.total += weight
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.capacity) break
      this.entries.delete(oldest)
      this.total -= entry.weight
    }
  }
}
