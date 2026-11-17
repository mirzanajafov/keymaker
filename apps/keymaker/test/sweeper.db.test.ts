import { describe, expect, it, onTestFinished } from 'vitest'
import { checkDeadlineMs } from '../src/check/checker.ts'
import { Snapshots } from '../src/check/snapshots.ts'
import { Sweeper } from '../src/gc/sweeper.ts'
import { GroupIndex } from '../src/groups/group-index.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import { Database } from '../src/store/database.ts'
import { TupleStore } from '../src/store/tuple-store.ts'
import type { Revision } from '../src/store/tuples.ts'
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
  return { url, store, snapshots, rows }
}

class StoreWhoseCollectionFailsOnce extends TupleStore {
  private failed = false

  override async collectTuples(horizon: Revision, limit: number): Promise<number> {
    if (this.failed) return super.collectTuples(horizon, limit)
    this.failed = true
    throw new Error('the connection dropped')
  }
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
    const sweeper = new Sweeper(store, snapshots, index, nothingPlanted, 0)

    expect(await sweeper.sweep()).toBe(3n)
    expect(await sweeper.sweep()).toBeUndefined()
    expect([snapshots.horizon, await store.horizon()]).toEqual([3n, 3n])
    expect(await rows()).toEqual([])
    expect(index.coverage(2n)).toBe('pruned')
    expect(sweeper.stats).toMatchObject({ sweeps: 2, horizonRaises: 1, rowsCollected: 2 })
  })

  it('keeps every revision inside the GC window', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = new Sweeper(store, snapshots, anIndexThrough(3n), nothingPlanted, anHour)

    expect(await sweeper.sweep()).toBeUndefined()
    expect(await rows()).toEqual(['ann', 'bob'])
  })

  it('never passes the oldest snapshot a request still holds', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = new Sweeper(store, snapshots, anIndexThrough(3n), nothingPlanted, 0)
    const held = await snapshots.hold({ mode: 'at_exact_snapshot', zookie: { epoch: 1, revision: 1n } })

    expect(await sweeper.sweep()).toBe(1n)
    expect(await rows()).toEqual(['ann', 'bob'])
    held.release()
    expect(await sweeper.sweep()).toBe(3n)
    expect(sweeper.stats.heldByInFlight).toBe(1)
  })

  it('never passes the revision the group index has applied', async () => {
    const { store, snapshots, rows } = await twoRevokes()
    const sweeper = new Sweeper(store, snapshots, anIndexThrough(2n), nothingPlanted, 0)

    expect(await sweeper.sweep()).toBe(2n)
    expect(await rows()).toEqual(['bob'])
    expect(sweeper.stats.heldByIndex).toBe(1)
  })

  it('finishes on the next sweep the work of one that failed partway', async () => {
    const { url, snapshots, rows } = await twoRevokes()
    const database = new Database(url, checkDeadlineMs)
    onTestFinished(() => database.close())
    const sweeper = new Sweeper(new StoreWhoseCollectionFailsOnce(database, nothingPlanted), snapshots, anIndexThrough(3n), nothingPlanted, 0)

    await expect(sweeper.sweep()).rejects.toThrow('the connection dropped')
    expect(await rows()).toEqual(['ann', 'bob'])
    expect(await sweeper.sweep()).toBe(3n)
    expect(await rows()).toEqual([])
    expect(sweeper.stats).toMatchObject({ horizonRaises: 1, rowsCollected: 2 })
  })

  it('collects a backlog bigger than one batch, batch by batch', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const users = ['ann', 'bob', 'cat', 'dan', 'eve']
    await store.write(users.map((user) => create(`document:roadmap#viewer@user:${user}`)))
    for (const user of users) await store.write([remove(`document:roadmap#viewer@user:${user}`)])
    const snapshots = await Snapshots.load(store, anHour, nothingPlanted)
    const sweeper = new Sweeper(store, snapshots, anIndexThrough(6n), nothingPlanted, 0, 2)

    expect(await sweeper.sweep()).toBe(6n)
    expect(sweeper.stats.rowsCollected).toBe(5)
    expect(await queryRows(url, 'SELECT rev FROM revisions')).toEqual([{ rev: '6' }])
  })
})
