import { setTimeout } from 'node:timers/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { EventLoopMonitor } from '../src/stats/event-loop-monitor.ts'

describe('the event loop monitor', () => {
  it('records how late its timer ran while the loop was blocked', async () => {
    const monitor = new EventLoopMonitor()
    onTestFinished(() => {
      monitor.stop()
    })
    await setTimeout(50)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80)
    await setTimeout(50)

    const { boundsMs, counts } = monitor.delay.snapshot()
    expect(boundsMs[counts.findLastIndex((count) => count > 0)]).toBeGreaterThanOrEqual(60)
  })
})
