import { describe, expect, it } from 'vitest'
import { InFlight } from '../src/check/in-flight.ts'

describe('the flights in progress', () => {
  it.each([
    { shared: [], answers: { a: undefined, b: undefined } },
    { shared: ['a'], answers: { a: true, b: undefined } },
    { shared: ['a', 'b'], answers: { a: true, b: true } },
  ])(
    'show a flight under each key while its work runs, hand a joiner what was shared ($shared) and undefined for the rest, then forget the flight',
    async ({ shared, answers }) => {
      const flights = new InFlight<boolean>()
      const finish = Promise.withResolvers<undefined>()
      const running = flights.run(['a', 'b'], 7, async (share) => {
        for (const key of shared) share(key, true)
        await finish.promise
        return 'done'
      })
      const joined = { a: flights.get('a'), b: flights.get('b') }

      expect([joined.a?.owner, joined.b?.owner]).toEqual([7, 7])
      finish.resolve(undefined)
      expect(await running).toBe('done')
      expect({ a: await joined.a?.done, b: await joined.b?.done }).toEqual(answers)
      expect([flights.get('a'), flights.get('b')]).toEqual([undefined, undefined])
    },
  )

  it('keeps a newer flight on a key when an older flight on the same key ends', async () => {
    const flights = new InFlight<boolean>()
    const older = Promise.withResolvers<undefined>()
    const newer = Promise.withResolvers<undefined>()
    const first = flights.run(['a'], 1, () => older.promise)
    const second = flights.run(['a'], 2, () => newer.promise)

    older.resolve(undefined)
    await first
    expect(flights.get('a')?.owner).toBe(2)
    newer.resolve(undefined)
    await second
    expect(flights.get('a')).toBeUndefined()
  })
})
