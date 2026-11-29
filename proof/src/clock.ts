export interface ClockReading {
  at: number
  offsetMs: number
  roundTripMs: number
}

const marginMs = 2

export function preciseNow(): number {
  return performance.timeOrigin + performance.now()
}

export class DatabaseClock {
  readonly readings: ClockReading[] = []
  private offsetMs = 0
  private longestRoundTripMs = 0
  private largestMoveMs = 0
  private timer: NodeJS.Timeout | undefined
  private reading: Promise<void> | undefined
  private failure: Error | undefined
  private stopped = false

  private constructor(
    private readonly read: () => Promise<Date>,
    private readonly everyMs: number,
  ) {}

  static async start(read: () => Promise<Date>, everyMs: number): Promise<DatabaseClock> {
    const clock = new DatabaseClock(read, everyMs)
    await clock.take()
    clock.schedule()
    return clock
  }

  now(): number {
    return preciseNow() + this.offsetMs
  }

  get slackMs(): number {
    return this.longestRoundTripMs + marginMs + this.largestMoveMs
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    await this.reading
    if (this.failure) throw this.failure
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.reading = this.take().then(
        () => {
          if (!this.stopped) this.schedule()
        },
        (error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error)
          this.failure = new Error(`reading the database clock again failed: ${reason}`, { cause: error })
        },
      )
    }, this.everyMs)
  }

  private async take(): Promise<void> {
    const before = preciseNow()
    const at = (await this.read()).getTime()
    const after = preciseNow()
    const reading = { at, offsetMs: at - (before + after) / 2, roundTripMs: after - before }
    const last = this.readings.at(-1)
    if (last) this.largestMoveMs = Math.max(this.largestMoveMs, Math.abs(reading.offsetMs - last.offsetMs))
    this.longestRoundTripMs = Math.max(this.longestRoundTripMs, reading.roundTripMs)
    this.offsetMs = reading.offsetMs
    this.readings.push(reading)
  }
}
