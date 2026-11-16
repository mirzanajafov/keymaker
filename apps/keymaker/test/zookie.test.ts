import { describe, expect, it } from 'vitest'
import { decodeZookie, encodeZookie } from '../src/check/zookie.ts'

describe('a zookie', () => {
  it('carries the epoch and the revision through its text form', () => {
    const zookie = { epoch: 3, revision: 9_007_199_254_740_993n }

    expect(decodeZookie(encodeZookie(zookie))).toEqual(zookie)
    expect(encodeZookie(zookie)).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it.each([
    { what: 'an empty string', text: '' },
    { what: 'a token of the wrong length', text: encodeZookie({ epoch: 1, revision: 1n }).slice(0, -2) },
    { what: 'another version', text: Buffer.from([2, ...Buffer.alloc(12)]).toString('base64url') },
    { what: 'padded base64', text: `${encodeZookie({ epoch: 1, revision: 1n })}==` },
    { what: 'characters outside base64url', text: 'not a zookie at all!' },
  ])('refuses $what', ({ text }) => {
    expect(() => decodeZookie(text)).toThrow(expect.objectContaining({ code: 'invalid_argument' }))
  })
})
