import type { ClockReading } from './history.ts'

export interface TimedReading {
  before: number
  at: number
  after: number
}

const marginMs = 2

export function preciseNow(): number {
  return performance.timeOrigin + performance.now()
}

function offsetOf({ before, at, after }: TimedReading): number {
  return at - (before + after) / 2
}

export class DatabaseClock {
  private readonly taken: ClockReading[] = []
  private lastOffsetMs: number
  private longestRoundTripMs = 0
  private largestMoveMs = 0
  private timer: NodeJS.Timeout | undefined
  private reading: Promise<void> | undefined
  private stopped = false

  private constructor(
    private readonly read: () => Promise<TimedReading>,
    private readonly everyMs: number,
    private readonly stampOffsetMs: number,
  ) {
    this.lastOffsetMs = stampOffsetMs
  }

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

  get slackMs(): number {
    return this.longestRoundTripMs + marginMs + this.largestMoveMs
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.timer)
    await this.reading
    await this.take()
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.reading = this.take().then(() => {
        if (!this.stopped) this.schedule()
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
    const offsetMs = offsetOf(reading)
    const roundTripMs = reading.after - reading.before
    this.largestMoveMs = Math.max(this.largestMoveMs, Math.abs(offsetMs - this.lastOffsetMs))
    this.longestRoundTripMs = Math.max(this.longestRoundTripMs, roundTripMs)
    this.lastOffsetMs = offsetMs
    this.taken.push({ at: (reading.before + reading.after) / 2 + this.stampOffsetMs, offsetMs, roundTripMs })
  }
}
