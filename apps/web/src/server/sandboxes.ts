import { createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { type Keymaker, largestWrite, type ObjectFilter } from './keymaker.ts'
import { isPerson, type Person, seedObjects, seedTuples } from './seed.ts'

export interface Sandbox {
  id: string
  actingAs: Person
  createdAt: Date
  lastRequestAt: Date
}

export const idleLimitSeconds = 2 * 3600
export const lifeLimitSeconds = 24 * 3600
export const liveSandboxes = 300
const noteRequestsEverySeconds = 60
const evictableAfterSeconds = 60
const sandboxesLock = 'demo.sandboxes'
const lockWaitMs = 2000
const lockNotAvailable = '55P03'

interface SandboxRow {
  id: string
  acting_as: string
  created_at: Date
  last_request_at: Date
  stale: boolean
}

export class SandboxesBusy extends Error {}

export const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest()

async function takeLock(client: pg.PoolClient): Promise<void> {
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sandboxesLock])
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === lockNotAvailable) {
      throw new SandboxesBusy(`the sandboxes lock stayed taken for ${String(lockWaitMs)} ms`, { cause: error })
    }
    throw error
  }
}

export class Sandboxes {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
    private readonly liveLimit = liveSandboxes,
  ) {}

  async open(): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const id = await this.create()
    await this.pool.query('INSERT INTO demo.sessions (token_hash, sandbox_id) VALUES ($1, $2)', [hashOf(token), id])
    return token
  }

  async reset(token: string): Promise<void> {
    const id = await this.create()
    const replaced = await this.underLock(async (client) => {
      const { rows: ended } = await client.query<{ id: string }>(
        `UPDATE demo.sandboxes SET ended_at = now()
          WHERE ended_at IS NULL AND id = (SELECT sandbox_id FROM demo.sessions WHERE token_hash = $1)
          RETURNING id`,
        [hashOf(token)],
      )
      await client.query(
        'INSERT INTO demo.sessions (token_hash, sandbox_id) VALUES ($1, $2) ON CONFLICT (token_hash) DO UPDATE SET sandbox_id = excluded.sandbox_id',
        [hashOf(token), id],
      )
      return ended.map((sandbox) => sandbox.id)
    })
    for (const sandbox of replaced) await this.remove(sandbox)
  }

  async ofSession(token: string): Promise<Sandbox | undefined> {
    const { rows } = await this.pool.query<SandboxRow>(
      `SELECT sandbox.id, session.acting_as, sandbox.created_at, sandbox.last_request_at,
              sandbox.last_request_at < now() - make_interval(secs => $4) AS stale
         FROM demo.sessions AS session JOIN demo.sandboxes AS sandbox ON sandbox.id = session.sandbox_id
        WHERE session.token_hash = $1 AND sandbox.ended_at IS NULL
          AND sandbox.last_request_at > now() - make_interval(secs => $2) AND sandbox.created_at > now() - make_interval(secs => $3)`,
      [hashOf(token), idleLimitSeconds, lifeLimitSeconds, noteRequestsEverySeconds],
    )
    const [row] = rows
    if (row === undefined || !isPerson(row.acting_as)) return undefined
    if (!row.stale) return { id: row.id, actingAs: row.acting_as, createdAt: row.created_at, lastRequestAt: row.last_request_at }
    const { rows: noted } = await this.pool.query<{ last_request_at: Date }>(
      'UPDATE demo.sandboxes SET last_request_at = now() WHERE id = $1 RETURNING last_request_at',
      [row.id],
    )
    return { id: row.id, actingAs: row.acting_as, createdAt: row.created_at, lastRequestAt: noted[0]?.last_request_at ?? row.last_request_at }
  }

  async actAs(token: string, person: Person): Promise<void> {
    await this.pool.query('UPDATE demo.sessions SET acting_as = $2 WHERE token_hash = $1', [hashOf(token), person])
  }

  private async create(): Promise<string> {
    const id = randomBytes(6).toString('base64url')
    const victims = await this.underLock(async (client) => {
      const { rows: counted } = await client.query<{ live: number }>('SELECT count(*)::int AS live FROM demo.sandboxes WHERE ended_at IS NULL')
      const overLimit = Math.max(0, (counted[0]?.live ?? 0) - this.liveLimit + 1)
      const { rows: ended } = await client.query<{ id: string }>(
        `UPDATE demo.sandboxes SET ended_at = now()
          WHERE id IN (
            SELECT id FROM demo.sandboxes WHERE ended_at IS NULL AND created_at <= now() - make_interval(secs => $4)
             ORDER BY (last_request_at <= now() - make_interval(secs => $2) OR created_at <= now() - make_interval(secs => $3)) DESC, last_request_at, id
             LIMIT $1)
          RETURNING id`,
        [overLimit, idleLimitSeconds, lifeLimitSeconds, evictableAfterSeconds],
      )
      if (ended.length < overLimit)
        throw new SandboxesBusy(`the demo is full and too few of its sandboxes are older than ${String(evictableAfterSeconds)} s to make room`)
      await client.query('INSERT INTO demo.sandboxes (id) VALUES ($1)', [id])
      const objects = seedObjects(id)
      await client.query(
        'INSERT INTO demo.sandbox_objects (sandbox_id, object_type, object_id) SELECT $1, type, id FROM unnest($2::text[], $3::text[]) AS object (type, id)',
        [id, objects.map((object) => object.objectType), objects.map((object) => object.objectId)],
      )
      return ended.map((victim) => victim.id)
    })
    for (const victim of victims) await this.remove(victim)
    await this.keymaker.write(seedTuples(id).map((tuple) => ({ op: 'touch', tuple })))
    return id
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
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('lock_timeout', $1, true)", [String(lockWaitMs)])
      await takeLock(client)
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      broken = await client.query('ROLLBACK').then(
        () => false,
        () => true,
      )
      throw error
    } finally {
      client.release(broken)
    }
  }
}
