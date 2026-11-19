import { applyUpdates, BStore, parseTupleB, snapshotNow, type UpdateB } from '@keymaker/b-prototype/store'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'

const touch = (text: string): UpdateB => ({ op: 'touch', tuple: parseTupleB(text) })
const remove = (text: string): UpdateB => ({ op: 'delete', tuple: parseTupleB(text) })

async function aStoreB(): Promise<{ store: BStore; pool: pg.Pool }> {
  const pool = new pg.Pool({ connectionString: await aMigratedDatabase() })
  onTestFinished(() => pool.end())
  const store = new BStore(pool)
  await store.migrate()
  return { store, pool }
}

async function aClient(pool: pg.Pool): Promise<pg.PoolClient> {
  const client = await pool.connect()
  onTestFinished(() => {
    client.release()
  })
  return client
}

describe('the B prototype', () => {
  it('shows a write from its own token and every later one, and hides it from tokens taken before', async () => {
    const { store, pool } = await aStoreB()
    const before = await snapshotNow(await aClient(pool))

    const first = await store.write([touch('document:plan#viewer@user:ann')])
    const second = await store.write([touch('document:plan#viewer@user:ben')])

    expect(await store.read('document', 'plan', 'viewer', before)).toEqual([])
    expect(await store.read('document', 'plan', 'viewer', first)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', second)).toEqual(['user:ann', 'user:ben'])
  })

  it('never shows a snapshot a write that started first and committed after it, which is the trap a sequence falls into', async () => {
    const { store, pool } = await aStoreB()
    const [earlier, later, reader] = await Promise.all([aClient(pool), aClient(pool), aClient(pool)])

    await earlier.query('BEGIN')
    await applyUpdates(earlier, [touch('document:plan#viewer@user:early')])
    await later.query('BEGIN')
    await applyUpdates(later, [touch('document:plan#viewer@user:late')])
    await later.query('COMMIT')
    const between = await snapshotNow(reader)
    await earlier.query('COMMIT')
    const after = await snapshotNow(reader)

    expect(await store.read('document', 'plan', 'viewer', between)).toEqual(['user:late'])
    expect(await store.read('document', 'plan', 'viewer', after)).toEqual(['user:early', 'user:late'])
  })

  it('keeps a tuple in every snapshot taken before its delete committed, the delete still running included', async () => {
    const { store, pool } = await aStoreB()
    const written = await store.write([touch('document:plan#viewer@user:ann')])
    const [deleting, reader] = await Promise.all([aClient(pool), aClient(pool)])

    await deleting.query('BEGIN')
    await applyUpdates(deleting, [remove('document:plan#viewer@user:ann')])
    const during = await snapshotNow(reader)
    await deleting.query('COMMIT')
    const after = await snapshotNow(reader)

    expect(await store.read('document', 'plan', 'viewer', written)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', during)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', after)).toEqual([])
  })

  it('touches a live tuple without a second row and lets a deleted one come back', async () => {
    const { store } = await aStoreB()
    await store.write([touch('document:plan#viewer@group:eng#member')])
    const touchedAgain = await store.write([touch('document:plan#viewer@group:eng#member')])
    await store.write([remove('document:plan#viewer@group:eng#member')])
    const back = await store.write([touch('document:plan#viewer@group:eng#member')])

    expect(await store.read('document', 'plan', 'viewer', touchedAgain)).toEqual(['group:eng#member'])
    expect(await store.read('document', 'plan', 'viewer', back)).toEqual(['group:eng#member'])
  })

  it('reads a tuple string with or without a subject relation, and refuses anything else', () => {
    expect(parseTupleB('document:plan#viewer@group:eng#member')).toEqual({
      objectType: 'document',
      objectId: 'plan',
      relation: 'viewer',
      subjectType: 'group',
      subjectId: 'eng',
      subjectRelation: 'member',
    })
    expect(parseTupleB('document:plan#viewer@user:ann').subjectRelation).toBe('')
    expect(() => parseTupleB('document:plan@user:ann')).toThrow("isn't a tuple of the form type:id#relation@type:id")
  })
})
