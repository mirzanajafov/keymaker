import { adminUrl, queryRows } from '@keymaker/service/test-support/databases'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { until } from '@keymaker/service/test-support/until'
import { describe, expect, it } from 'vitest'
import { walCounters } from '../src/writes.ts'

describe("Postgres's WAL counters", () => {
  it('count the WAL bytes and a flush for every committed write once each writing backend has ended and published its stats', async () => {
    const url = await aMigratedDatabase()
    await queryRows(url, 'CREATE TABLE wal_probe (n int)')
    const before = await walCounters(adminUrl)

    for (let write = 0; write < 5; write += 1) await queryRows(url, 'INSERT INTO wal_probe VALUES (1)')

    await until(async () => (await walCounters(adminUrl)).flushes >= before.flushes + 5, 'five WAL flushes to be published', 3000)
    expect((await walCounters(adminUrl)).bytes).toBeGreaterThan(before.bytes)
  })
})
