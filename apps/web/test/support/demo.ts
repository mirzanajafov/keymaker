import { fileURLToPath } from 'node:url'
import { createApp } from '@keymaker/service/bootstrap'
import { aConfig, serviceToken } from '@keymaker/service/test-support/apps'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { queryRows } from '@keymaker/test-support/databases'
import pg from 'pg'
import { onTestFinished } from 'vitest'
import { Documents } from '../../src/server/documents.ts'
import { Groups } from '../../src/server/groups.ts'
import { Keymaker } from '../../src/server/keymaker.ts'
import { migrateDemo } from '../../src/server/migrations.ts'
import { type Sandbox, Sandboxes } from '../../src/server/sandboxes.ts'
import { type Person, seedObjects } from '../../src/server/seed.ts'

const demoMigrations = fileURLToPath(new URL('../../migrations/', import.meta.url))

export interface Demo {
  sandboxes: Sandboxes
  documents: Documents
  groups: Groups
  keymaker: Keymaker
  url: string
  pool: pg.Pool
  keymakerUrl: string
}

export async function aDemo(liveLimit?: number): Promise<Demo> {
  const url = await aMigratedDatabase()
  await migrateDemo(url, demoMigrations)
  const app = await createApp(aConfig(url))
  onTestFinished(() => app.close())
  await app.listen({ port: 0, host: '127.0.0.1' })
  const keymakerUrl = await app.getUrl()
  const keymaker = new Keymaker(keymakerUrl, serviceToken)
  const pool = new pg.Pool({ connectionString: url })
  onTestFinished(() => pool.end())
  return {
    sandboxes: new Sandboxes(pool, keymaker, liveLimit),
    documents: new Documents(pool, keymaker),
    groups: new Groups(pool, keymaker),
    keymaker,
    url,
    pool,
    keymakerUrl,
  }
}

export async function aSandbox(demo: Demo): Promise<{ token: string; sandbox: Sandbox }> {
  const token = await demo.sandboxes.open()
  const sandbox = await demo.sandboxes.ofSession(token)
  if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
  return { token, sandbox }
}

export const acting = (sandbox: Sandbox, actingAs: Person): Sandbox => ({ ...sandbox, actingAs })

export async function aMinutePasses(url: string): Promise<void> {
  await queryRows(
    url,
    "UPDATE demo.sandboxes SET created_at = created_at - interval '61 seconds', last_request_at = last_request_at - interval '61 seconds', ended_at = ended_at - interval '61 seconds'",
  )
}

export async function sweepOverTwoMinutes(sandboxes: Sandboxes, url: string): Promise<Error[]> {
  await aMinutePasses(url)
  const marking = await sandboxes.sweep()
  await aMinutePasses(url)
  return [...marking, ...(await sandboxes.sweep())]
}

export async function tuplesOf(keymaker: Keymaker, sandbox: string): Promise<string[]> {
  return (await Promise.all(seedObjects(sandbox).map((object) => keymaker.tuplesOn(object)))).flat().sort()
}

export async function idleFor(url: string, sandbox: string, interval: string): Promise<void> {
  await queryRows(url, `UPDATE demo.sandboxes SET last_request_at = now() - interval '${interval}' WHERE id = '${sandbox}'`)
}
