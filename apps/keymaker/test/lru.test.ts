import { describe, expect, it } from 'vitest'
import { Lru } from '../src/check/lru.ts'
import { Random } from './support/random.ts'

class ReferenceLru {
  private order: { key: string; value: string[] }[] = []

  constructor(private readonly capacity: number) {}

  get(key: string): string[] | undefined {
    const entry = this.order.find((held) => held.key === key)
    if (!entry) return undefined
    this.order = [...this.order.filter((held) => held !== entry), entry]
    return entry.value
  }

  set(key: string, value: string[]): void {
    this.order = this.order.filter((held) => held.key !== key)
    if (value.length > this.capacity) return
    this.order.push({ key, value })
    while (this.order.reduce((total, held) => total + held.value.length, 0) > this.capacity) this.order.shift()
  }
}

describe('the LRU', () => {
  it('evicts the least recently used entry once it is over capacity', () => {
    const lru = new Lru<number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    lru.get('a')
    lru.set('c', 3)

    expect([lru.get('a'), lru.get('b'), lru.get('c')]).toEqual([1, undefined, 3])
  })

  it('counts every entry it evicted to stay under capacity, and none for a re-set or a get', () => {
    const lru = new Lru<number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    lru.set('b', 3)
    lru.get('a')

    expect(lru.evictions).toBe(0)

    lru.set('c', 4)
    lru.set('d', 5)

    expect(lru.evictions).toBe(2)
  })

  it('bounds the total weight, so one heavy entry pushes out several light ones', () => {
    const lru = new Lru<string[]>(5, (list) => list.length)
    lru.set('a', ['1'])
    lru.set('b', ['1', '2'])
    lru.set('c', ['1', '2', '3', '4'])

    expect([lru.get('a'), lru.get('b'), lru.get('c')]).toEqual([undefined, undefined, ['1', '2', '3', '4']])
  })

  it('reports its entries, their weight and the items they hold apart, through re-sets and evictions', () => {
    const lru = new Lru<string[]>(
      6,
      (list) => Math.max(1, list.length),
      (list) => list.length,
    )
    lru.set('a', [])
    lru.set('b', ['1', '2'])
    lru.set('b', ['1', '2', '3'])
    lru.set('c', ['1', '2'])
    expect([lru.count, lru.weight, lru.items]).toEqual([3, 6, 5])

    lru.set('d', ['1'])
    expect([lru.count, lru.weight, lru.items]).toEqual([3, 6, 6])
  })

  it("stores nothing and evicts nothing for a value heavier than its whole capacity, and drops that key's older value", () => {
    const lru = new Lru<string[]>(3, (list) => list.length)
    lru.set('a', ['1'])
    lru.set('b', ['1', '2'])
    lru.set('wide', ['1', '2', '3', '4'])

    expect([lru.get('a'), lru.get('b'), lru.get('wide')]).toEqual([['1'], ['1', '2'], undefined])
    expect([lru.count, lru.weight, lru.evictions]).toEqual([2, 3, 0])

    lru.set('a', ['1', '2', '3', '4'])

    expect([lru.get('a'), lru.get('b')]).toEqual([undefined, ['1', '2']])
    expect([lru.count, lru.weight, lru.evictions]).toEqual([1, 2, 0])
  })

  it('keeps a stored false, which is an answer and not a miss', () => {
    const lru = new Lru<boolean>(1)
    lru.set('denied', false)

    expect(lru.get('denied')).toBe(false)
  })

  it('makes a key set again the most recently used and counts its new weight', () => {
    const lru = new Lru<string[]>(4, (list) => list.length)
    lru.set('a', ['1'])
    lru.set('b', ['1'])
    lru.set('c', ['1'])
    lru.set('a', ['1', '2'])
    lru.set('d', ['1'])

    expect([lru.get('a'), lru.get('b'), lru.get('c'), lru.get('d')]).toEqual([['1', '2'], undefined, ['1'], ['1']])
  })

  it.each([
    [1, 1],
    [2, 3],
    [3, 5],
    [4, 8],
    [5, 12],
  ])('answers every get like a plain reference LRU over random gets and sets, seed %i at capacity %i', (seed, capacity) => {
    const random = new Random(seed)
    const lru = new Lru<string[]>(capacity, (list) => list.length)
    const reference = new ReferenceLru(capacity)
    const answered: (string[] | undefined)[] = []
    const expected: (string[] | undefined)[] = []
    for (let step = 0; step < 2000; step += 1) {
      const key = `k${String(random.below(20))}`
      if (random.chance(0.5)) {
        answered.push(lru.get(key))
        expected.push(reference.get(key))
        continue
      }
      const value = Array.from({ length: 1 + random.below(5) }, (_, n) => `${String(step)}.${String(n)}`)
      lru.set(key, value)
      reference.set(key, value)
    }

    expect(answered).toEqual(expected)
    expect(expected.filter((value) => value !== undefined).length).toBeGreaterThan(0)
  })
})
