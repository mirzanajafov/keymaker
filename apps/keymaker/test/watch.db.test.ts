import { describe, expect, it, onTestFinished } from 'vitest'
import { Watch } from '../src/watch/watch.ts'
import { aMigratedDatabase, aStore, create } from './support/stores.ts'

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

    expect((await watching).changes).toEqual([])
    expect(performance.now() - started).toBeLessThan(5000)
  })
})
