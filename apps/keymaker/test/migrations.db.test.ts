import { mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate } from '@keymaker/migrate'
import { anEmptyDatabase, queryRows } from '@keymaker/test-support/databases'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { migrate as migrateTheService } from '../src/store/migrations.ts'

const createFolders = 'CREATE TABLE folders (name text PRIMARY KEY)'
const schema = 'public'

async function aMigrationsDirectory(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'keymaker-migrations-'))
  onTestFinished(() => rm(directory, { recursive: true }))
  await addMigrations(directory, files)
  return directory
}

async function addMigrations(directory: string, files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(([name, sql]) => writeFile(join(directory, name), sql)))
}

async function appliedNames(url: string): Promise<string[]> {
  const rows = await queryRows<{ name: string }>(url, 'SELECT name FROM schema_migrations ORDER BY name')
  return rows.map((row) => row.name)
}

async function bookkeepingTable(url: string): Promise<string | null> {
  const [row] = await queryRows<{ table: string | null }>(url, "SELECT to_regclass('schema_migrations')::text AS table")
  return row?.table ?? null
}

describe('migrations', () => {
  it('applies the files in name order, and on later runs only the files added since', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0002_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
      '0001_create_folders.sql': createFolders,
    })

    expect(await migrate(url, { directory, schema })).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
    await addMigrations(directory, { '0003_add_drafts.sql': "INSERT INTO folders (name) VALUES ('drafts')" })
    expect(await migrate(url, { directory, schema })).toEqual(['0003_add_drafts.sql'])
    expect(await migrate(url, { directory, schema })).toEqual([])

    expect(await queryRows(url, 'SELECT name FROM folders ORDER BY name')).toEqual([{ name: 'drafts' }, { name: 'plans' }])
  })

  it('rolls back a failing file and stops there, keeping the files before it', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0002_add_plans_then_fail.sql': "INSERT INTO folders (name) VALUES ('plans'); SELECT 1 / 0",
      '0003_create_documents.sql': 'CREATE TABLE documents (name text PRIMARY KEY)',
    })

    await expect(migrate(url, { directory, schema })).rejects.toThrow('migration 0002_add_plans_then_fail.sql failed')

    expect(await appliedNames(url)).toEqual(['0001_create_folders.sql'])
    expect(await queryRows(url, 'SELECT name FROM folders')).toEqual([])
    expect(await queryRows(url, "SELECT to_regclass('documents') AS documents")).toEqual([{ documents: null }])
  })

  it('reports the failing file and its cause when the connection dies inside it', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_lose_the_connection.sql': 'SELECT pg_terminate_backend(pg_backend_pid())' })

    const failure = migrate(url, { directory, schema })

    await expect(failure).rejects.toThrow('migration 0001_lose_the_connection.sql failed')
    await expect(failure).rejects.toHaveProperty('cause.code', '57P01')
  })

  it('refuses to run when a file was edited after it was applied', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders })
    await migrate(url, { directory, schema })

    await addMigrations(directory, { '0001_create_folders.sql': `${createFolders}, parent text` })

    await expect(migrate(url, { directory, schema })).rejects.toThrow('migration 0001_create_folders.sql has changed since it was applied')
  })

  it('treats a file applied with CRLF line endings as unchanged once checkout rewrites them to LF', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': `${createFolders};\r\nINSERT INTO folders (name) VALUES ('plans');\r\n` })
    await migrate(url, { directory, schema })

    await addMigrations(directory, { '0001_create_folders.sql': `${createFolders};\nINSERT INTO folders (name) VALUES ('plans');\n` })

    expect(await migrate(url, { directory, schema })).toEqual([])
  })

  it('refuses to start when the database has applied a file this build does not have, so a renamed file never runs twice', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders })
    await migrate(url, { directory, schema })

    await rename(join(directory, '0001_create_folders.sql'), join(directory, '0001_make_folders.sql'))

    await expect(migrate(url, { directory, schema })).rejects.toThrow('the database has applied 0001_create_folders.sql, which this build does not have')
    expect(await appliedNames(url)).toEqual(['0001_create_folders.sql'])
  })

  it('refuses a new file that sorts before one already applied, naming both', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0003_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
    })
    await migrate(url, { directory, schema })

    await addMigrations(directory, { '0002_add_drafts.sql': "INSERT INTO folders (name) VALUES ('drafts')" })

    await expect(migrate(url, { directory, schema })).rejects.toThrow('migration 0002_add_drafts.sql sorts before 0003_add_plans.sql, which is already applied')
    expect(await queryRows(url, 'SELECT name FROM folders')).toEqual([{ name: 'plans' }])
  })

  it('refuses a file whose name does not give its place in the order, before touching the database', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders, 'create_documents.sql': '' })

    await expect(migrate(url, { directory, schema })).rejects.toThrow(/create_documents\.sql is not a migration/)

    expect(await bookkeepingTable(url)).toBeNull()
  })

  it('refuses two files with the same number, before touching the database', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0002_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
      '0002_add_drafts.sql': "INSERT INTO folders (name) VALUES ('drafts')",
    })

    await expect(migrate(url, { directory, schema })).rejects.toThrow('migrations 0002_add_drafts.sql and 0002_add_plans.sql share the number 0002')

    expect(await bookkeepingTable(url)).toBeNull()
  })

  it('applies each file once when two services start at the same time', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0002_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
    })

    const [first, second] = await Promise.all([migrate(url, { directory, schema }), migrate(url, { directory, schema })])

    expect([...first, ...second].sort()).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
    expect(await appliedNames(url)).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
  })

  it("fails the start with a busy lock when another session holds the schema's migration lock, and lets another schema migrate", async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders })
    const holder = new pg.Client(url)
    await holder.connect()
    onTestFinished(() => holder.end())
    await holder.query("SELECT pg_advisory_lock(hashtext('public.schema_migrations'))")

    await expect(migrate(url, { directory, schema, lockWaitMs: 200 })).rejects.toThrow('the migration lock was busy for 200 ms')

    expect(await bookkeepingTable(url)).toBeNull()
    expect(await migrate(url, { directory, schema: 'demo', lockWaitMs: 200 })).toEqual(['0001_create_folders.sql'])
  })

  it('keeps a ledger in each schema, so two apps migrate one database side by side and both run again cleanly', async () => {
    const url = await anEmptyDatabase()
    const service = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders })
    const demo = await aMigrationsDirectory({ '0001_create_sandboxes.sql': 'CREATE TABLE demo.sandboxes (id text PRIMARY KEY)' })

    expect(await migrate(url, { directory: service, schema: 'public' })).toEqual(['0001_create_folders.sql'])
    expect(await migrate(url, { directory: demo, schema: 'demo' })).toEqual(['0001_create_sandboxes.sql'])
    expect(await migrate(url, { directory: service, schema: 'public' })).toEqual([])
    expect(await migrate(url, { directory: demo, schema: 'demo' })).toEqual([])
    expect(await queryRows(url, 'SELECT name FROM demo.schema_migrations')).toEqual([{ name: '0001_create_sandboxes.sql' }])
  })

  it("applies the repository's own migrations to an empty database, which starts at revision 0", async () => {
    const url = await anEmptyDatabase()
    const committed = await readdir(new URL('../migrations/', import.meta.url))

    expect(await migrateTheService(url)).toEqual(committed.sort())
    expect(await queryRows(url, 'SELECT rev FROM revision_head')).toEqual([{ rev: '0' }])
  })
})
