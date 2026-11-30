import { setImmediate as yieldToTheLoop, setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { deadlineAfter } from '../src/check/deadline.ts'

const { gc } = globalThis
if (gc === undefined) throw new Error('the unit project runs with --expose-gc, so a test can collect garbage while a deadline is pending')

function deriveAsAWalkDoes(deadline: AbortSignal): WeakRef<AbortSignal>[] {
  const relation = AbortSignal.any([deadline, new AbortController().signal])
  const branch = AbortSignal.any([relation, new AbortController().signal])
  const nested = AbortSignal.any([branch, new AbortController().signal])
  return [relation, branch, nested].map((signal) => new WeakRef(signal))
}

describe('a deadline', () => {
  it('aborts once its time has passed', async () => {
    const deadline = deadlineAfter(10)
    await sleep(50)

    expect(deadline.aborted).toBe(true)
  })

  it('leaves the signals a walk derives from it collectable while it is still pending', async () => {
    const deadline = deadlineAfter(60_000)
    const derived = deriveAsAWalkDoes(deadline)
    await yieldToTheLoop()
    gc()

    expect(derived.map((signal) => signal.deref() === undefined)).toEqual([true, true, true])
    expect(deadline.aborted).toBe(false)
  })
})
