import { migrate } from '@keymaker/service/store/migrations'
import pg from 'pg'
import { copyIntoTuples } from './load.ts'
import { type OrgSizes, orgWorld } from './worlds.ts'

function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

export async function onAdmin<Row extends pg.QueryResultRow>(adminUrl: string, sql: string, params: unknown[] = []): Promise<Row[]> {
  const client = new pg.Client(adminUrl)
  await client.connect()
  try {
    return (await client.query<Row>(sql, params)).rows
  } finally {
    await client.end()
  }
}

const templatePrefix = 'keymaker_world_'

export function templateName(world: string): string {
  return `${templatePrefix}${world.replaceAll('-', '_')}`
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

export async function templates(adminUrl: string): Promise<{ name: string; bytes: number }[]> {
  return onAdmin(
    adminUrl,
    'SELECT datname AS name, pg_database_size(datname)::float8 AS bytes FROM pg_database WHERE datistemplate AND starts_with(datname, $1) ORDER BY datname',
    [templatePrefix],
  )
}

export async function loadOrg(databaseUrl: string, seed: number, sizes?: OrgSizes): Promise<void> {
  await copyIntoTuples(databaseUrl, orgWorld(seed, sizes))
}
