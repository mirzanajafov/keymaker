import { describe, expect, it } from 'vitest'
import { Lru } from '../src/check/lru.ts'

describe('the LRU', () => {
  it('evicts the least recently used entry once it is over capacity', () => {
    const lru = new Lru<number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    lru.get('a')
    lru.set('c', 3)

    expect([lru.get('a'), lru.get('b'), lru.get('c')]).toEqual([1, undefined, 3])
  })

  it('bounds the total weight, so one heavy entry pushes out several light ones', () => {
    const lru = new Lru<string[]>(5, (list) => list.length)
    lru.set('a', ['1'])
    lru.set('b', ['1', '2'])
    lru.set('c', ['1', '2', '3', '4'])

    expect([lru.get('a'), lru.get('b'), lru.get('c')]).toEqual([undefined, undefined, ['1', '2', '3', '4']])
  })

  it('keeps a stored false, which is an answer and not a miss', () => {
    const lru = new Lru<boolean>(1)
    lru.set('denied', false)

    expect(lru.get('denied')).toBe(false)
  })
})
