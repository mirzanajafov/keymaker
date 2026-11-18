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

export function templateName(world: string): string {
  return `keymaker_world_${world.replaceAll('-', '_')}`
}

export async function buildTemplate(adminUrl: string, name: string, load: (databaseUrl: string) => Promise<void>): Promise<string> {
  const existing = await onAdmin(adminUrl, 'SELECT 1 FROM pg_database WHERE datname = $1', [name])
  if (existing.length > 0) throw new Error(`the template ${name} exists already, and a template is built only once`)
  await onAdmin(adminUrl, `CREATE DATABASE ${pg.escapeIdentifier(name)}`)
  const url = databaseUrl(adminUrl, name)
  await migrate(url)
  await load(url)
  await onAdmin(adminUrl, `ALTER DATABASE ${pg.escapeIdentifier(name)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`)
  return url
}

export async function cloneWorld(adminUrl: string, template: string, name: string): Promise<string> {
  await onAdmin(adminUrl, 'CHECKPOINT')
  await onAdmin(adminUrl, `CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE ${pg.escapeIdentifier(template)}`)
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
  await app.listen({ port: 0, host: '127.0.0.1' })
  try {
    await loadThroughWrite(await app.getUrl(), builderToken, tuples)
  } finally {
    await app.close()
  }
}

export async function loadOrg(databaseUrl: string, seed: number, sizes?: OrgSizes): Promise<void> {
  await copyIntoTuples(databaseUrl, orgWorld(seed, sizes))
}
