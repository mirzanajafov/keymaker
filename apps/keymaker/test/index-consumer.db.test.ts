import { describe, expect, it, onTestFinished } from 'vitest'
import { checkDeadlineMs } from '../src/check/checker.ts'
import { IndexConsumer } from '../src/groups/index-consumer.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import { Database } from '../src/store/database.ts'
import { TupleStore } from '../src/store/tuple-store.ts'
import type { Change, Revision, Update } from '../src/store/tuples.ts'
import { aChecker, documentsSchema, subject } from './support/checks.ts'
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

  override async onChanges(notify: () => void): Promise<() => void> {
    return super.onChanges(() => {
      this.notifications += 1
      notify()
    })
  }

  override async readChanges(after: Revision, maxRevisions: number): Promise<{ changes: Change[]; through: Revision }> {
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

function aDatabase(url: string): Database {
  const database = new Database(url, checkDeadlineMs)
  onTestFinished(() => database.close())
  return database
}

async function aConsumer(store: TupleStore, pollMs: number): Promise<IndexConsumer> {
  const consumer = await IndexConsumer.start(store, schema, nothingPlanted, { fullReadTimeoutMs: 10_000, pollMs, revisionsPerRead: 100 })
  onTestFinished(() => consumer.stop())
  return consumer
}

describe('the index consumer', () => {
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
    expect([...index.containing('group', 'member', ['eng', 'backend', 'sales', 'other'], una, head)]).toEqual(['eng', 'backend', 'sales'])
    expect(index.indexes('document', 'viewer')).toBe(false)
  })

  it('follows writes after startup as soon as their notification arrives', async () => {
    const store = aStore(await aMigratedDatabase())
    await store.write([create('group:eng#member@group:backend#member')])
    const { index } = await aConsumer(store, 60_000)

    const joined = await store.write([create('group:backend#member@user:una')])
    await until(() => Promise.resolve(index.applied >= joined), 'the index to apply the write')
    const left = await store.write([remove('group:eng#member@group:backend#member')])
    await until(() => Promise.resolve(index.applied >= left), 'the index to apply the removal')

    expect([...index.containing('group', 'member', ['eng', 'backend'], una, joined)]).toEqual(['eng', 'backend'])
    expect([...index.containing('group', 'member', ['eng', 'backend'], una, left)]).toEqual(['backend'])
  })

  it('reads again at once when a write commits while it is reading, instead of waiting for the poll', async () => {
    const store = new StoreThatWritesDuringARead(aDatabase(await aMigratedDatabase()), nothingPlanted)
    await store.write([create('group:eng#member@group:backend#member')])
    store.writeDuringTheNextRead([create('group:backend#member@user:una')])

    const { index } = await aConsumer(store, 60_000)
    await until(() => Promise.resolve(store.written !== undefined && index.applied >= store.written), 'the index to apply the write made during its read')

    expect([...index.containing('group', 'member', ['eng', 'backend'], una, index.applied)]).toEqual(['eng', 'backend'])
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
        expect([...index.containing('group', 'member', groups, asked, snapshot)], `${asked.type}:${asked.id} at ${String(snapshot)}`).toEqual(walked)
      }
    }
  })
})
