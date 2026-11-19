import { setTimeout as sleep } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import pg from 'pg'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { checkDeadlineMs } from '../src/check/checker.ts'
import { IndexConsumer } from '../src/groups/index-consumer.ts'
import { nothingPlanted, type Planted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import type { RelationRef } from '../src/schema/schema.ts'
import { Database } from '../src/store/database.ts'
import type { Listener } from '../src/store/listener.ts'
import { type ChangesWithTime, TupleStore } from '../src/store/tuple-store.ts'
import type { Revision, Tuple, Update } from '../src/store/tuples.ts'
import { aChecker, documentsSchema, groupMembers, subject } from './support/checks.ts'
import { queryRows } from './support/databases.ts'
import { aHold } from './support/holds.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'
import { until } from './support/until.ts'

const schema = compileSchema(documentsSchema)
const una = { type: 'user', id: 'una', relation: '' }

class StoreThatWritesDuringARead extends TupleStore {
  written: Revision | undefined
  private notifications = 0
  private duringTheNextRead: Update[] | undefined

  writeDuringTheNextRead(updates: Update[]): void {
    this.duringTheNextRead = updates
  }

  override async onChanges(notify: () => void): Promise<Listener> {
    return super.onChanges(() => {
      this.notifications += 1
      notify()
    })
  }

  override async readChanges(after: Revision, maxRevisions: number): Promise<ChangesWithTime> {
    const read = await super.readChanges(after, maxRevisions)
    const updates = this.duringTheNextRead
    if (updates) {
      this.duringTheNextRead = undefined
      const before = this.notifications
      this.written = await this.write(updates)
      await until(() => Promise.resolve(this.notifications > before), 'the notification of the write')
    }
    return read
  }
}

class StoreThatCountsFullReads extends TupleStore {
  fullReads = 0
  failing = false
  droppedChangeReads = 0
  private dropTheChangeReadAfterAFullRead = false
  private dropTheNextChangeRead = false
  private held: Promise<undefined> | undefined

  dropTheChangeReadAfterTheNextFullRead(): void {
    this.dropTheChangeReadAfterAFullRead = true
  }

  holdTheNextFullRead(): () => void {
    const gate = Promise.withResolvers<undefined>()
    this.held = gate.promise
    return () => {
      gate.resolve(undefined)
    }
  }

  override async readGroupLike(relations: readonly RelationRef[], timeoutMs: number): Promise<{ tuples: Tuple[]; at: Revision }> {
    this.fullReads += 1
    const held = this.held
    this.held = undefined
    if (held) await held
    if (this.failing) throw new Error('the database is gone')
    const read = await super.readGroupLike(relations, timeoutMs)
    this.dropTheNextChangeRead = this.dropTheChangeReadAfterAFullRead
    this.dropTheChangeReadAfterAFullRead = false
    return read
  }

  override async readChanges(after: Revision, maxRevisions: number): Promise<ChangesWithTime> {
    if (!this.dropTheNextChangeRead) return super.readChanges(after, maxRevisions)
    this.dropTheNextChangeRead = false
    this.droppedChangeReads += 1
    throw new Error('the connection dropped')
  }
}

function aDatabase(url: string): Database {
  const database = new Database(url, checkDeadlineMs)
  onTestFinished(() => database.close())
  return database
}

async function aConsumer(store: TupleStore, pollMs: number): Promise<IndexConsumer> {
  const consumer = await IndexConsumer.start(store, schema.groupLike, nothingPlanted, { fullReadTimeoutMs: 10_000, pollMs })
  onTestFinished(() => consumer.stop())
  return consumer
}

describe('the index consumer', () => {
  it('names the index and its timeout setting when the full read at startup runs past it', async () => {
    const url = await aMigratedDatabase()
    const locker = new pg.Client({ connectionString: url })
    await locker.connect()
    onTestFinished(() => locker.end())
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE tuples IN ACCESS EXCLUSIVE MODE')

    await expect(IndexConsumer.start(aStore(url), schema.groupLike, nothingPlanted, { fullReadTimeoutMs: 300 })).rejects.toMatchObject({
      message: "the group index's full read failed, with INDEX_FULL_READ_TIMEOUT_MS at 300 ms: a query ran past the 300 ms statement timeout",
    })
  })

  it('builds the index from a full read at startup, through a cycle, leaving relations that are not group-like out', async () => {
    const store = aStore(await aMigratedDatabase())
    const head = await store.write([
      create('group:eng#member@group:backend#member'),
      create('group:backend#member@group:eng#member'),
      create('group:sales#member@group:eng#member'),
      create('group:backend#member@user:una'),
      create('document:roadmap#viewer@user:una'),
    ])

    const { index } = await aConsumer(store, 60_000)

    expect(index.applied).toBe(head)
    expect([...groupMembers(index).containing(['eng', 'backend', 'sales', 'other'], una, head)]).toEqual(['eng', 'backend', 'sales'])
    expect(index.relation('document', 'viewer')).toBeUndefined()
  })

  it('follows writes after startup as soon as their notification arrives', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('group:eng#member@group:backend#member')])
    const { index } = await aConsumer(store, 60_000)

    const joined = await store.write([create('group:backend#member@user:una')])
    await until(() => Promise.resolve(index.applied >= joined), 'the index to apply the write')
    const left = await store.write([remove('group:eng#member@group:backend#member')])
    await until(() => Promise.resolve(index.applied >= left), 'the index to apply the removal')

    expect([...groupMembers(index).containing(['eng', 'backend'], una, joined)]).toEqual(['eng', 'backend'])
    expect([...groupMembers(index).containing(['eng', 'backend'], una, left)]).toEqual(['backend'])
  })

  it('records how long each write took from its stamp to the index, and reports what the index holds', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('group:eng#member@group:backend#member')])
    const consumer = await aConsumer(store, 60_000)

    const joined = await store.write([create('group:backend#member@user:una')])
    await until(() => Promise.resolve(consumer.index.applied >= joined), 'the index to apply the write')

    const { lag, apply, entries } = consumer.stats()
    expect(lag.count).toBe(1)
    expect(lag.sumMs).toBeLessThan(5000)
    expect([apply.member.count, apply.nest.count, apply.unnest.count]).toEqual([1, 0, 0])
    expect(entries).toEqual({ memberships: 1, descendantPairs: 1, history: 0 })
  })

  it('reads again at once when a write commits while it is reading, instead of waiting for the poll', async () => {
    const store = new StoreThatWritesDuringARead(aDatabase(await aMigratedDatabase()), nothingPlanted)
    await store.write([create('group:eng#member@group:backend#member')])
    store.writeDuringTheNextRead([create('group:backend#member@user:una')])

    const { index } = await aConsumer(store, 60_000)
    await until(() => Promise.resolve(store.written !== undefined && index.applied >= store.written), 'the index to apply the write made during its read')

    expect([...groupMembers(index).containing(['eng', 'backend'], una, index.applied)]).toEqual(['eng', 'backend'])
  })

  it('listens again after its connection drops, catches up, and hears later writes on the new connection, without waiting for the poll', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const { index } = await aConsumer(store, 60_000)
    const listening = "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN%'"

    const [dropped] = await queryRows<{ pid: number }>(url, listening)
    await queryRows(url, `SELECT pg_terminate_backend(pid) FROM (${listening}) AS listening`)
    await until(async () => (await queryRows(url, `SELECT 1 FROM pg_stat_activity WHERE pid = ${String(dropped?.pid)}`)).length === 0, 'the connection to drop')
    const joined = await store.write([create('group:eng#member@user:una')])
    await until(() => Promise.resolve(index.applied >= joined), 'the index to apply a write made after the drop')
    const later = await store.write([create('group:sales#member@user:una')])
    await until(() => Promise.resolve(index.applied >= later), 'the index to apply a write notified on the new connection')

    const [listeningAgain] = await queryRows<{ pid: number }>(url, listening)
    expect(listeningAgain?.pid).not.toBe(dropped?.pid)
  })

  it('rebuilds from a full read when garbage collection has passed the revision it applied', async () => {
    const url = await aMigratedDatabase()
    const hold = aHold('before-change-read')
    const planted: Planted = {
      bugs: new Set(),
      pause: async (point, detail) => {
        await hold.pause(point, detail)
      },
    }
    const store = aStore(url, planted)
    await store.write([create('group:eng#member@user:una'), create('group:eng#member@user:bob')])
    hold.arm()
    const consumer = await IndexConsumer.start(store, schema.groupLike, planted, { fullReadTimeoutMs: 10_000, pollMs: 100 })
    onTestFinished(() => consumer.stop())

    await hold.reached
    const left = await store.write([remove('group:eng#member@user:una')])
    await aStore(url).raiseHorizon(left)
    await aStore(url).collectTuples(left, 100)
    hold.release()
    await until(() => Promise.resolve(consumer.index.applied >= left), 'the index to rebuild past the horizon')

    expect([...groupMembers(consumer.index).containing(['eng'], una, left)]).toEqual([])
    expect([...groupMembers(consumer.index).containing(['eng'], subject('user:bob'), left)]).toEqual(['eng'])
    expect(consumer.index.coverage(left - 1n)).toBe('pruned')
  })

  it('rebuilds from a full read when asked, so snapshots from before the rebuild walk', async () => {
    const store = aStore(await aMigratedDatabase())
    const first = await store.write([create('group:eng#member@user:una')])
    const consumer = await aConsumer(store, 60_000)
    const { index } = consumer
    const second = await store.write([create('group:eng#member@user:bob')])
    await until(() => Promise.resolve(index.applied >= second), 'the index to apply the second write')
    expect(index.coverage(first)).toBe('covered')

    consumer.rebuild()
    await until(() => Promise.resolve(index.coverage(first) === 'pruned'), 'the index to rebuild')

    expect([...groupMembers(index).containing(['eng'], subject('user:bob'), second)]).toEqual(['eng'])
  })

  it('applies a revision that removes and adds nesting in one step, and agrees with a walk on both sides of it', async () => {
    const url = await aMigratedDatabase()
    const store = aStore(url)
    const before = await store.write([
      create('group:eng#member@group:backend#member'),
      create('group:backend#member@group:infra#member'),
      create('group:infra#member@user:una'),
      create('group:sales#member@user:sam'),
    ])
    const { index } = await aConsumer(store, 60_000)
    const moved = await store.write([
      remove('group:eng#member@group:backend#member'),
      create('group:eng#member@group:infra#member'),
      create('group:sales#member@group:backend#member'),
    ])
    await until(() => Promise.resolve(index.applied >= moved), 'the index to apply the move')
    const walker = aChecker(url)
    const groups = ['eng', 'backend', 'infra', 'sales']

    for (const snapshot of [before, moved]) {
      for (const asked of [una, subject('user:sam'), subject('group:infra#member'), subject('group:backend#member')]) {
        const walked: string[] = []
        for (const group of groups) {
          if ((await walker.check({ objectType: 'group', objectId: group, permission: 'member', subject: asked }, snapshot)).allowed) walked.push(group)
        }
        expect([...groupMembers(index).containing(groups, asked, snapshot)], `${asked.type}:${asked.id} at ${String(snapshot)}`).toEqual(walked)
      }
    }
  })

  it('retries a failing full read at the pace of the poll, not in a loop', async () => {
    const store = new StoreThatCountsFullReads(aDatabase(await aMigratedDatabase()), nothingPlanted)
    const consumer = await aConsumer(store, 50)
    store.failing = true

    consumer.rebuild()
    await sleep(300)

    expect(store.fullReads - 1).toBeGreaterThanOrEqual(2)
    expect(store.fullReads - 1).toBeLessThanOrEqual(8)
  })

  it('logs a failing full read once, naming it and its timeout setting', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    onTestFinished(() => {
      errors.mockRestore()
    })
    const store = new StoreThatCountsFullReads(aDatabase(await aMigratedDatabase()), nothingPlanted)
    const consumer = await aConsumer(store, 50)
    store.failing = true

    consumer.rebuild()
    await until(() => Promise.resolve(store.fullReads >= 4), 'the full read to fail three times')

    expect(errors.mock.calls).toEqual([
      ["the group index keeps trying: the group index's full read failed, with INDEX_FULL_READ_TIMEOUT_MS at 10000 ms: the database is gone"],
    ])
  })

  it('keeps a rebuild asked for while a full read is in flight', async () => {
    const store = new StoreThatCountsFullReads(aDatabase(await aMigratedDatabase()), nothingPlanted)
    const consumer = await aConsumer(store, 60_000)
    const release = store.holdTheNextFullRead()

    consumer.rebuild()
    await until(() => Promise.resolve(store.fullReads === 2), 'the rebuild to start its full read')
    consumer.rebuild()
    release()

    await until(() => Promise.resolve(store.fullReads === 3), 'the rebuild asked for during the read to run')
  })

  it('does not redo a good rebuild when the change read after it fails', async () => {
    const store = new StoreThatCountsFullReads(aDatabase(await aMigratedDatabase()), nothingPlanted)
    const consumer = await aConsumer(store, 50)
    store.dropTheChangeReadAfterTheNextFullRead()

    consumer.rebuild()
    await until(() => Promise.resolve(store.droppedChangeReads === 1), 'the change read after the rebuild to fail')
    await sleep(300)

    expect(store.fullReads).toBe(2)
  })

  it('stops at once while it waits out a failure, however long the poll', async () => {
    const store = new StoreThatCountsFullReads(aDatabase(await aMigratedDatabase()), nothingPlanted)
    const consumer = await IndexConsumer.start(store, schema.groupLike, nothingPlanted, { fullReadTimeoutMs: 10_000, pollMs: 60_000 })
    store.failing = true
    consumer.rebuild()
    await until(() => Promise.resolve(store.fullReads === 2), 'the rebuild to fail')

    const started = performance.now()
    await consumer.stop()

    expect(performance.now() - started).toBeLessThan(1000)
  })
})
