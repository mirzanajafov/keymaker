const windowMs = 3_600_000
const opensPerWindow = 10

export class OpenLimit {
  private readonly opens = new Map<string, number[]>()

  constructor(private readonly now: () => number = Date.now) {}

  take(address: string): number | undefined {
    const now = this.now()
    for (const [seen, times] of this.opens) {
      if ((times.at(-1) ?? 0) > now - windowMs) break
      this.opens.delete(seen)
    }
    const recent = (this.opens.get(address) ?? []).filter((at) => at > now - windowMs)
    if (recent.length >= opensPerWindow) return undefined
    this.opens.delete(address)
    this.opens.set(address, [...recent, now])
    return now
  }

  giveBack(address: string, takenAt: number): void {
    const times = this.opens.get(address) ?? []
    const index = times.indexOf(takenAt)
    if (index !== -1) times.splice(index, 1)
    if (times.length === 0) this.opens.delete(address)
  }
}
