import { describe, expect, it } from 'vitest'
import { rerunWhileNoisy } from '../src/cell.ts'

const anAttempt = (number: number, noise: string[]) => ({ number, result: { quiet: { noise } } })

describe('a cell run on a noisy laptop', () => {
  it('counts the first attempt that comes out quiet, and keeps the noisy ones before it', async () => {
    const outcome = await rerunWhileNoisy((number) =>
      Promise.resolve(anAttempt(number, number < 3 ? ['Windows outside the VM reached 31.0% of the machine'] : [])),
    )

    expect(outcome).toMatchObject({ quiet: true, counted: { number: 3 } })
    expect(outcome.attempts.map(({ number }) => number)).toEqual([1, 2, 3])
  })

  it('stops after three reruns and counts nothing when every attempt was noisy', async () => {
    const outcome = await rerunWhileNoisy((number) => Promise.resolve(anAttempt(number, ['the VM outside the lab averaged 1.20 cores'])))

    expect(outcome).toEqual({ quiet: false, attempts: [1, 2, 3, 4].map((number) => anAttempt(number, ['the VM outside the lab averaged 1.20 cores'])) })
  })
})
