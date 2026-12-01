import { encodeZookie } from '@keymaker/zookie'
import { describe, expect, it } from 'vitest'
import { fresher } from '../src/server/written.ts'

const at = (epoch: number, revision: bigint): string => encodeZookie({ epoch, revision })

describe('the fresher of two zookies', () => {
  it('goes by the revision inside one epoch and by the epoch across two', () => {
    expect([fresher(at(1, 41n), at(1, 42n)), fresher(at(1, 42n), at(1, 41n))]).toEqual([at(1, 42n), at(1, 42n)])
    expect([fresher(at(2, 1n), at(1, 900n)), fresher(at(1, 900n), at(2, 1n))]).toEqual([at(2, 1n), at(2, 1n)])
  })
})
