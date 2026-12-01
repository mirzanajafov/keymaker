import { migrate } from '@keymaker/migrate'
import { migrationsDirectory } from '@keymaker/service/store/migrations'
import pg from 'pg'
import { copyIntoTuples, loadThroughWrite } from './load.ts'
import { type OrgSizes, orgWorld, type SmallWorld } from './worlds.ts'

export function databaseUrl(adminUrl: string, name: string): string {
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

export function bPrototypeTemplateName(world: string): string {
  return templateName(`b-prototype-${world}`)
}

export function spiceDbTemplateName(world: string): string {
  return templateName(`spicedb-${world}`)
}

export interface BuildTarget {
  name: string
  url: string
}

export interface ServiceForLoading {
  start(target: BuildTarget): Promise<string>
  stop(): Promise<void>
}

export function loadThroughService(service: ServiceForLoading, serviceToken: string, { tuples }: SmallWorld): (target: BuildTarget) => Promise<void> {
  return async (target) => {
    try {
      await loadThroughWrite(await service.start(target), serviceToken, tuples)
    } finally {
      await service.stop()
    }
  }
}

export async function buildTemplate(adminUrl: string, name: string, load: (target: BuildTarget) => Promise<void>): Promise<void> {
  const existing = await onAdmin(adminUrl, 'SELECT 1 FROM pg_database WHERE datname = $1', [name])
  if (existing.length > 0) throw new Error(`the template ${name} exists already, and a template is built only once`)
  const building = `${name}_building`
  await dropBuild(adminUrl, building)
  await onAdmin(adminUrl, `CREATE DATABASE ${pg.escapeIdentifier(building)}`)
  try {
    const url = databaseUrl(adminUrl, building)
    await load({ name: building, url })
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

export async function templates(adminUrl: string): Promise<{ name: string; bytes: number }[]> {
  return onAdmin(
    adminUrl,
    'SELECT datname AS name, pg_database_size(datname)::float8 AS bytes FROM pg_database WHERE datistemplate AND starts_with(datname, $1) ORDER BY datname',
    [templatePrefix],
  )
}

export async function loadOrg(databaseUrl: string, seed: number, sizes?: OrgSizes): Promise<void> {
  await migrate(databaseUrl, { directory: migrationsDirectory })
  await copyIntoTuples(databaseUrl, orgWorld(seed, sizes))
}
