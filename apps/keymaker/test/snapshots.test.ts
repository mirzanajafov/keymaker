import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { type Consistency, type RevisionSource, Snapshots } from '../src/check/snapshots.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { aSnapshot } from './support/snapshots.ts'

function aDatabaseClockOffBy(skewMs: number): { source: RevisionSource; windowsRead: () => number } {
  let windowsRead = 0
  const source: RevisionSource = {
    head: () => Promise.resolve(10n),
    epochs: () => Promise.resolve([{ epoch: 1, startedAfter: 0n }]),
    horizon: () => Promise.resolve(0n),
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
    const snapshots = await Snapshots.load(source, 200, nothingPlanted)

    await aSnapshot(snapshots, { mode: 'minimize_latency' })
    await aSnapshot(snapshots, { mode: 'minimize_latency' })
    expect(windowsRead()).toBe(1)

    await sleep(250)
    expect((await aSnapshot(snapshots, { mode: 'minimize_latency' })).revision).toBe(2n)
  })
})

describe('revisions a write reported', () => {
  it('needs no head read for a zookie at or below a revision a write said it committed', async () => {
    let headReads = 0
    const snapshots = await Snapshots.load(
      {
        head: () => {
          headReads += 1
          return Promise.resolve(10n)
        },
        epochs: () => Promise.resolve([{ epoch: 1, startedAfter: 0n }]),
        horizon: () => Promise.resolve(0n),
        quantizedRevision: () => Promise.resolve({ boundary: new Date(), now: new Date(), revision: 0n }),
      },
      60_000,
      nothingPlanted,
    )

    snapshots.noteCommitted(7n)

    expect((await aSnapshot(snapshots, { mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 7n } })).revision).toBe(7n)
    expect(headReads).toBe(0)
    expect((await aSnapshot(snapshots, { mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 8n } })).revision).toBe(8n)
    expect(headReads).toBe(1)
  })
})

describe('holding a snapshot', () => {
  async function snapshotsAt(horizon: bigint): Promise<Snapshots> {
    return Snapshots.load(
      {
        head: () => Promise.resolve(10n),
        epochs: () => Promise.resolve([{ epoch: 1, startedAfter: 0n }]),
        horizon: () => Promise.resolve(horizon),
        quantizedRevision: () => Promise.resolve({ boundary: new Date(), now: new Date(), revision: 3n }),
      },
      60_000,
      nothingPlanted,
    )
  }

  it('refuses an exact snapshot below the GC horizon, and lifts every other mode to it', async () => {
    const snapshots = await snapshotsAt(5n)

    await expect(snapshots.hold({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 4n } })).rejects.toMatchObject({
      code: 'revision_expired',
      message: 'revision 4 is below the GC horizon 5',
    })
    expect(await snapshots.hold({ mode: 'minimize_latency' })).toMatchObject({ revision: 5n, chosenBy: 'horizon' })
    expect(await snapshots.hold({ mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 4n } })).toMatchObject({ revision: 5n, chosenBy: 'horizon' })
    expect(await snapshots.hold({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 5n } })).toMatchObject({ revision: 5n, chosenBy: 'exact' })
    expect(await snapshots.hold({ mode: 'fully_consistent' })).toMatchObject({ revision: 10n, chosenBy: 'head' })
  })

  it("counts each check's snapshot by its consistency mode and how it was chosen, and leaves out refused checks and other reads", async () => {
    const snapshots = await snapshotsAt(2n)
    const check = async (consistency: Consistency) => {
      const held = await snapshots.holdForCheck(consistency)
      held.release()
    }

    await check({ mode: 'minimize_latency' })
    await check({ mode: 'fully_consistent' })
    await check({ mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 8n } })
    await check({ mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 3n } })
    await check({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 4n } })
    await aSnapshot(snapshots, { mode: 'minimize_latency' })
    snapshots.raiseHorizon(5n)
    await check({ mode: 'minimize_latency' })
    await check({ mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 4n } })
    await expect(check({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 4n } })).rejects.toMatchObject({ code: 'revision_expired' })

    const none = { window: 0, head: 0, zookie: 0, exact: 0, horizon: 0 }
    expect(snapshots.checkChoices).toEqual({
      minimize_latency: { ...none, window: 1, horizon: 1 },
      fully_consistent: { ...none, head: 1 },
      at_least_as_fresh: { ...none, window: 1, zookie: 1, horizon: 1 },
      at_exact_snapshot: { ...none, exact: 1 },
    })
  })

  it('reports the oldest snapshot still held until every holder of it lets go', async () => {
    const snapshots = await snapshotsAt(0n)
    const window = await snapshots.hold({ mode: 'minimize_latency' })
    const again = await snapshots.hold({ mode: 'minimize_latency' })
    const head = await snapshots.hold({ mode: 'fully_consistent' })

    window.release()
    expect(snapshots.oldestHeld()).toBe(3n)
    again.release()
    expect(snapshots.oldestHeld()).toBe(10n)
    head.release()
    expect(snapshots.oldestHeld()).toBeUndefined()
  })

  it('only ever raises the horizon', async () => {
    const snapshots = await snapshotsAt(5n)

    snapshots.raiseHorizon(7n)
    snapshots.raiseHorizon(6n)

    expect(snapshots.horizon).toBe(7n)
  })
})
