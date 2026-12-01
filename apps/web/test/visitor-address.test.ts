import { describe, expect, it } from 'vitest'
import { visitorAddress } from '../src/server/visitor-address.ts'

describe("the visitor's address", () => {
  const from = (forwardedFor?: string) => visitorAddress(new Headers(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }))

  it('is the rightmost X-Forwarded-For entry, the one the edge wrote, and never a forged one to its left', () => {
    expect(from('203.0.113.9')).toBe('203.0.113.9')
    expect(from('10.0.0.1, 203.0.113.9')).toBe('203.0.113.9')
    expect(from('1.2.3.4,2001:db8::7')).toBe('2001:db8::7')
  })

  it('is missing without the header or with an entry that is not an address', () => {
    expect(from()).toBeUndefined()
    expect(from('')).toBeUndefined()
    expect(from('203.0.113.9, unknown')).toBeUndefined()
    expect(from('203.0.113.9, 203.0.113.9:443')).toBeUndefined()
  })
})
