import { setTimeout as sleep } from 'node:timers/promises'
import { queryRows } from '@keymaker/test-support/databases'
import { describe, expect, it, onTestFinished } from 'vitest'
import { nothingPlanted, type Planted, type PlantedBug } from '../src/planted/planted.ts'
import { Database } from '../src/store/database.ts'
import { TupleStore } from '../src/store/tuple-store.ts'
import type { Revision } from '../src/store/tuples.ts'
import { waitingOnLock } from './support/databases.ts'
import { aMigratedDatabase, aStore, create, remove, shown, touch } from './support/stores.ts'
import { until } from './support/until.ts'

const roadmap = { objectType: 'document', objectId: 'roadmap' }
const jittered: Planted = { bugs: new Set(), pause: () => sleep(Math.random() * 3) }

describe('writing tuples', () => {
  it('gives each write the next revision, and head follows', async () => {
    const store = aStore(await aMigratedDatabase())

    expect(await store.head()).toBe(0n)
    expect(await store.write([create('document:roadmap#viewer@user:bob')])).toBe(1n)
    expect(await store.write([touch('document:roadmap#viewer@user:alice')])).toBe(2n)
    expect(await store.head()).toBe(2n)
  })

  it('shows each snapshot as it was after creates and deletes', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:bob')])
    await store.write([remove('document:roadmap#viewer@user:bob'), create('document:roadmap#viewer@user:alice')])

    expect(shown(await store.read(roadmap, 0n, { limit: 10 }))).toEqual([])
    expect(shown(await store.read(roadmap, 1n, { limit: 10 }))).toEqual(['document:roadmap#viewer@user:bob'])
    expect(shown(await store.read(roadmap, 2n, { limit: 10 }))).toEqual(['document:roadmap#viewer@user:alice'])
  })

  it('leaves an existing tuple alone on touch, and ignores a delete of a missing one', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:bob')])

    await store.write([touch('document:roadmap#viewer@user:bob'), remove('document:roadmap#viewer@user:carol')])

    expect((await store.readChanges(1n, 10, false)).changes).toEqual([])
    expect(shown(await store.read(roadmap, 2n, { limit: 10 }))).toEqual(['document:roadmap#viewer@user:bob'])
  })

  it('refuses to create a tuple that exists, writes nothing and uses up no revision', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:bob')])

    await expect(store.write([create('document:roadmap#viewer@user:carol'), create('document:roadmap#viewer@user:bob')])).rejects.toMatchObject({
      code: 'already_exists',
      message: 'tuple document:roadmap#viewer@user:bob already exists',
    })

    expect(await store.head()).toBe(1n)
    expect(shown(await store.read(roadmap, 1n, { limit: 10 }))).toEqual(['document:roadmap#viewer@user:bob'])
  })

  it.each([
    { ops: 'create and delete', updates: [create('document:roadmap#viewer@user:bob'), remove('document:roadmap#viewer@user:bob')] },
    { ops: 'two touches', updates: [touch('document:roadmap#viewer@group:eng#member'), touch('document:roadmap#viewer@group:eng#member')] },
  ])('refuses a write that names a tuple twice ($ops) and writes nothing', async ({ updates }) => {
    const store = aStore(await aMigratedDatabase())

    const refused = store.write(updates)

    await expect(refused).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(refused).rejects.toThrow(/is named more than once in one write$/)

    expect(await store.head()).toBe(0n)
  })

  it('writes only when every precondition holds, matching the filter on the fields it gives', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@group:eng#member')])
    const someUserViewsRoadmap = { ...roadmap, relation: 'viewer', subjectType: 'user' }
    const engViewsRoadmap = { ...roadmap, subjectType: 'group', subjectId: 'eng', subjectRelation: 'member' }

    await expect(store.write([create('document:roadmap#editor@user:bob')], [{ op: 'must_exist', filter: someUserViewsRoadmap }])).rejects.toMatchObject({
      code: 'precondition_failed',
    })
    await expect(store.write([create('document:roadmap#editor@user:bob')], [{ op: 'must_not_exist', filter: engViewsRoadmap }])).rejects.toMatchObject({
      code: 'precondition_failed',
    })
    expect(await store.head()).toBe(1n)

    const written = await store.write(
      [create('document:roadmap#editor@user:bob')],
      [
        { op: 'must_exist', filter: engViewsRoadmap },
        { op: 'must_not_exist', filter: someUserViewsRoadmap },
      ],
    )
    expect(written).toBe(2n)
  })
})

describe('reading tuples', () => {
  it('pages through one snapshot in tuple order, unchanged by later writes', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write(['ann', 'bob', 'cat', 'dan', 'eve'].map((user) => create(`document:roadmap#viewer@user:${user}`)))
    await store.write([remove('document:roadmap#viewer@user:cat'), create('document:roadmap#viewer@user:bea')])

    const first = await store.read(roadmap, 1n, { limit: 2 })
    const second = await store.read(roadmap, 1n, { after: first.at(-1), limit: 2 })
    const third = await store.read(roadmap, 1n, { after: second.at(-1), limit: 2 })

    expect([first, second, third].map(shown)).toEqual([
      ['document:roadmap#viewer@user:ann', 'document:roadmap#viewer@user:bob'],
      ['document:roadmap#viewer@user:cat', 'document:roadmap#viewer@user:dan'],
      ['document:roadmap#viewer@user:eve'],
    ])
  })

  it('filters on any of the fields, with an empty subject relation meaning a plain subject', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([
      create('document:roadmap#viewer@user:bob'),
      create('document:roadmap#viewer@group:eng#member'),
      create('document:roadmap#editor@user:bob'),
      create('document:plans#viewer@user:bob'),
      create('folder:plans#viewer@user:bob'),
    ])
    const read = async (filter: Parameters<typeof store.read>[0]) => shown(await store.read(filter, 1n, { limit: 10 }))

    expect(await read({ ...roadmap, relation: 'viewer', subjectRelation: '' })).toEqual(['document:roadmap#viewer@user:bob'])
    expect(await read({ objectType: 'document', subjectType: 'user', subjectId: 'bob', relation: 'viewer' })).toEqual([
      'document:plans#viewer@user:bob',
      'document:roadmap#viewer@user:bob',
    ])
    expect(await read({ objectType: 'document', subjectRelation: 'member' })).toEqual(['document:roadmap#viewer@group:eng#member'])
  })
})

describe('the change log', () => {
  it("lists each revision's deletes before its creates, in revision order, through head", async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:bob'), create('document:roadmap#viewer@user:alice')])
    await store.write([create('document:plans#viewer@user:bob'), remove('document:roadmap#viewer@user:bob')])
    await store.write([touch('document:roadmap#viewer@user:alice')])

    const { changes, through } = await store.readChanges(0n, 10, false)

    expect(through).toBe(3n)
    expect(changes.map(({ revision, op, tuple }) => `${String(revision)} ${op} ${shown([tuple]).join('')}`)).toEqual([
      '1 create document:roadmap#viewer@user:alice',
      '1 create document:roadmap#viewer@user:bob',
      '2 delete document:roadmap#viewer@user:bob',
      '2 create document:plans#viewer@user:bob',
    ])
  })

  it('gives each revision it read through the time it was stamped on Postgres, in order, between the write starting and committing, when asked', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const postgresNowMs = async () =>
      (await queryRows<{ ms: number }>(url, 'SELECT extract(epoch FROM clock_timestamp())::float8 * 1000 AS ms'))[0]?.ms ?? Number.NaN
    const before = await postgresNowMs()
    await store.write([create('document:roadmap#viewer@user:bob')])
    const written = await store.write([create('document:roadmap#viewer@user:alice')])
    const after = await postgresNowMs()

    const { stamps } = await store.readChanges(0n, 10, true)

    expect(stamps.map(({ revision }) => revision)).toEqual([1n, 2n])
    expect(stamps.every(({ writtenAtMs }) => writtenAtMs >= before && writtenAtMs <= after)).toBe(true)
    expect(stamps[0]?.writtenAtMs).toBeLessThanOrEqual(stamps[1]?.writtenAtMs ?? Number.NaN)
    expect((await store.readChanges(0n, 10, false)).stamps).toEqual([])
    expect((await store.readChanges(written, 10, true)).stamps).toEqual([])
  })

  it('refuses a revision above head, so a consumer never resumes from behind where it was', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:bob')])

    await expect(store.readChanges(2n, 10, false)).rejects.toMatchObject({ code: 'revision_from_future', message: 'revision 2 is above head 1' })
    expect(await store.readChanges(1n, 10, false)).toEqual({ changes: [], through: 1n, stamps: [] })
  })

  it('stops after whole revisions when asked for fewer revisions than head is ahead', async () => {
    const store = aStore(await aMigratedDatabase())
    for (const user of ['ann', 'bob', 'cat']) await store.write([create(`document:roadmap#viewer@user:${user}`)])

    const { changes, through } = await store.readChanges(1n, 1, false)

    expect(through).toBe(2n)
    expect(changes.map(({ tuple }) => tuple.subjectId)).toEqual(['bob'])
  })

  it('stops before the revision that would take it past a limit on changes, so no revision is ever cut in half', async () => {
    const store = aStore(await aMigratedDatabase())
    for (const users of [
      ['ann', 'bob'],
      ['cat', 'dan'],
      ['eve', 'fay'],
    ])
      await store.write(users.map((user) => create(`document:roadmap#viewer@user:${user}`)))

    const three = await store.readChangesUpTo(0n, 10, 3)
    const four = await store.readChangesUpTo(0n, 10, 4)

    expect([three.through, three.changes.map(({ tuple }) => tuple.subjectId)]).toEqual([1n, ['ann', 'bob']])
    expect([four.through, four.changes.map(({ tuple }) => tuple.subjectId)]).toEqual([2n, ['ann', 'bob', 'cat', 'dan']])
  })

  it('returns a first revision bigger than the limit on changes whole, so a reader is never stuck before it', async () => {
    const store = aStore(await aMigratedDatabase())
    const written = await store.write(['ann', 'bob', 'cat', 'dan', 'eve'].map((user) => create(`document:roadmap#viewer@user:${user}`)))

    const read = await store.readChangesUpTo(0n, 10, 3)

    expect([read.through, read.changes.length]).toEqual([written, 5])
  })

  it('refuses to start below the GC horizon, since changes after that point may be gone', async () => {
    const store = aStore(await aMigratedDatabase())
    for (const user of ['ann', 'bob', 'cat']) await store.write([create(`document:roadmap#viewer@user:${user}`)])
    await store.raiseHorizon(2n)

    await expect(store.readChanges(1n, 10, false)).rejects.toMatchObject({
      code: 'revision_expired',
      message: 'changes after revision 1 may be gone, since the GC horizon is 2',
    })
    expect((await store.readChanges(2n, 10, false)).through).toBe(3n)
  })
})

describe('garbage collection', () => {
  it('removes only rows deleted at or below the horizon, so every snapshot at or above it reads the same', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    await store.write([create('document:roadmap#viewer@user:ann'), create('document:roadmap#viewer@user:bob'), create('document:roadmap#owner@user:cat')])
    await store.write([remove('document:roadmap#viewer@user:ann')])
    await store.write([remove('document:roadmap#viewer@user:bob')])
    const before = await Promise.all([2n, 3n].map((snapshot) => store.read(roadmap, snapshot, { limit: 10 })))

    await store.raiseHorizon(2n)
    const batches = [await store.collectTuples(2n, 1), await store.collectTuples(2n, 1)]

    expect(batches).toEqual([1, 0])
    expect(await Promise.all([2n, 3n].map((snapshot) => store.read(roadmap, snapshot, { limit: 10 })))).toEqual(before)
    expect(await queryRows(url, 'SELECT subject_id FROM tuples ORDER BY subject_id')).toEqual([{ subject_id: 'bob' }, { subject_id: 'cat' }])
  })

  it('keeps the revisions from the horizon up, and never lowers the horizon', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    for (const user of ['ann', 'bob', 'cat']) await store.write([create(`document:roadmap#viewer@user:${user}`)])

    await store.raiseHorizon(2n)
    expect([await store.collectRevisions(2n, 1), await store.collectRevisions(2n, 1)]).toEqual([1, 0])
    await store.raiseHorizon(1n)

    expect(await store.horizon()).toBe(2n)
    expect((await queryRows<{ rev: string }>(url, 'SELECT rev FROM revisions ORDER BY rev')).map(({ rev }) => rev)).toEqual(['2', '3'])
  })

  it('finds the newest revision written before the GC window', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('document:roadmap#viewer@user:ann')])
    await store.write([create('document:roadmap#viewer@user:bob')])

    expect(await store.newestWrittenBefore(0)).toBe(2n)
    expect(await store.newestWrittenBefore(3_600_000)).toBe(0n)
  })
})

interface TimedWrite {
  revision: Revision
  started: number
  acknowledged: number
}

async function writeConcurrently(store: TupleStore, writers: number, writesEach: number): Promise<TimedWrite[]> {
  const writes: TimedWrite[] = []
  await Promise.all(
    Array.from({ length: writers }, async (_, writer) => {
      for (let n = 0; n < writesEach; n += 1) {
        const started = performance.now()
        const revision = await store.write([create(`document:doc-${String(writer)}-${String(n)}#viewer@user:bob`)])
        writes.push({ revision, started, acknowledged: performance.now() })
      }
    }),
  )
  return writes
}

function expectGaplessAndInRealTimeOrder(writes: readonly TimedWrite[]): void {
  expect(writes.map(({ revision }) => revision).toSorted((a, b) => Number(a - b))).toEqual(
    Array.from({ length: writes.length }, (_, index) => BigInt(index + 1)),
  )
  const outOfOrder = writes.flatMap((earlier) => writes.filter((later) => earlier.acknowledged < later.started && earlier.revision >= later.revision))
  expect(outOfOrder).toEqual([])
}

describe('revisions under concurrent writers', () => {
  it('hands out revisions without gaps and in real-time order, and a snapshot that was read never changes', async () => {
    const store = aStore(await aMigratedDatabase(), jittered)
    const observed: { snapshot: Revision; tuples: string[] }[] = []
    const writersDone = new AbortController()
    const readDocuments = async (snapshot: Revision) => shown(await store.read({ objectType: 'document' }, snapshot, { limit: 1000 }))

    const observer = (async () => {
      while (!writersDone.signal.aborted) {
        const snapshot = await store.head()
        observed.push({ snapshot, tuples: await readDocuments(snapshot) })
      }
    })()
    const writes = await writeConcurrently(store, 8, 25)
    writersDone.abort()
    await observer

    expectGaplessAndInRealTimeOrder(writes)
    expect(observed.filter(({ snapshot }) => snapshot > 0n && snapshot < 200n).length).toBeGreaterThan(10)
    for (const { snapshot, tuples } of observed) {
      expect(tuples).toHaveLength(Number(snapshot))
      expect(await readDocuments(snapshot)).toEqual(tuples)
    }
  })

  it('keeps writers in commit order when the database defaults to repeatable read', async () => {
    const url = await aMigratedDatabase()
    await queryRows(
      url,
      "DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET default_transaction_isolation = %L', current_database(), 'repeatable read'); END $$",
    )
    const store = aStore(url, jittered)

    const writes = await writeConcurrently(store, 8, 10)

    expect(await queryRows(url, 'SHOW default_transaction_isolation')).toEqual([{ default_transaction_isolation: 'repeatable read' }])
    expect(writes).toHaveLength(80)
    expectGaplessAndInRealTimeOrder(writes)
  })
})

describe('sequence-revision', () => {
  async function readWhileAWriterHoldsItsRevision(bugs: ReadonlySet<PlantedBug>): Promise<{ before: string[]; after: string[] }> {
    const url = await aMigratedDatabase()
    const revisionTaken = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let holdNext = false
    const store = aStore(url, {
      bugs,
      pause: async () => {
        if (!holdNext) return
        holdNext = false
        revisionTaken.resolve(undefined)
        await release.promise
      },
    })
    await store.write([create('document:roadmap#viewer@user:bob')])

    holdNext = true
    const revoke = store.write([remove('document:roadmap#viewer@user:bob')])
    await revisionTaken.promise
    let unrelatedDone = false
    const unrelated = store.write([create('document:plans#viewer@user:alice')]).finally(() => {
      unrelatedDone = true
    })
    await until(async () => unrelatedDone || (await waitingOnLock(url)), 'the unrelated write to commit or wait on the head row')
    const snapshot = await store.head()
    const before = shown(await store.read(roadmap, snapshot, { limit: 10 }))
    release.resolve(undefined)
    await Promise.all([revoke, unrelated])

    return { before, after: shown(await store.read(roadmap, snapshot, { limit: 10 })) }
  }

  it('keeps a snapshot read while a writer holds its revision the same after that writer commits', async () => {
    const { before, after } = await readWhileAWriterHoldsItsRevision(new Set())

    expect(before).toEqual(['document:roadmap#viewer@user:bob'])
    expect(after).toEqual(before)
  })

  it('catches sequence-revision: with revisions from a sequence, the same race changes the snapshot after it was read', async () => {
    const { before, after } = await readWhileAWriterHoldsItsRevision(new Set(['sequence-revision']))

    expect(before).toEqual(['document:roadmap#viewer@user:bob'])
    expect(after).toEqual([])
  })
})

describe('the stored shapes', () => {
  it('lists the shape of every row still in the table, deleted or not, without the check deadline', async () => {
    const url = await aMigratedDatabase()
    const writer = aStore(url)
    const granted = await writer.write([create('document:roadmap#banned@group:eng#member')])
    await writer.write([remove('document:roadmap#banned@group:eng#member')])
    await queryRows(
      url,
      `INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, created_rev)
       SELECT 'document', 'd' || n, 'viewer', 'user', 'bob', ${String(granted)} FROM generate_series(1, 500000) AS n`,
    )
    const scanner = new Database(url, 25)
    onTestFinished(() => scanner.close())

    await expect(scanner.query('SELECT DISTINCT object_type, relation, subject_type, subject_relation FROM tuples')).rejects.toMatchObject({
      code: 'deadline_exceeded',
    })
    expect(await new TupleStore(scanner, nothingPlanted).storedShapes()).toEqual([
      { objectType: 'document', relation: 'banned', subjectType: 'group', subjectRelation: 'member' },
      { objectType: 'document', relation: 'viewer', subjectType: 'user', subjectRelation: '' },
    ])
  })
})
