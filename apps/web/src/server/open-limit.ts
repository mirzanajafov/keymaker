const windowMs = 3_600_000
const opensPerWindow = 10

export class TooManyOpens extends Error {}

export class OpenLimit {
  private readonly opens = new Map<string, number[]>()

  constructor(private readonly now: () => number = Date.now) {}

  take(address: string): void {
    const now = this.now()
    for (const [seen, times] of this.opens) {
      if ((times.at(-1) ?? 0) > now - windowMs) break
      this.opens.delete(seen)
    }
    const recent = (this.opens.get(address) ?? []).filter((at) => at > now - windowMs)
    if (recent.length >= opensPerWindow) throw new TooManyOpens(`${address} opened ${String(opensPerWindow)} sandboxes in the last hour`)
    this.opens.delete(address)
    this.opens.set(address, [...recent, now])
  }
}
