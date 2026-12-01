import { describe, expect, it } from 'vitest'
import { documentNameOf, longestBody, versionBodyOf } from '../src/server/documents.ts'

describe("what a visitor sends about the demo's documents", () => {
  it('takes a document name only in the shape the seed gives one', () => {
    expect(['roadmap', 'plans-2027', 'a'.repeat(40)].map(documentNameOf)).toEqual(['roadmap', 'plans-2027', 'a'.repeat(40)])
    expect(['', 'Roadmap', '../budget', 'k7f2q9/roadmap', 'a'.repeat(41), 42, undefined].map(documentNameOf)).toEqual(new Array<undefined>(7).fill(undefined))
  })

  it('takes a version body of up to 4,000 characters, counting each code point once, with its line endings made plain', () => {
    expect(versionBodyOf('first line\r\nsecond\rthird')).toBe('first line\nsecond\nthird')
    expect(versionBodyOf('🔑'.repeat(longestBody))).toBe('🔑'.repeat(longestBody))
    expect(versionBodyOf('a'.repeat(longestBody + 1))).toBeUndefined()
  })

  it('refuses a body that is empty, only blank, holds a NUL Postgres cannot store, or is not text at all', () => {
    expect(['', ' \n\t ', 'before\0after', null, 7].map(versionBodyOf)).toEqual(new Array<undefined>(5).fill(undefined))
  })
})
