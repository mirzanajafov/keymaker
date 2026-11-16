import { describe, expect, it, onTestFinished } from 'vitest'
import { IndexConsumer } from '../src/groups/index-consumer.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { compileSchema } from '../src/schema/compile.ts'
import type { TupleStore } from '../src/store/tuple-store.ts'
import { documentsSchema } from './support/checks.ts'
import { aMigratedDatabase, aStore, create, remove } from './support/stores.ts'
import { until } from './support/until.ts'

const schema = compileSchema(documentsSchema)
const una = { type: 'user', id: 'una', relation: '' }

async function aConsumer(store: TupleStore, pollMs: number): Promise<IndexConsumer> {
  const consumer = await IndexConsumer.start(store, schema, nothingPlanted, { fullReadTimeoutMs: 10_000, pollMs, revisionsPerRead: 100 })
  onTestFinished(() => consumer.stop())
  return consumer
}

describe('the index consumer', () => {
  it('builds the index from a full read at startup, leaving relations that are not group-like out', async () => {
    const store = aStore(await aMigratedDatabase())
    const head = await store.write([
      create('group:eng#member@group:backend#member'),
      create('group:backend#member@user:una'),
      create('document:roadmap#viewer@user:una'),
    ])

    const { index } = await aConsumer(store, 60_000)

    expect(index.applied).toBe(head)
    expect([...index.containing('group', 'member', ['eng', 'backend', 'sales'], una, head)]).toEqual(['eng', 'backend'])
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
})
