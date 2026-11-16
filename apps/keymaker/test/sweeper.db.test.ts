import { describe, expect, it } from 'vitest'
import { Snapshots } from '../src/check/snapshots.ts'
import { Sweeper } from '../src/gc/sweeper.ts'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import { documentsSchema } from './support/checks.ts'
import { queryRows } from './support/databases.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'

const groupLike = compileSchema(documentsSchema).groupLike
const anHour = 3_600_000

async function twoRevokes() {
  const url = await aMigratedDatabase()
  const store = aStore(url)
  await store.write([create('document:roadmap#viewer@user:ann'), create('document:roadmap#viewer@user:bob')])
  await store.write([remove('document:roadmap#viewer@user:ann')])
  await store.write([remove('document:roadmap#viewer@user:bob')])
  const snapshots = await Snapshots.load(store, anHour, nothingPlanted)
  const rows = async () =>
    (await queryRows<{ subject_id: string }>(url, 'SELECT subject_id FROM tuples ORDER BY subject_id')).map(({ subject_id }) => subject_id)
  return { store, snapshots, rows }
}

function anIndexThrough(applied: bigint): GroupIndex {
  const index = new GroupIndex(groupLike, [], 0n, nothingPlanted)
  index.apply([], applied)
  return index
}

describe('the garbage collection sweep', () => {
  it('raises the horizon to the newest revision outside the GC window, collects what was deleted at or below it, and prunes the index', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const index = anIndexThrough(3n)
    const sweeper = Sweeper.start(store, snapshots, index, nothingPlanted, { windowMs: 0 })

    expect(await sweeper.sweep()).toBe(3n)
    expect(await sweeper.sweep()).toBeUndefined()
    expect([snapshots.horizon, await store.horizon()]).toEqual([3n, 3n])
    expect(await rows()).toEqual([])
    expect(index.coverage(2n)).toBe('pruned')
    expect(sweeper.stats).toMatchObject({ sweeps: 2, horizonRaises: 1, rowsCollected: 2 })
  })

  it('keeps every revision inside the GC window', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = Sweeper.start(store, snapshots, anIndexThrough(3n), nothingPlanted, { windowMs: anHour })

    expect(await sweeper.sweep()).toBeUndefined()
    expect(await rows()).toEqual(['ann', 'bob'])
  })

  it('never passes the oldest snapshot a request still holds', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = Sweeper.start(store, snapshots, anIndexThrough(3n), nothingPlanted, { windowMs: 0 })
    const held = await snapshots.hold({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 1n } })

    expect(await sweeper.sweep()).toBe(1n)
    expect(await rows()).toEqual(['ann', 'bob'])
    held.release()
    expect(await sweeper.sweep()).toBe(3n)
    expect(sweeper.stats.heldByInFlight).toBe(1)
  })

  it('never passes the revision the group index has applied', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = Sweeper.start(store, snapshots, anIndexThrough(2n), nothingPlanted, { windowMs: 0 })

    expect(await sweeper.sweep()).toBe(2n)
    expect(await rows()).toEqual(['bob'])
    expect(sweeper.stats.heldByIndex).toBe(1)
  })
})
