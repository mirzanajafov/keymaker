import { createApp } from '@keymaker/service/bootstrap'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { migrate } from '@keymaker/service/store/migrations'
import pg from 'pg'
import { copyIntoTuples, loadThroughWrite } from './load.ts'
import { type OrgSizes, orgWorld, type SmallWorld } from './worlds.ts'

const builderToken = 'bench-template-builder-token-not-a-secret'

function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

async function onAdmin<Row extends pg.QueryResultRow>(adminUrl: string, sql: string, params: unknown[] = []): Promise<Row[]> {
  const client = new pg.Client(adminUrl)
  await client.connect()
  try {
    return (await client.query<Row>(sql, params)).rows
  } finally {
    await client.end()
  }
}

export async function buildTemplate(adminUrl: string, name: string, load: (databaseUrl: string) => Promise<void>): Promise<void> {
  const existing = await onAdmin(adminUrl, 'SELECT 1 FROM pg_database WHERE datname = $1', [name])
  if (existing.length > 0) throw new Error(`the template ${name} exists already, and a template is built only once`)
  const building = `${name}_building`
  await dropBuild(adminUrl, building)
  await onAdmin(adminUrl, `CREATE DATABASE ${pg.escapeIdentifier(building)}`)
  try {
    const url = databaseUrl(adminUrl, building)
    await migrate(url)
    await load(url)
    await onAdmin(url, 'VACUUM (FREEZE, ANALYZE)')
    await onAdmin(adminUrl, `ALTER DATABASE ${pg.escapeIdentifier(building)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`)
    await onAdmin(adminUrl, `ALTER DATABASE ${pg.escapeIdentifier(building)} RENAME TO ${pg.escapeIdentifier(name)}`)
  } catch (error) {
    await dropBuild(adminUrl, building).catch(() => undefined)
    throw error
  }
}

async function dropBuild(adminUrl: string, building: string): Promise<void> {
  const [found] = await onAdmin<{ datistemplate: boolean }>(adminUrl, 'SELECT datistemplate FROM pg_database WHERE datname = $1', [building])
  if (found?.datistemplate) await onAdmin(adminUrl, `ALTER DATABASE ${pg.escapeIdentifier(building)} WITH IS_TEMPLATE false`)
  if (found) await onAdmin(adminUrl, `DROP DATABASE ${pg.escapeIdentifier(building)} WITH (FORCE)`)
}

export async function cloneWorld(adminUrl: string, template: string, name: string): Promise<string> {
  const [found] = await onAdmin<{ datistemplate: boolean }>(adminUrl, 'SELECT datistemplate FROM pg_database WHERE datname = $1', [template])
  if (found?.datistemplate !== true) throw new Error(`${template} is not a finished template`)
  await onAdmin(adminUrl, `CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE ${pg.escapeIdentifier(template)} STRATEGY = FILE_COPY`)
  return databaseUrl(adminUrl, name)
}

export async function loadSmallWorld(databaseUrl: string, { tuples }: SmallWorld): Promise<void> {
  const app = await createApp({
    port: 0,
    databaseUrl,
    serviceToken: builderToken,
    schemaFile: documentsSchemaFile,
    quantumMs: 1000,
    indexFullReadTimeoutMs: 60_000,
    gcWindowMs: 3_600_000,
    gcSweepMs: 3_600_000,
    checkCaches: true,
    groupIndex: true,
  })
  try {
    await app.listen({ port: 0, host: '127.0.0.1' })
    await loadThroughWrite(await app.getUrl(), builderToken, tuples)
  } finally {
    await app.close()
  }
}

export async function loadOrg(databaseUrl: string, seed: number, sizes?: OrgSizes): Promise<void> {
  await copyIntoTuples(databaseUrl, orgWorld(seed, sizes))
}
