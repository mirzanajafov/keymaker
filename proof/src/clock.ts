import type { ClockReading } from './history.ts'

const clockMarginMs = 2
const readsPerReading = 3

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

function roundTripOf({ before, after }: TimedReading): number {
  return after - before
}

async function shortestOf(read: () => Promise<TimedReading>): Promise<TimedReading> {
  let shortest: TimedReading | undefined
  let failure: unknown
  for (let attempt = 0; attempt < readsPerReading; attempt++) {
    try {
      const timed = await read()
      if (shortest === undefined || roundTripOf(timed) < roundTripOf(shortest)) shortest = timed
    } catch (error) {
      failure = error
    }
  }
  if (shortest === undefined) throw failure
  return shortest
}

export class DatabaseClock {
  private readonly taken: ClockReading[] = []
  private timer: NodeJS.Timeout | undefined
  private reading: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private listenerFailure: Error | undefined

  private constructor(
    private readonly read: () => Promise<TimedReading>,
    private readonly everyMs: number,
    private readonly stampOffsetMs: number,
    private readonly onReading: (reading: ClockReading) => void,
  ) {}

  static async start(read: () => Promise<TimedReading>, everyMs: number, onReading: (reading: ClockReading) => void = () => undefined): Promise<DatabaseClock> {
    const first = await shortestOf(read)
    const clock = new DatabaseClock(read, everyMs, offsetOf(first), onReading)
    clock.keep(clock.readingOf(first))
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
    if (this.listenerFailure) throw this.listenerFailure
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.reading = this.take().then(
        () => {
          if (this.stopping === undefined) this.schedule()
        },
        (error: unknown) => {
          this.listenerFailure = error instanceof Error ? error : new Error(String(error))
        },
      )
    }, this.everyMs)
  }

  private async take(): Promise<void> {
    let reading: ClockReading
    try {
      reading = this.readingOf(await shortestOf(this.read))
    } catch (error) {
      reading = { at: this.now(), failure: error instanceof Error ? error.message : String(error) }
    }
    this.keep(reading)
  }

  private readingOf(timed: TimedReading): ClockReading {
    const at = (timed.before + timed.after) / 2 + this.stampOffsetMs
    return { at, offsetMs: offsetOf(timed), roundTripMs: roundTripOf(timed) }
  }

  private keep(reading: ClockReading): void {
    this.taken.push(reading)
    this.onReading(reading)
  }
}
