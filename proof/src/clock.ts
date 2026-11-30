import type { ClockReading } from './history.ts'

const clockMarginMs = 2

export interface TimedReading {
  before: number
  at: number
  after: number
}

export function preciseNow(): number {
  return performance.timeOrigin + performance.now()
}

export function clockSlackMs(readings: readonly ClockReading[]): number {
  let longestRoundTripMs = 0
  let largestMoveMs = 0
  let lastOffsetMs: number | undefined
  for (const reading of readings) {
    if (!('offsetMs' in reading)) continue
    longestRoundTripMs = Math.max(longestRoundTripMs, reading.roundTripMs)
    if (lastOffsetMs !== undefined) largestMoveMs = Math.max(largestMoveMs, Math.abs(reading.offsetMs - lastOffsetMs))
    lastOffsetMs = reading.offsetMs
  }
  return longestRoundTripMs + clockMarginMs + largestMoveMs
}

function offsetOf({ before, at, after }: TimedReading): number {
  return at - (before + after) / 2
}

export class DatabaseClock {
  private readonly taken: ClockReading[] = []
  private timer: NodeJS.Timeout | undefined
  private reading: Promise<void> | undefined
  private stopping: Promise<void> | undefined

  private constructor(
    private readonly read: () => Promise<TimedReading>,
    private readonly everyMs: number,
    private readonly stampOffsetMs: number,
  ) {}

  static async start(read: () => Promise<TimedReading>, everyMs: number): Promise<DatabaseClock> {
    const first = await read()
    const clock = new DatabaseClock(read, everyMs, offsetOf(first))
    clock.record(first)
    clock.schedule()
    return clock
  }

  get readings(): readonly ClockReading[] {
    return this.taken
  }

  now(): number {
    return preciseNow() + this.stampOffsetMs
  }

  stop(): Promise<void> {
    this.stopping ??= this.halt()
    return this.stopping
  }

  async finish(): Promise<void> {
    await this.stop()
    await this.take()
  }

  private async halt(): Promise<void> {
    clearTimeout(this.timer)
    await this.reading
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.reading = this.take().then(() => {
        if (this.stopping === undefined) this.schedule()
      })
    }, this.everyMs)
  }

  private async take(): Promise<void> {
    try {
      this.record(await this.read())
    } catch (error) {
      this.taken.push({ at: this.now(), failure: error instanceof Error ? error.message : String(error) })
    }
  }

  private record(reading: TimedReading): void {
    const at = (reading.before + reading.after) / 2 + this.stampOffsetMs
    this.taken.push({ at, offsetMs: offsetOf(reading), roundTripMs: reading.after - reading.before })
  }
}
