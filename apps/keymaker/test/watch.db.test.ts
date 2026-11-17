import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkDeadlineMs } from '../src/check/checker.ts'
import { nothingPlanted } from '../src/planted/planted.ts'
import { Database } from '../src/store/database.ts'
import type { Listener } from '../src/store/listener.ts'
import { TupleStore } from '../src/store/tuple-store.ts'
import { Watch } from '../src/watch/watch.ts'
import { aMigratedDatabase, aStore, create } from './support/stores.ts'

class StoreWithItsBellInReach extends TupleStore {
  ring: () => void = () => undefined

  override async onChanges(notify: () => void): Promise<Listener> {
    this.ring = notify
    return super.onChanges(notify)
  }
}

async function aWatch() {
  const store = aStore(await aMigratedDatabase())
  const watch = await Watch.start(store)
  onTestFinished(() => watch.stop())
  return { store, watch }
}

const subjectsOf = ({ changes }: { changes: { tuple: { subjectId: string } }[] }) => changes.map(({ tuple }) => tuple.subjectId)

describe('watching the change log', () => {
  it('answers at once with what came after the revision it is given', async () => {
    const { store, watch } = await aWatch()
    const first = await store.write([create('document:roadmap#viewer@user:ann')])
    const second = await store.write([create('document:roadmap#viewer@user:bob')])

    const watched = await watch.changesAfter(first, 30_000)

    expect([subjectsOf(watched), watched.through, watched.woken]).toEqual([['bob'], second, false])
  })

  it('waits for the next write when nothing came after, and answers with it', async () => {
    const { store, watch } = await aWatch()
    const head = await store.write([create('document:roadmap#viewer@user:ann')])
    const started = performance.now()

    const watching = watch.changesAfter(head, 30_000)
    const next = await store.write([create('document:roadmap#viewer@user:bob')])
    const watched = await watching

    expect([subjectsOf(watched), watched.through, watched.woken]).toEqual([['bob'], next, true])
    expect(performance.now() - started).toBeLessThan(5000)
  })

  it('answers with nothing new once it has waited as long as it was asked to', async () => {
    const { store, watch } = await aWatch()
    const head = await store.write([create('document:roadmap#viewer@user:ann')])

    expect(await watch.changesAfter(head, 100)).toEqual({ changes: [], through: head, woken: false })
  })

  it('lets a waiting watch go at once when it stops', async () => {
    const { store, watch } = await aWatch()
    const head = await store.write([create('document:roadmap#viewer@user:ann')])
    const started = performance.now()

    const watching = watch.changesAfter(head, 30_000)
    await watch.stop()

    expect(await watching).toEqual({ changes: [], through: head, woken: false })
    expect(performance.now() - started).toBeLessThan(5000)
  })

  it('keeps waiting through a notification for a write it has already read, until a real write or its time is up', async () => {
    const database = new Database(await aMigratedDatabase(), checkDeadlineMs)
    onTestFinished(() => database.close())
    const store = new StoreWithItsBellInReach(database, nothingPlanted)
    const watch = await Watch.start(store)
    onTestFinished(() => watch.stop())
    const head = await store.write([create('document:roadmap#viewer@user:ann')])

    const started = performance.now()
    const timingOut = watch.changesAfter(head, 300)
    await sleep(50)
    store.ring()
    expect(await timingOut).toEqual({ changes: [], through: head, woken: false })
    expect(performance.now() - started).toBeGreaterThanOrEqual(290)

    const watching = watch.changesAfter(head, 30_000)
    await sleep(50)
    store.ring()
    const next = await store.write([create('document:roadmap#viewer@user:bob')])
    expect(await watching).toMatchObject({ through: next, woken: true })
  })
})
