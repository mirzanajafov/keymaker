import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { type RevisionSource, Snapshots } from '../src/check/snapshots.ts'

function aDatabaseClockOffBy(skewMs: number): { source: RevisionSource; windowsRead: () => number } {
  let windowsRead = 0
  const source: RevisionSource = {
    head: () => Promise.resolve(10n),
    epochs: () => Promise.resolve([{ epoch: 1, startedAfter: 0n }]),
    quantizedRevision: () => {
      windowsRead += 1
      const now = new Date(Date.now() + skewMs)
      return Promise.resolve({ boundary: now, now, revision: BigInt(windowsRead) })
    },
  }
  return { source, windowsRead: () => windowsRead }
}

describe('the window under clock skew', () => {
  it.each([600_000, -600_000])('lasts one quantum of local time when the database clock is off by %i ms', async (skewMs) => {
    const { source, windowsRead } = aDatabaseClockOffBy(skewMs)
    const snapshots = await Snapshots.load(source, 200)

    await snapshots.resolve({ mode: 'minimize_latency' })
    await snapshots.resolve({ mode: 'minimize_latency' })
    expect(windowsRead()).toBe(1)

    await sleep(250)
    expect(await snapshots.resolve({ mode: 'minimize_latency' })).toBe(2n)
  })
})
