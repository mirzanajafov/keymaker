const stepsPerDoubling = 16
const doublings = 23
const smallestBoundMs = 0.01
const boundsMs = Array.from({ length: stepsPerDoubling * doublings + 1 }, (_, step) => smallestBoundMs * 2 ** (step / stepsPerDoubling))

export interface HistogramSnapshot {
  boundsMs: number[]
  counts: number[]
  count: number
  sumMs: number
}

export class Histogram {
  private readonly counts = Array.from({ length: boundsMs.length + 1 }, () => 0)
  private count = 0
  private sumMs = 0

  record(ms: number): void {
    const index = Math.min(boundsMs.length, Math.max(0, Math.ceil(Math.log2(ms / smallestBoundMs) * stepsPerDoubling)))
    this.counts[index] = (this.counts[index] ?? 0) + 1
    this.count += 1
    this.sumMs += ms
  }

  snapshot(): HistogramSnapshot {
    return { boundsMs, counts: [...this.counts], count: this.count, sumMs: this.sumMs }
  }
}
