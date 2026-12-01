import { describe, expect, it } from 'vitest'
import { longestBody, versionBodyOf } from '../src/server/documents.ts'

describe("what a visitor sends about the demo's documents", () => {
  it('takes a version body of up to 4,000 characters, counting each code point once, with its line endings made plain', () => {
    expect(versionBodyOf('first line\r\nsecond\rthird')).toBe('first line\nsecond\nthird')
    expect(versionBodyOf('🔑'.repeat(longestBody))).toBe('🔑'.repeat(longestBody))
    expect(versionBodyOf('a'.repeat(longestBody + 1))).toBeUndefined()
  })

  it('refuses a body that is empty, only blank, holds a NUL Postgres cannot store, or is not text at all', () => {
    expect(['', ' \n\t ', 'before\0after', null, 7].map(versionBodyOf)).toEqual(new Array<undefined>(5).fill(undefined))
  })
})
