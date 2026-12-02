import { queryRows } from '@keymaker/test-support/databases'
import { describe, expect, it } from 'vitest'
import { Snapshots } from '../src/check/snapshots.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { aSnapshot } from './support/snapshots.ts'
import { aMigratedDatabase, aStore, create } from './support/stores.ts'
import { until } from './support/until.ts'

const anHour = 3_600_000

async function twoWrites(quantumMs: number) {
  const url = await aMigratedDatabase()
  const store = aStore(url)
  await store.write([create('document:roadmap#viewer@user:ann')])
  await store.write([create('document:roadmap#viewer@user:bob')])
  return { url, store, snapshots: await Snapshots.load(store, quantumMs, nothingPlanted) }
}

async function oneWriteBeforeTheWindowAndOneAfter() {
  const written = await twoWrites(anHour)
  await queryRows(
    written.url,
    "UPDATE revisions SET written_at = CASE rev WHEN 1 THEN clock_timestamp() - interval '2 hours' ELSE clock_timestamp() + interval '2 hours' END",
  )
  return written
}

describe('resolving a snapshot', () => {
  it('uses the newest revision written before the current window began, the same one for the whole window', async () => {
    const { snapshots } = await oneWriteBeforeTheWindowAndOneAfter()

    expect((await aSnapshot(snapshots, { mode: 'minimize_latency' })).revision).toBe(1n)
    expect((await aSnapshot(snapshots, { mode: 'minimize_latency' })).revision).toBe(1n)
  })

  it('moves to a newer revision once a window has passed', async () => {
    const { snapshots } = await twoWrites(100)

    await until(async () => (await aSnapshot(snapshots, { mode: 'minimize_latency' })).revision === 2n, 'the default snapshot to reach revision 2')
  })

  it('reads head for fully consistent, and takes the zookie as it is for an exact snapshot', async () => {
    const { snapshots } = await oneWriteBeforeTheWindowAndOneAfter()

    expect((await aSnapshot(snapshots, { mode: 'fully_consistent' })).revision).toBe(2n)
    expect((await aSnapshot(snapshots, { mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 1n } })).revision).toBe(1n)
  })

  it('takes the fresher of the window and the zookie for at least as fresh, and says which it took', async () => {
    const { snapshots } = await oneWriteBeforeTheWindowAndOneAfter()

    expect(await aSnapshot(snapshots, { mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 2n } })).toEqual({ revision: 2n, chosenBy: 'zookie' })
    expect(await aSnapshot(snapshots, { mode: 'at_least_as_fresh', zookie: { epoch: 1, revision: 0n } })).toEqual({ revision: 1n, chosenBy: 'window' })
    expect(await aSnapshot(snapshots, { mode: 'fully_consistent' })).toEqual({ revision: 2n, chosenBy: 'head' })
  })

  it.each(['at_least_as_fresh', 'at_exact_snapshot'] as const)('refuses a zookie above head in %s', async (mode) => {
    const { snapshots } = await twoWrites(anHour)

    await expect(aSnapshot(snapshots, { mode, zookie: { epoch: 1, revision: 3n } })).rejects.toMatchObject({ code: 'revision_from_future' })
  })
})

describe('zookies across a restore', () => {
  async function restoredToRevisionOne() {
    const { url, store } = await twoWrites(anHour)
    await queryRows(url, 'INSERT INTO epochs (epoch, started_after_rev) VALUES (2, 1)')
    return Snapshots.load(store, anHour, nothingPlanted)
  }

  it('answers in the epoch the restore started', async () => {
    expect((await restoredToRevisionOne()).epoch).toBe(2)
  })

  it('accepts a zookie from before the restore up to the head the restore kept', async () => {
    const snapshots = await restoredToRevisionOne()

    expect((await aSnapshot(snapshots, { mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 1n } })).revision).toBe(1n)
  })

  it.each([
    { zookie: { epoch: 1, revision: 2n }, why: 'a write the restore lost' },
    { zookie: { epoch: 3, revision: 1n }, why: 'an epoch that has not started' },
  ])('refuses a zookie naming $why', async ({ zookie }) => {
    const snapshots = await restoredToRevisionOne()

    await expect(aSnapshot(snapshots, { mode: 'at_exact_snapshot', zookie })).rejects.toMatchObject({ code: 'revision_from_future' })
  })

  it.each([
    { zookie: { epoch: 2, revision: 2n }, why: 'an epoch a later restore replaced, at a revision below where the restore began' },
    { zookie: { epoch: 0, revision: 1n }, why: 'an epoch that never existed' },
  ])('refuses a zookie from $why, since this database has no row for its epoch', async ({ zookie }) => {
    const { url, store } = await twoWrites(anHour)
    await queryRows(url, 'INSERT INTO epochs (epoch, started_after_rev) VALUES (3, 2)')
    const snapshots = await Snapshots.load(store, anHour, nothingPlanted)

    await expect(aSnapshot(snapshots, { mode: 'at_exact_snapshot', zookie })).rejects.toMatchObject({ code: 'revision_from_future' })
    expect((await aSnapshot(snapshots, { mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 2n } })).revision).toBe(2n)
  })
})
