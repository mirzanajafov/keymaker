import { Histogram } from './histogram.ts'

const sampleEveryMs = 10

export class EventLoopMonitor {
  readonly delay = new Histogram()
  private readonly timer: NodeJS.Timeout

  constructor() {
    let due = performance.now() + sampleEveryMs
    this.timer = setInterval(() => {
      const now = performance.now()
      this.delay.record(Math.max(0, now - due))
      due = now + sampleEveryMs
    }, sampleEveryMs).unref()
  }

  stop(): void {
    clearInterval(this.timer)
  }

  onApplicationShutdown(): void {
    this.stop()
  }
}
