import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { migrate } from '../src/store/migrations.ts'
import { anEmptyDatabase, queryRows } from './support/databases.ts'

const createFolders = 'CREATE TABLE folders (name text PRIMARY KEY)'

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

describe('migrations', () => {
  it('applies the files in name order, and on later runs only the files added since', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0002_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
      '0001_create_folders.sql': createFolders,
    })

    expect(await migrate(url, directory)).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
    await addMigrations(directory, { '0003_add_drafts.sql': "INSERT INTO folders (name) VALUES ('drafts')" })
    expect(await migrate(url, directory)).toEqual(['0003_add_drafts.sql'])
    expect(await migrate(url, directory)).toEqual([])

    expect(await queryRows(url, 'SELECT name FROM folders ORDER BY name')).toEqual([{ name: 'drafts' }, { name: 'plans' }])
  })

  it('rolls back a failing file and stops there, keeping the files before it', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0002_add_plans_then_fail.sql': "INSERT INTO folders (name) VALUES ('plans'); SELECT 1 / 0",
      '0003_create_documents.sql': 'CREATE TABLE documents (name text PRIMARY KEY)',
    })

    await expect(migrate(url, directory)).rejects.toThrow('migration 0002_add_plans_then_fail.sql failed')

    expect(await appliedNames(url)).toEqual(['0001_create_folders.sql'])
    expect(await queryRows(url, 'SELECT name FROM folders')).toEqual([])
    expect(await queryRows(url, "SELECT to_regclass('documents') AS documents")).toEqual([{ documents: null }])
  })

  it('refuses to run when a file was edited after it was applied', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders })
    await migrate(url, directory)

    await addMigrations(directory, { '0001_create_folders.sql': `${createFolders}, parent text` })

    await expect(migrate(url, directory)).rejects.toThrow('migration 0001_create_folders.sql has changed since it was applied')
  })

  it('refuses a file whose name does not give its place in the order, before touching the database', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({ '0001_create_folders.sql': createFolders, 'create_documents.sql': '' })

    await expect(migrate(url, directory)).rejects.toThrow(/create_documents\.sql is not a migration/)

    expect(await queryRows(url, "SELECT to_regclass('schema_migrations') AS bookkeeping")).toEqual([{ bookkeeping: null }])
  })

  it('applies each file once when two services start at the same time', async () => {
    const url = await anEmptyDatabase()
    const directory = await aMigrationsDirectory({
      '0001_create_folders.sql': createFolders,
      '0002_add_plans.sql': "INSERT INTO folders (name) VALUES ('plans')",
    })

    const [first, second] = await Promise.all([migrate(url, directory), migrate(url, directory)])

    expect([...first, ...second].sort()).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
    expect(await appliedNames(url)).toEqual(['0001_create_folders.sql', '0002_add_plans.sql'])
  })

  it("applies the repository's own migrations to an empty database, which starts at revision 0", async () => {
    const url = await anEmptyDatabase()
    const committed = await readdir(new URL('../migrations/', import.meta.url))

    expect(await migrate(url)).toEqual(committed.sort())
    expect(await queryRows(url, 'SELECT rev FROM revision_head')).toEqual([{ rev: '0' }])
  })
})
