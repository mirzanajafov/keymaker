import { createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { type Keymaker, largestWrite, type ObjectFilter } from './keymaker.ts'
import { isPerson, type Person, seedDocuments, seedObjects, seedTuples } from './seed.ts'
import { inTransaction } from './transaction.ts'

export interface Sandbox {
  id: string
  actingAs: Person
  createdAt: Date
  lastRequestAt: Date
  writtenAt: string
}

export const idleLimitSeconds = 2 * 3600
export const lifeLimitSeconds = 24 * 3600
const liveSandboxes = 300
const noteRequestsEverySeconds = 60
const writesSettleSeconds = 60
const sandboxesLock = 'demo.sandboxes'
const lockWaitMs = 2000
const lockNotAvailable = '55P03'

interface SandboxRow {
  id: string
  acting_as: string
  created_at: Date
  last_request_at: Date
  written_at: string | null
}

export class SandboxesBusy extends Error {}

export class HandOverFailed extends Error {}

export const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest()

const newSandboxId = (): string => randomBytes(6).toString('base64url')

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export class Sandboxes {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
    private readonly liveLimit = liveSandboxes,
  ) {}

  async open(): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const id = newSandboxId()
    await this.underLock((client) => this.add(client, id))
    return this.handingOver(id, async () => {
      await this.seed(id)
      await this.pool.query('INSERT INTO demo.sessions (token_hash, sandbox_id) VALUES ($1, $2)', [hashOf(token), id])
      return token
    })
  }

  async reset(token: string): Promise<boolean> {
    const id = newSandboxId()
    const known = await this.underLock(async (client) => {
      if ((await this.sandboxOfSession(client, token)) === undefined) return false
      await this.add(client, id)
      return true
    })
    if (!known) return false
    return this.handingOver(id, async () => {
      await this.seed(id)
      return this.underLock(async (client) => {
        const replaced = await this.sandboxOfSession(client, token)
        if (replaced === undefined) {
          await this.end(client, id)
          return false
        }
        await this.end(client, replaced)
        await client.query('UPDATE demo.sessions SET sandbox_id = $2 WHERE token_hash = $1', [hashOf(token), id])
        return true
      })
    })
  }

  async ofSession(token: string): Promise<Sandbox | undefined> {
    const { rows } = await this.pool.query<SandboxRow>(
      `WITH found AS (
         SELECT sandbox.id, session.acting_as, sandbox.created_at, sandbox.last_request_at, sandbox.written_at
           FROM demo.sessions AS session JOIN demo.sandboxes AS sandbox ON sandbox.id = session.sandbox_id
          WHERE session.token_hash = $1 AND sandbox.ended_at IS NULL
            AND sandbox.last_request_at > now() - make_interval(secs => $2) AND sandbox.created_at > now() - make_interval(secs => $3)
       ), noted AS (
         UPDATE demo.sandboxes SET last_request_at = now()
           FROM found
          WHERE demo.sandboxes.id = found.id AND found.last_request_at <= now() - make_interval(secs => $4)
         RETURNING demo.sandboxes.last_request_at
       )
       SELECT id, acting_as, created_at, coalesce((SELECT last_request_at FROM noted), found.last_request_at) AS last_request_at, written_at FROM found`,
      [hashOf(token), idleLimitSeconds, lifeLimitSeconds, noteRequestsEverySeconds],
    )
    const [row] = rows
    if (row === undefined) return undefined
    if (!isPerson(row.acting_as)) throw new Error(`a session acts as ${row.acting_as}, who is not one of the demo's people`)
    if (row.written_at === null) throw new Error(`sandbox ${row.id} has a session but no write`)
    return { id: row.id, actingAs: row.acting_as, createdAt: row.created_at, lastRequestAt: row.last_request_at, writtenAt: row.written_at }
  }

  async actAs(token: string, person: Person): Promise<void> {
    await this.pool.query('UPDATE demo.sessions SET acting_as = $2 WHERE token_hash = $1', [hashOf(token), person])
  }

  async sweep(): Promise<Error[]> {
    await this.underLock(async (client) => {
      await client.query(
        `UPDATE demo.sandboxes AS sandbox SET ended_at = now()
          WHERE ended_at IS NULL
            AND (last_request_at <= now() - make_interval(secs => $1) OR created_at <= now() - make_interval(secs => $2)
                 OR (created_at <= now() - make_interval(secs => $3) AND NOT EXISTS (SELECT 1 FROM demo.sessions WHERE sandbox_id = sandbox.id)))`,
        [idleLimitSeconds, lifeLimitSeconds, writesSettleSeconds],
      )
    })
    const { rows: settled } = await this.pool.query<{ id: string }>(
      'SELECT id FROM demo.sandboxes WHERE ended_at <= now() - make_interval(secs => $1) ORDER BY ended_at, id',
      [writesSettleSeconds],
    )
    const failures: Error[] = []
    for (const { id } of settled) {
      await this.remove(id).catch((error: unknown) => {
        failures.push(new Error(`removing sandbox ${id} failed, and the next sweep tries again: ${messageOf(error)}`, { cause: error }))
      })
    }
    return failures
  }

  private async add(client: pg.PoolClient, id: string): Promise<void> {
    const { rows: counted } = await client.query<{ live: number }>('SELECT count(*)::int AS live FROM demo.sandboxes WHERE ended_at IS NULL')
    const overLimit = Math.max(0, (counted[0]?.live ?? 0) - this.liveLimit + 1)
    const { rows: ended } = await client.query<{ id: string }>(
      `UPDATE demo.sandboxes SET ended_at = now()
          WHERE id IN (
            SELECT id FROM demo.sandboxes WHERE ended_at IS NULL AND created_at <= now() - make_interval(secs => $4)
             ORDER BY (last_request_at <= now() - make_interval(secs => $2) OR created_at <= now() - make_interval(secs => $3)) DESC, last_request_at, id
             LIMIT $1)
          RETURNING id`,
      [overLimit, idleLimitSeconds, lifeLimitSeconds, writesSettleSeconds],
    )
    if (ended.length < overLimit)
      throw new SandboxesBusy(`the demo is full and too few of its sandboxes are older than ${String(writesSettleSeconds)} s to make room`)
    await client.query('INSERT INTO demo.sandboxes (id) VALUES ($1)', [id])
    const objects = seedObjects(id)
    await client.query(
      'INSERT INTO demo.sandbox_objects (sandbox_id, object_type, object_id) SELECT $1, type, id FROM unnest($2::text[], $3::text[]) AS object (type, id)',
      [id, objects.map((object) => object.objectType), objects.map((object) => object.objectId)],
    )
    const documents = seedDocuments()
    await client.query(
      `INSERT INTO demo.documents (sandbox_id, name, title, folder)
       SELECT $1, name, title, folder FROM unnest($2::text[], $3::text[], $4::text[]) AS document (name, title, folder)`,
      [id, documents.map((document) => document.name), documents.map((document) => document.title), documents.map((document) => document.folder)],
    )
  }

  private async handingOver<T>(id: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      throw new HandOverFailed(`sandbox ${id} was added, but handing it over failed: ${messageOf(error)}`, { cause: error })
    }
  }

  private async end(client: pg.PoolClient, id: string): Promise<void> {
    await client.query('UPDATE demo.sandboxes SET ended_at = now() WHERE id = $1 AND ended_at IS NULL', [id])
  }

  private async sandboxOfSession(client: pg.PoolClient, token: string): Promise<string | undefined> {
    const { rows } = await client.query<{ sandbox_id: string }>('SELECT sandbox_id FROM demo.sessions WHERE token_hash = $1 FOR UPDATE', [hashOf(token)])
    return rows[0]?.sandbox_id
  }

  private async seed(id: string): Promise<void> {
    const writtenAt = await this.keymaker.write(seedTuples(id).map((tuple) => ({ op: 'touch', tuple })))
    const documents = seedDocuments()
    await this.pool.query(
      `INSERT INTO demo.versions (sandbox_id, document, number, body, author, zookie)
       SELECT $1, name, 1, body, author, $2 FROM unnest($3::text[], $4::text[], $5::text[]) AS seeded (name, body, author)`,
      [id, writtenAt, documents.map((document) => document.name), documents.map((document) => document.body), documents.map((document) => document.author)],
    )
    await this.pool.query('UPDATE demo.sandboxes SET written_at = $2 WHERE id = $1', [id, writtenAt])
  }

  private async remove(id: string): Promise<void> {
    const { rows: objects } = await this.pool.query<ObjectFilter>(
      'SELECT object_type AS "objectType", object_id AS "objectId" FROM demo.sandbox_objects WHERE sandbox_id = $1',
      [id],
    )
    const tuples = (await Promise.all(objects.map((object) => this.keymaker.tuplesOn(object)))).flat()
    for (let start = 0; start < tuples.length; start += largestWrite) {
      await this.keymaker.write(tuples.slice(start, start + largestWrite).map((tuple) => ({ op: 'delete', tuple })))
    }
    await this.pool.query('DELETE FROM demo.sandboxes WHERE id = $1', [id])
  }

  private async underLock<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    try {
      return await inTransaction(this.pool, async (client) => {
        await client.query("SELECT set_config('lock_timeout', $1, true)", [String(lockWaitMs)])
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sandboxesLock])
        return work(client)
      })
    } catch (error) {
      if (error instanceof pg.DatabaseError && error.code === lockNotAvailable) {
        throw new SandboxesBusy(`a lock the sandboxes need stayed taken for ${String(lockWaitMs)} ms`, { cause: error })
      }
      throw error
    }
  }
}
