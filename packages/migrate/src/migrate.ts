import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'

const migrationName = /^\d{4}_[a-z0-9_]+\.sql$/
const lockNotAvailable = '55P03'

interface Migration {
  name: string
  sql: string
  checksum: string
}

interface MigrateOptions {
  directory: string
  schema: string
  lockWaitMs?: number
}

async function readMigrations(directory: string): Promise<Migration[]> {
  const names = (await readdir(directory)).sort()
  for (const [index, name] of names.entries()) {
    if (!migrationName.test(name)) throw new Error(`${join(directory, name)} is not a migration, whose name looks like 0001_name.sql`)
    const previous = names[index - 1]
    if (previous?.slice(0, 4) === name.slice(0, 4)) throw new Error(`migrations ${previous} and ${name} share the number ${name.slice(0, 4)}`)
  }
  return Promise.all(
    names.map(async (name) => {
      const sql = (await readFile(join(directory, name), 'utf8')).replaceAll('\r\n', '\n')
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
    }),
  )
}

function pendingMigrations(migrations: Migration[], applied: Map<string, string>): Migration[] {
  const known = new Set(migrations.map(({ name }) => name))
  const unknown = [...applied.keys()].filter((name) => !known.has(name))
  if (unknown.length > 0) throw new Error(`the database has applied ${unknown.join(', ')}, which this build does not have`)
  for (const { name, checksum } of migrations) {
    const appliedChecksum = applied.get(name)
    if (appliedChecksum !== undefined && appliedChecksum !== checksum) throw new Error(`migration ${name} has changed since it was applied`)
  }
  const pending = migrations.filter(({ name }) => !applied.has(name))
  const [firstPending] = pending
  const newestApplied = [...applied.keys()].sort().at(-1)
  if (firstPending && newestApplied !== undefined && firstPending.name < newestApplied) {
    throw new Error(`migration ${firstPending.name} sorts before ${newestApplied}, which is already applied, so it cannot run in order`)
  }
  return pending
}

async function takeLock(client: pg.Client, schema: string, waitMs: number): Promise<void> {
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [`${schema}.schema_migrations`])
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === lockNotAvailable) {
      throw new Error(`the migration lock was busy for ${String(waitMs)} ms, so another process is still migrating this database`, { cause: error })
    }
    throw error
  }
}

async function apply(client: pg.Client, ledger: string, { name, sql, checksum }: Migration): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query(sql)
    await client.query(`INSERT INTO ${ledger} (name, checksum) VALUES ($1, $2)`, [name, checksum])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw new Error(`migration ${name} failed`, { cause: error })
  }
}

export async function migrate(databaseUrl: string, { directory, schema, lockWaitMs = 10_000 }: MigrateOptions): Promise<string[]> {
  const migrations = await readMigrations(directory)
  const client = new pg.Client({ connectionString: databaseUrl, lock_timeout: lockWaitMs })
  client.on('error', () => undefined)
  await client.connect()
  const quotedSchema = client.escapeIdentifier(schema)
  const ledger = `${quotedSchema}.schema_migrations`
  try {
    await takeLock(client, schema, lockWaitMs)
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quotedSchema}`)
    await client.query(`CREATE TABLE IF NOT EXISTS ${ledger} (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
    const { rows } = await client.query<{ name: string; checksum: string }>(`SELECT name, checksum FROM ${ledger}`)
    const pending = pendingMigrations(migrations, new Map(rows.map((row) => [row.name, row.checksum])))
    for (const migration of pending) await apply(client, ledger, migration)
    return pending.map(({ name }) => name)
  } finally {
    await client.end()
  }
}
