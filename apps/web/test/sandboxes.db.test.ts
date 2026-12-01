import { fileURLToPath } from 'node:url'
import { createApp } from '@keymaker/service/bootstrap'
import { aConfig, serviceToken } from '@keymaker/service/test-support/apps'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { queryRows } from '@keymaker/test-support/databases'
import pg from 'pg'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Keymaker, type ObjectFilter, type TupleUpdate } from '../src/server/keymaker.ts'
import { migrateDemo } from '../src/server/migrations.ts'
import { HandOverFailed, hashOf, Sandboxes, SandboxesBusy } from '../src/server/sandboxes.ts'
import { seedObjects, seedTuples } from '../src/server/seed.ts'

const demoMigrations = fileURLToPath(new URL('../migrations/', import.meta.url))

async function aDemo(liveLimit?: number): Promise<{ sandboxes: Sandboxes; keymaker: Keymaker; url: string; pool: pg.Pool; keymakerUrl: string }> {
  const url = await aMigratedDatabase()
  await migrateDemo(url, demoMigrations)
  const app = await createApp(aConfig(url))
  onTestFinished(() => app.close())
  await app.listen({ port: 0, host: '127.0.0.1' })
  const keymakerUrl = await app.getUrl()
  const keymaker = new Keymaker(keymakerUrl, serviceToken)
  const pool = new pg.Pool({ connectionString: url })
  onTestFinished(() => pool.end())
  return { sandboxes: new Sandboxes(pool, keymaker, liveLimit), keymaker, url, pool, keymakerUrl }
}

class LosingTheAnswer extends Keymaker {
  override async write(updates: readonly TupleUpdate[]): Promise<string> {
    await super.write(updates)
    throw new Error('the seed was written, but its answer was lost')
  }
}

class HeldReads extends Keymaker {
  readonly reading = Promise.withResolvers<undefined>()
  readonly held = Promise.withResolvers<undefined>()

  override async tuplesOn(filter: ObjectFilter): Promise<string[]> {
    this.reading.resolve(undefined)
    await this.held.promise
    return super.tuplesOn(filter)
  }
}

class RefusingWrites extends Keymaker {
  override write(): Promise<string> {
    return Promise.reject(new Error('keymaker refused the write'))
  }
}

class SeedingWhile extends Keymaker {
  constructor(
    url: string,
    private readonly meanwhile: () => Promise<unknown>,
  ) {
    super(url, serviceToken)
  }

  override async write(updates: readonly TupleUpdate[]): Promise<string> {
    await this.meanwhile()
    return super.write(updates)
  }
}

async function aMinutePasses(url: string): Promise<void> {
  await queryRows(
    url,
    "UPDATE demo.sandboxes SET created_at = created_at - interval '61 seconds', last_request_at = last_request_at - interval '61 seconds', ended_at = ended_at - interval '61 seconds'",
  )
}

async function sweepOverTwoMinutes(sandboxes: Sandboxes, url: string): Promise<Error[]> {
  await aMinutePasses(url)
  const marking = await sandboxes.sweep()
  await aMinutePasses(url)
  return [...marking, ...(await sandboxes.sweep())]
}

async function tuplesOf(keymaker: Keymaker, sandbox: string): Promise<string[]> {
  return (await Promise.all(seedObjects(sandbox).map((object) => keymaker.tuplesOn(object)))).flat().sort()
}

async function idleFor(url: string, sandbox: string, interval: string): Promise<void> {
  await queryRows(url, `UPDATE demo.sandboxes SET last_request_at = now() - interval '${interval}' WHERE id = '${sandbox}'`)
}

describe("the demo's sandboxes", () => {
  it('seeds each sandbox with the company under its own prefix, reachable only from its own session', async () => {
    const { sandboxes, keymaker } = await aDemo()
    const first = await sandboxes.ofSession(await sandboxes.open())
    const second = await sandboxes.ofSession(await sandboxes.open())
    if (first === undefined || second === undefined) throw new Error('a new session should reach its sandbox')

    expect(first.id).not.toBe(second.id)
    expect(first.actingAs).toBe('alice')
    expect(await tuplesOf(keymaker, first.id)).toEqual(seedTuples(first.id).sort())
    const ids = seedTuples(first.id).flatMap((tuple) => [...tuple.matchAll(/:([^#@]+)/g)].map((match) => match[1]))
    expect(ids.every((id) => id?.startsWith(`${first.id}/`))).toBe(true)
    expect(await sandboxes.ofSession('a-token-nobody-was-given')).toBeUndefined()
  })

  it("seeds the company's documents with a first version each, all carrying the zookie of the seed's one write", async () => {
    const { sandboxes, pool } = await aDemo()
    const sandbox = await sandboxes.ofSession(await sandboxes.open())
    if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
    const documents = await pool.query('SELECT name, title, folder FROM demo.documents WHERE sandbox_id = $1 ORDER BY name', [sandbox.id])
    const versions = await pool.query<{ document: string; number: number; author: string; zookie: string }>(
      'SELECT document, number, author, zookie FROM demo.versions WHERE sandbox_id = $1 ORDER BY document',
      [sandbox.id],
    )

    expect(documents.rows).toEqual([
      { name: 'budget', title: 'Budget', folder: 'plans' },
      { name: 'notes', title: 'Notes', folder: null },
      { name: 'roadmap', title: 'Roadmap', folder: 'plans-2027' },
    ])
    expect(versions.rows.map(({ document, number, author }) => ({ document, number, author }))).toEqual([
      { document: 'budget', number: 1, author: 'charlie' },
      { document: 'notes', number: 1, author: 'dana' },
      { document: 'roadmap', number: 1, author: 'alice' },
    ])
    expect(new Set(versions.rows.map((version) => version.zookie)).size).toBe(1)
  })

  it("keeps only the session token's SHA-256", async () => {
    const { sandboxes, url } = await aDemo()
    const token = await sandboxes.open()

    expect(await queryRows<{ hash: string }>(url, "SELECT encode(token_hash, 'hex') AS hash FROM demo.sessions")).toEqual([
      { hash: hashOf(token).toString('hex') },
    ])
  })

  it('ends a sandbox after 2 hours without a request, or 24 hours after it opened', async () => {
    const { sandboxes, url } = await aDemo()
    const idle = await sandboxes.open()
    const old = await sandboxes.open()
    const idleSandbox = await sandboxes.ofSession(idle)
    const oldSandbox = await sandboxes.ofSession(old)
    if (idleSandbox === undefined || oldSandbox === undefined) throw new Error('a new session should reach its sandbox')
    await idleFor(url, idleSandbox.id, '2 hours 1 second')
    await queryRows(url, `UPDATE demo.sandboxes SET created_at = now() - interval '24 hours 1 second' WHERE id = '${oldSandbox.id}'`)

    expect(await sandboxes.ofSession(idle)).toBeUndefined()
    expect(await sandboxes.ofSession(old)).toBeUndefined()
  })

  it('notes a request at most once a minute', async () => {
    const { sandboxes, url } = await aDemo()
    const token = await sandboxes.open()
    const sandbox = await sandboxes.ofSession(token)
    if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
    const idleSeconds = async () =>
      (
        await queryRows<{ seconds: number }>(
          url,
          `SELECT extract(epoch FROM now() - last_request_at)::int AS seconds FROM demo.sandboxes WHERE id = '${sandbox.id}'`,
        )
      )[0]?.seconds

    await idleFor(url, sandbox.id, '30 seconds')
    await sandboxes.ofSession(token)
    expect(await idleSeconds()).toBeGreaterThanOrEqual(30)

    await idleFor(url, sandbox.id, '61 seconds')
    await sandboxes.ofSession(token)
    expect(await idleSeconds()).toBeLessThan(5)
  })

  it('evicts the sandbox idle longest to admit a visitor when the demo is full, and the sweeper removes it with every tuple it held', async () => {
    const { sandboxes, keymaker, url } = await aDemo(2)
    const idlest = await sandboxes.open()
    const recent = await sandboxes.open()
    const idlestSandbox = await sandboxes.ofSession(idlest)
    if (idlestSandbox === undefined) throw new Error('a new session should reach its sandbox')
    await aMinutePasses(url)
    await idleFor(url, idlestSandbox.id, '1 hour')
    const newest = await sandboxes.open()

    expect(await sandboxes.ofSession(idlest)).toBeUndefined()
    expect(await sandboxes.ofSession(recent)).toBeDefined()
    expect(await sandboxes.ofSession(newest)).toBeDefined()
    expect(await sweepOverTwoMinutes(sandboxes, url)).toEqual([])
    expect(await tuplesOf(keymaker, idlestSandbox.id)).toEqual([])
    expect(await queryRows(url, 'SELECT count(*)::int AS live FROM demo.sandboxes')).toEqual([{ live: 2 }])
  })

  it('evicts a sandbox past its 24 hours before a live one that has been idle longer', async () => {
    const { sandboxes, url } = await aDemo(2)
    const aged = await sandboxes.open()
    const idler = await sandboxes.open()
    const agedSandbox = await sandboxes.ofSession(aged)
    const idlerSandbox = await sandboxes.ofSession(idler)
    if (agedSandbox === undefined || idlerSandbox === undefined) throw new Error('a new session should reach its sandbox')
    await aMinutePasses(url)
    await queryRows(url, `UPDATE demo.sandboxes SET created_at = now() - interval '24 hours 1 second' WHERE id = '${agedSandbox.id}'`)
    await idleFor(url, idlerSandbox.id, '1 hour')

    await sandboxes.open()

    expect(await sandboxes.ofSession(idler)).toBeDefined()
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes WHERE ended_at IS NOT NULL')).toEqual([{ id: agedSandbox.id }])
  })

  it('sweeps a seeded sandbox no session points to, as when the answer to its seed was lost, once it is a minute old', async () => {
    const { sandboxes, keymaker, url, pool, keymakerUrl } = await aDemo()
    const losing = new Sandboxes(pool, new LosingTheAnswer(keymakerUrl, serviceToken))
    const failure = losing.open()
    await expect(failure).rejects.toBeInstanceOf(HandOverFailed)
    await expect(failure).rejects.toThrow('the seed was written, but its answer was lost')
    const [unreached] = await queryRows<{ id: string }>(url, 'SELECT id FROM demo.sandboxes')
    if (unreached === undefined) throw new Error('the sandbox whose answer was lost should keep its row')
    expect(await tuplesOf(keymaker, unreached.id)).toEqual(seedTuples(unreached.id).sort())

    expect(await sandboxes.sweep()).toEqual([])
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes WHERE ended_at IS NULL')).toEqual([{ id: unreached.id }])

    expect(await sweepOverTwoMinutes(sandboxes, url)).toEqual([])
    expect(await tuplesOf(keymaker, unreached.id)).toEqual([])
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes')).toEqual([])
  })

  it('removes ended sandboxes off the request path, so a visitor opens one while a sweep waits on keymaker', async () => {
    const { pool, keymakerUrl, url } = await aDemo()
    const keymaker = new HeldReads(keymakerUrl, serviceToken)
    const sandboxes = new Sandboxes(pool, keymaker)
    const ended = await sandboxes.open()
    await queryRows(url, "UPDATE demo.sandboxes SET ended_at = now() - interval '61 seconds'")

    const sweeping = sandboxes.sweep()
    await keymaker.reading.promise

    expect(await sandboxes.ofSession(await sandboxes.open())).toBeDefined()
    expect(await queryRows(url, "SELECT pg_try_advisory_xact_lock(hashtext('demo.sandboxes')) AS free")).toEqual([{ free: true }])
    keymaker.held.resolve(undefined)
    expect(await sweeping).toEqual([])
    expect(await sandboxes.ofSession(ended)).toBeUndefined()
  })

  it('leaves a sandbox whose removal failed for the next sweep, which removes it', async () => {
    const { sandboxes, keymaker, url, pool, keymakerUrl } = await aDemo()
    const sandbox = await sandboxes.ofSession(await sandboxes.open())
    if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
    await queryRows(url, "UPDATE demo.sandboxes SET ended_at = now() - interval '61 seconds'")
    const refused = new Sandboxes(pool, new RefusingWrites(keymakerUrl, serviceToken))

    expect((await refused.sweep()).map((failure) => failure.message)).toEqual([
      `removing sandbox ${sandbox.id} failed, and the next sweep tries again: keymaker refused the write`,
    ])
    expect(await tuplesOf(keymaker, sandbox.id)).toEqual(seedTuples(sandbox.id).sort())

    expect(await sandboxes.sweep()).toEqual([])
    expect(await tuplesOf(keymaker, sandbox.id)).toEqual([])
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes')).toEqual([])
  })

  it('ends sandboxes that idled out or reached 24 hours, and removes them with their tuples a minute later', async () => {
    const { sandboxes, keymaker, url } = await aDemo()
    const idle = await sandboxes.ofSession(await sandboxes.open())
    const old = await sandboxes.ofSession(await sandboxes.open())
    const kept = await sandboxes.open()
    if (idle === undefined || old === undefined) throw new Error('a new session should reach its sandbox')
    await idleFor(url, idle.id, '2 hours 1 second')
    await queryRows(url, `UPDATE demo.sandboxes SET created_at = now() - interval '24 hours 1 second' WHERE id = '${old.id}'`)

    expect(await sandboxes.sweep()).toEqual([])
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes WHERE ended_at IS NOT NULL ORDER BY id')).toEqual([idle.id, old.id].sort().map((id) => ({ id })))
    expect(await tuplesOf(keymaker, idle.id)).toEqual(seedTuples(idle.id).sort())

    await aMinutePasses(url)
    expect(await sandboxes.sweep()).toEqual([])

    expect(await tuplesOf(keymaker, idle.id)).toEqual([])
    expect(await tuplesOf(keymaker, old.id)).toEqual([])
    expect(await sandboxes.ofSession(kept)).toBeDefined()
  })

  it('never evicts a sandbox younger than a minute, and answers busy when every live one is that young', async () => {
    const { sandboxes, url } = await aDemo(1)
    const fresh = await sandboxes.open()

    await expect(sandboxes.open()).rejects.toBeInstanceOf(SandboxesBusy)
    expect(await queryRows(url, 'SELECT count(*)::int AS live FROM demo.sandboxes')).toEqual([{ live: 1 }])
    expect(await sandboxes.ofSession(fresh)).toBeDefined()

    await aMinutePasses(url)
    await sandboxes.open()

    expect(await sandboxes.ofSession(fresh)).toBeUndefined()
  })

  it('answers busy instead of waiting on a lock that stays taken', async () => {
    const { sandboxes, url } = await aDemo()
    const holder = new pg.Client(url)
    await holder.connect()
    onTestFinished(() => holder.end())
    await holder.query('BEGIN')
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('demo.sandboxes'))")

    await expect(sandboxes.open()).rejects.toBeInstanceOf(SandboxesBusy)
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes')).toEqual([])
  })

  it('answers busy when a row it has to end stays locked, not only when the lock does', async () => {
    const { sandboxes, url } = await aDemo(1)
    await sandboxes.open()
    await aMinutePasses(url)
    const holder = new pg.Client(url)
    await holder.connect()
    onTestFinished(() => holder.end())
    await holder.query('BEGIN')
    await holder.query('SELECT id FROM demo.sandboxes FOR UPDATE')

    await expect(sandboxes.open()).rejects.toBeInstanceOf(SandboxesBusy)
  })

  it("deletes the tuples on every object the sandbox recorded, not only on the seed's", async () => {
    const { sandboxes, keymaker, url } = await aDemo()
    const token = await sandboxes.open()
    const sandbox = await sandboxes.ofSession(token)
    if (sandbox === undefined) throw new Error('a new session should reach its sandbox')
    const added = { objectType: 'document', objectId: `${sandbox.id}/added-later` }
    await queryRows(url, `INSERT INTO demo.sandbox_objects VALUES ('${sandbox.id}', 'document', '${added.objectId}')`)
    await keymaker.write([{ op: 'touch', tuple: `document:${added.objectId}#viewer@user:${sandbox.id}/bob` }])

    await sandboxes.reset(token)

    expect(await sweepOverTwoMinutes(sandboxes, url)).toEqual([])
    expect(await keymaker.tuplesOn(added)).toEqual([])
    expect(await tuplesOf(keymaker, sandbox.id)).toEqual([])
  })

  it('resets by replacing the sandbox under the same session, deleting the old one with its tuples and keeping who the visitor acts as', async () => {
    const { sandboxes, keymaker, url } = await aDemo()
    const token = await sandboxes.open()
    await sandboxes.actAs(token, 'dana')
    const before = await sandboxes.ofSession(token)
    if (before === undefined) throw new Error('a new session should reach its sandbox')

    await sandboxes.reset(token)

    const fresh = await sandboxes.ofSession(token)
    if (fresh === undefined) throw new Error('the session should reach its fresh sandbox')
    expect(fresh.id).not.toBe(before.id)
    expect(fresh.actingAs).toBe('dana')
    expect(await sweepOverTwoMinutes(sandboxes, url)).toEqual([])
    expect(await tuplesOf(keymaker, before.id)).toEqual([])
    expect(await tuplesOf(keymaker, fresh.id)).toEqual(seedTuples(fresh.id).sort())
  })

  it('leaves one sandbox for the session when a reset is doubled', async () => {
    const { sandboxes, url } = await aDemo()
    const token = await sandboxes.open()

    await Promise.all([sandboxes.reset(token), sandboxes.reset(token)])
    expect(await sweepOverTwoMinutes(sandboxes, url)).toEqual([])

    const sandbox = await sandboxes.ofSession(token)
    expect(await queryRows(url, 'SELECT id FROM demo.sandboxes')).toEqual([{ id: sandbox?.id }])
    expect(await queryRows(url, 'SELECT DISTINCT sandbox_id AS id FROM demo.sandbox_objects')).toEqual([{ id: sandbox?.id }])
  })

  it('keeps the session on its old sandbox when the seed of its replacement fails', async () => {
    const { sandboxes, pool, keymakerUrl } = await aDemo()
    const token = await sandboxes.open()
    const before = await sandboxes.ofSession(token)
    const refused = new Sandboxes(pool, new RefusingWrites(keymakerUrl, serviceToken))

    const failure = refused.reset(token)
    await expect(failure).rejects.toBeInstanceOf(HandOverFailed)
    await expect(failure).rejects.toThrow('keymaker refused the write')

    expect((await sandboxes.ofSession(token))?.id).toBe(before?.id)
  })

  it('ends the replacement and answers that it does not know the session when the sweeper removed its sandbox while the replacement was seeded', async () => {
    const { sandboxes, pool, keymakerUrl, url } = await aDemo()
    const token = await sandboxes.open()
    const old = await sandboxes.ofSession(token)
    if (old === undefined) throw new Error('a new session should reach its sandbox')
    const sweptMeanwhile = new Sandboxes(pool, new SeedingWhile(keymakerUrl, () => pool.query('DELETE FROM demo.sandboxes WHERE id = $1', [old.id])))

    expect(await sweptMeanwhile.reset(token)).toBe(false)
    expect(await sandboxes.ofSession(token)).toBeUndefined()
    expect(await queryRows(url, 'SELECT count(*)::int AS live FROM demo.sandboxes WHERE ended_at IS NULL')).toEqual([{ live: 0 }])
  })

  it('never makes a session out of a token it did not issue', async () => {
    const { sandboxes, url } = await aDemo()

    expect(await sandboxes.reset('a-token-an-attacker-planted')).toBe(false)
    expect(await sandboxes.ofSession('a-token-an-attacker-planted')).toBeUndefined()
    expect(await queryRows(url, 'SELECT count(*)::int AS made FROM demo.sandboxes')).toEqual([{ made: 0 }])
  })

  it('gives a session whose sandbox was evicted a fresh one on reset', async () => {
    const { sandboxes, url } = await aDemo(1)
    const evicted = await sandboxes.open()
    await aMinutePasses(url)
    await sandboxes.open()
    await aMinutePasses(url)

    await sandboxes.reset(evicted)

    expect(await sandboxes.ofSession(evicted)).toBeDefined()
  })

  it('remembers who the session is acting as', async () => {
    const { sandboxes } = await aDemo()
    const token = await sandboxes.open()
    await sandboxes.actAs(token, 'bob')

    expect((await sandboxes.ofSession(token))?.actingAs).toBe('bob')
  })

  it('fails loudly instead of ending a session that acts as someone the code does not know', async () => {
    const { sandboxes, url } = await aDemo()
    const token = await sandboxes.open()
    await queryRows(url, 'ALTER TABLE demo.sessions DROP CONSTRAINT sessions_acting_as_check')
    await queryRows(url, "UPDATE demo.sessions SET acting_as = 'eve'")

    await expect(sandboxes.ofSession(token)).rejects.toThrow("a session acts as eve, who is not one of the demo's people")
  })
})
