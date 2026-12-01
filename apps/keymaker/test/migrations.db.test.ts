import { readdir } from 'node:fs/promises'
import { anEmptyDatabase, queryRows } from '@keymaker/test-support/databases'
import { describe, expect, it } from 'vitest'
import { migrate } from '../src/store/migrations.ts'

describe("the service's migrations", () => {
  it("applies the repository's own migrations to an empty database, which starts at revision 0", async () => {
    const url = await anEmptyDatabase()
    const committed = await readdir(new URL('../migrations/', import.meta.url))

    expect(await migrate(url)).toEqual(committed.sort())
    expect(await queryRows(url, 'SELECT rev FROM revision_head')).toEqual([{ rev: '0' }])
  })
})
