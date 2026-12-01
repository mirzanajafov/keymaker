import { applyUpdates, BStore, type UpdateB } from '@keymaker/b-prototype/store'
import { parseTupleB } from '@keymaker/b-prototype/tuples'
import { disconnectEveryone } from '@keymaker/service/test-support/databases'
import { until } from '@keymaker/service/test-support/until'
import { anEmptyDatabase } from '@keymaker/test-support/databases'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'

const touch = (text: string): UpdateB => ({ op: 'touch', tuple: parseTupleB(text) })
const remove = (text: string): UpdateB => ({ op: 'delete', tuple: parseTupleB(text) })

async function aStoreB(): Promise<{ store: BStore; url: string }> {
  const url = await anEmptyDatabase()
  const store = new BStore(url)
  onTestFinished(() => store.close())
  await store.migrate()
  return { store, url }
}

async function aClient(url: string): Promise<pg.Client> {
  const client = new pg.Client(url)
  await client.connect()
  onTestFinished(() => client.end())
  return client
}

describe('the B prototype', () => {
  it('shows a write from its own token and every later one, and hides it from tokens taken before', async () => {
    const { store } = await aStoreB()
    const before = await store.snapshot()

    const first = await store.write([touch('document:plan#viewer@user:ann')])
    const second = await store.write([touch('document:plan#viewer@user:ben')])

    expect(await store.read('document', 'plan', 'viewer', before)).toEqual([])
    expect(await store.read('document', 'plan', 'viewer', first)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', second)).toEqual(['user:ann', 'user:ben'])
  })

  it('never shows a snapshot a write that started first and committed after it, which is the trap a sequence falls into', async () => {
    const { store, url } = await aStoreB()
    const [earlier, later] = await Promise.all([aClient(url), aClient(url)])

    await earlier.query('BEGIN')
    await applyUpdates(earlier, [touch('document:plan#viewer@user:early')])
    await later.query('BEGIN')
    await applyUpdates(later, [touch('document:plan#viewer@user:late')])
    await later.query('COMMIT')
    const between = await store.snapshot()
    await earlier.query('COMMIT')
    const after = await store.snapshot()

    expect(await store.read('document', 'plan', 'viewer', between)).toEqual(['user:late'])
    expect(await store.read('document', 'plan', 'viewer', after)).toEqual(['user:early', 'user:late'])
  })

  it('keeps a tuple in every snapshot taken before its delete committed, the delete still running included', async () => {
    const { store, url } = await aStoreB()
    const written = await store.write([touch('document:plan#viewer@user:ann')])
    const deleting = await aClient(url)

    await deleting.query('BEGIN')
    await applyUpdates(deleting, [remove('document:plan#viewer@user:ann')])
    const during = await store.snapshot()
    await deleting.query('COMMIT')
    const after = await store.snapshot()

    expect(await store.read('document', 'plan', 'viewer', written)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', during)).toEqual(['user:ann'])
    expect(await store.read('document', 'plan', 'viewer', after)).toEqual([])
  })

  it('neither shows a rolled-back touch nor hides a tuple whose delete rolled back, in snapshots taken long after', async () => {
    const { store, url } = await aStoreB()
    await store.write([touch('document:plan#viewer@user:ann')])
    const client = await aClient(url)

    for (const update of [touch('document:plan#viewer@user:ben'), remove('document:plan#viewer@user:ann')]) {
      await client.query('BEGIN')
      await applyUpdates(client, [update])
      await client.query('ROLLBACK')
    }
    const later = await store.write([touch('document:other#viewer@user:cid')])

    expect(await store.read('document', 'plan', 'viewer', later)).toEqual(['user:ann'])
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

  it('refuses a write that names the same tuple twice, and writes none of it', async () => {
    const { store } = await aStoreB()

    await expect(store.write([touch('document:plan#viewer@user:ann'), remove('document:plan#viewer@user:ann')])).rejects.toThrow(
      'tuple document:plan#viewer@user:ann is named more than once in one write',
    )
    expect(await store.read('document', 'plan', 'viewer', await store.snapshot())).toEqual([])
  })

  it('refuses a snapshot ahead of the current one, since it would answer differently once the xids below its xmax commit', async () => {
    const { store } = await aStoreB()
    const [xmin = '', xmax = ''] = (await store.snapshot()).split(':')
    const ahead = `${xmin}:${String(Number(xmax) + 1000)}:`

    await expect(store.read('document', 'plan', 'viewer', ahead)).rejects.toThrow(`snapshot '${ahead}' isn't one Postgres took`)
  })

  it('refuses a snapshot that counts a running transaction as finished, which would answer differently once it commits', async () => {
    const { store, url } = await aStoreB()
    const running = await aClient(url)
    await running.query('BEGIN')
    await applyUpdates(running, [touch('document:plan#viewer@user:ann')])
    const forged =
      (await running.query<{ forged: string }>("SELECT format('%1$s:%1$s:', pg_current_xact_id()::text::bigint + 1) AS forged")).rows[0]?.forged ?? ''
    await store.write([touch('document:other#viewer@user:ben')])
    const taken = await store.snapshot()

    await expect(store.read('document', 'plan', 'viewer', forged)).rejects.toThrow(`snapshot '${forged}' isn't one Postgres took`)
    expect(await store.read('document', 'plan', 'viewer', taken)).toEqual([])
    await running.query('COMMIT')
    expect(await store.read('document', 'plan', 'viewer', taken)).toEqual([])
  })

  it.each(['yesterday', '1:2:\u0000', '10:5:'])('refuses %j, which is no snapshot', async (text) => {
    const { store } = await aStoreB()

    await expect(store.read('document', 'plan', 'viewer', text)).rejects.toThrow(`'${text}' isn't a snapshot`)
  })

  it('carries on after Postgres ends its connections', async () => {
    const { store, url } = await aStoreB()
    const written = await store.write([touch('document:plan#viewer@user:ann')])

    await disconnectEveryone(url)

    await until(
      () =>
        store.read('document', 'plan', 'viewer', written).then(
          (subjects) => subjects.length === 1,
          () => false,
        ),
      'a read on a fresh connection',
    )
  })
})
