import { fileURLToPath } from 'node:url'
import { createApp } from '@keymaker/service/bootstrap'
import type { Config } from '@keymaker/service/config'
import { aConfig, serviceToken } from '@keymaker/service/test-support/apps'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { queryRows } from '@keymaker/test-support/databases'
import pg from 'pg'
import { onTestFinished } from 'vitest'
import { Documents } from '../../src/server/documents.ts'
import { Groups } from '../../src/server/groups.ts'
import { Keymaker, type TupleUpdate } from '../../src/server/keymaker.ts'
import { migrateDemo } from '../../src/server/migrations.ts'
import type { Person } from '../../src/server/people.ts'
import { Race } from '../../src/server/race.ts'
import { type Sandbox, Sandboxes } from '../../src/server/sandboxes.ts'
import { seedObjects } from '../../src/server/seed.ts'
import { Sharing } from '../../src/server/sharing.ts'

const demoMigrations = fileURLToPath(new URL('../../migrations/', import.meta.url))

export interface Demo {
  sandboxes: Sandboxes
  documents: Documents
  groups: Groups
  sharing: Sharing
  race: Race
  keymaker: Keymaker
  url: string
  pool: pg.Pool
  keymakerUrl: string
}

export async function aDemo({ liveLimit, service = {} }: { liveLimit?: number; service?: Partial<Config> } = {}): Promise<Demo> {
  const url = await aMigratedDatabase()
  await migrateDemo(url, demoMigrations)
  const app = await createApp(aConfig(url, service))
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
    sharing: new Sharing(pool, keymaker),
    race: new Race(pool, keymaker),
    keymaker,
    url,
    pool,
    keymakerUrl,
  }
}

export const teams = Array.from({ length: 27 }, (_, place) => `team-${String(place + 1)}`)

export async function aSandboxOfThirtyGroups(demo: Demo): Promise<Sandbox> {
  const { sandbox } = await aSandbox(demo)
  for (const team of teams) {
    const created = await demo.groups.create(sandbox, team)
    if (created !== 'changed') throw new Error(`creating group ${team} answered ${created}`)
  }
  return sandbox
}

export const nesting = (sandbox: string, outer: string, inner: string): string => `group:${sandbox}/${outer}#member@group:${sandbox}/${inner}#member`

export class HoldingItsFirstWrite extends Keymaker {
  readonly writing = Promise.withResolvers<undefined>()
  readonly released = Promise.withResolvers<undefined>()
  private holding = true

  override async write(updates: readonly TupleUpdate[]): Promise<string> {
    if (this.holding) {
      this.holding = false
      this.writing.resolve(undefined)
      await this.released.promise
    }
    return super.write(updates)
  }
}

export class RefusingWrites extends Keymaker {
  override write(): Promise<string> {
    return Promise.reject(new Error('keymaker refused the write'))
  }
}

export async function aSandbox(demo: Demo): Promise<{ token: string; sandbox: Sandbox }> {
  const token = await demo.sandboxes.open()
  const sandbox = await demo.sandboxes.ofSession(token)
  if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
  return { token, sandbox }
}

export const acting = (sandbox: Sandbox, actingAs: Person): Sandbox => ({ ...sandbox, actingAs })

export async function afterItsWrites(demo: Demo, token: string): Promise<Sandbox> {
  const sandbox = await demo.sandboxes.ofSession(token)
  if (sandbox === undefined) throw new Error('the session should still reach its sandbox')
  return sandbox
}

export async function untilOneWaitsOnALockOr(demo: Demo, done: Promise<unknown>): Promise<void> {
  const second = { settled: false }
  const stop = () => {
    second.settled = true
  }
  done.then(stop, stop)
  while (!second.settled) {
    const { rows } = await demo.pool.query<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    )
    if ((rows[0]?.waiting ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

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
  return (await Promise.all(seedObjects(sandbox).map(async (object) => (await keymaker.tuplesOn(object)).tuples))).flat().sort()
}

export async function idleFor(url: string, sandbox: string, interval: string): Promise<void> {
  await queryRows(url, `UPDATE demo.sandboxes SET last_request_at = now() - interval '${interval}' WHERE id = '${sandbox}'`)
}
