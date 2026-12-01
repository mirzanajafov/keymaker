const mostKeys = 10_000

export interface Rate {
  limit: number
  windowMs: number
}

export class RateLimit {
  private readonly takes = new Map<string, number[]>()

  constructor(
    private readonly rate: Rate,
    private readonly now: () => number = Date.now,
    private readonly capacity = mostKeys,
  ) {}

  take(key: string): number | undefined {
    const now = this.now()
    const since = now - this.rate.windowMs
    for (const [seen, times] of this.takes) {
      if ((times.at(-1) ?? 0) > since) break
      this.takes.delete(seen)
    }
    const recent = (this.takes.get(key) ?? []).filter((at) => at > since)
    if (recent.length >= this.rate.limit) return undefined
    this.takes.delete(key)
    const [oldest] = this.takes.keys()
    if (oldest !== undefined && this.takes.size >= this.capacity) this.takes.delete(oldest)
    this.takes.set(key, [...recent, now])
    return now
  }

  giveBack(key: string, takenAt: number): void {
    const times = this.takes.get(key) ?? []
    const index = times.indexOf(takenAt)
    if (index !== -1) times.splice(index, 1)
    if (times.length === 0) this.takes.delete(key)
  }
}
