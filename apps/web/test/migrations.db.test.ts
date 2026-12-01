import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { anEmptyDatabase, queryRows } from '@keymaker/test-support/databases'
import { describe, expect, it } from 'vitest'
import { migrateDemo } from '../src/server/migrations.ts'

const directory = fileURLToPath(new URL('../migrations/', import.meta.url))

describe("the demo's migrations", () => {
  it('put every table and index in the demo schema, since the runner sets no search_path and each statement names it', async () => {
    const url = await anEmptyDatabase()
    const committed = (await readdir(directory)).sort()

    expect(await migrateDemo(url, directory)).toEqual(committed)
    expect(
      await queryRows(
        url,
        "SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('demo', 'pg_catalog', 'information_schema', 'pg_toast')",
      ),
    ).toEqual([])
    expect(await queryRows(url, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'demo' ORDER BY table_name")).toEqual([
      { name: 'documents' },
      { name: 'sandbox_objects' },
      { name: 'sandboxes' },
      { name: 'schema_migrations' },
      { name: 'sessions' },
      { name: 'versions' },
    ])
  })
})
