import { setImmediate as yieldToTheLoop, setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { withDeadline } from '../src/check/deadline.ts'

const { gc } = globalThis
if (gc === undefined) throw new Error('the unit project runs with --expose-gc, so a test can collect garbage once a walk settles')
const collect = gc

function deriveAsAWalkDoes(deadline: AbortSignal): WeakRef<AbortSignal>[] {
  const relationDone = new AbortController()
  const relation = AbortSignal.any([deadline, relationDone.signal])
  const siblings = new AbortController()
  const branch = AbortSignal.any([relation, siblings.signal])
  const nestedDone = new AbortController()
  const nested = AbortSignal.any([branch, nestedDone.signal])
  for (const controller of [nestedDone, siblings, relationDone]) controller.abort()
  return [relation, branch, nested].map((signal) => new WeakRef(signal))
}

describe('a deadline', () => {
  it('aborts its signal when the work outlasts it', async () => {
    const aborted = await withDeadline(10, async (deadline) => {
      await sleep(50)
      return deadline.aborted
    })

    expect(aborted).toBe(true)
  })

  it('never aborts its signal once the work has settled', async () => {
    const deadline = await withDeadline(10, (signal) => Promise.resolve(signal))
    await sleep(50)

    expect(deadline.aborted).toBe(false)
  })

  it('leaves the signals a walk derives from it collectable once the walk settles', async () => {
    const derived = await withDeadline(60_000, (deadline) => Promise.resolve(deriveAsAWalkDoes(deadline)))
    await yieldToTheLoop()
    collect()

    expect(derived.map((signal) => signal.deref() === undefined)).toEqual([true, true, true])
  })
})
