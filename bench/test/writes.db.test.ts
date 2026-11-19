import { adminUrl } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase, aStore, create } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { walCounters } from '../src/writes.ts'

describe("Postgres's WAL counters", () => {
  it('read the bytes written and the WAL flushes from Postgres 18, and both grow with a committed write', async () => {
    const store = aStore(await aMigratedDatabase())
    const before = await walCounters(adminUrl)

    for (let write = 0; write < 5; write += 1) await store.write([create(`document:wal-${String(write)}#viewer@user:writer`)])
    const after = await walCounters(adminUrl)

    expect(after.bytes).toBeGreaterThan(before.bytes)
    expect(after.flushes).toBeGreaterThanOrEqual(before.flushes + 5)
  })
})
