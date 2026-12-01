import { createHash, randomBytes } from 'node:crypto'
import type pg from 'pg'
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
const sandboxesLock = 'demo.sandboxes'

interface SandboxRow {
  id: string
  acting_as: string
  created_at: Date
  last_request_at: Date
  stale: boolean
}

export const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest()

export class Sandboxes {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
    private readonly liveLimit = liveSandboxes,
  ) {}

  async open(): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const id = randomBytes(6).toString('base64url')
    await this.inTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sandboxesLock])
      const { rows: counted } = await client.query<{ live: number }>('SELECT count(*)::int AS live FROM demo.sandboxes')
      const overLimit = (counted[0]?.live ?? 0) - this.liveLimit + 1
      if (overLimit > 0) {
        const { rows: idlest } = await client.query<{ id: string }>('SELECT id FROM demo.sandboxes ORDER BY last_request_at, id LIMIT $1', [overLimit])
        for (const victim of idlest) await this.remove(client, victim.id)
      }
      await client.query('INSERT INTO demo.sandboxes (id, session_hash) VALUES ($1, $2)', [id, hashOf(token)])
      const objects = seedObjects(id)
      await client.query(
        'INSERT INTO demo.sandbox_objects (sandbox_id, object_type, object_id) SELECT $1, type, id FROM unnest($2::text[], $3::text[]) AS object (type, id)',
        [id, objects.map((object) => object.objectType), objects.map((object) => object.objectId)],
      )
    })
    await this.keymaker.write(seedTuples(id).map((tuple) => ({ op: 'touch', tuple })))
    return token
  }

  async ofSession(token: string): Promise<Sandbox | undefined> {
    const { rows } = await this.pool.query<SandboxRow>(
      `SELECT id, acting_as, created_at, last_request_at, last_request_at < now() - make_interval(secs => $4) AS stale
         FROM demo.sandboxes
        WHERE session_hash = $1 AND last_request_at > now() - make_interval(secs => $2) AND created_at > now() - make_interval(secs => $3)`,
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
    await this.pool.query('UPDATE demo.sandboxes SET acting_as = $2 WHERE session_hash = $1', [hashOf(token), person])
  }

  async reset(token: string): Promise<string> {
    await this.inTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sandboxesLock])
      const { rows } = await client.query<{ id: string }>('SELECT id FROM demo.sandboxes WHERE session_hash = $1', [hashOf(token)])
      for (const { id } of rows) await this.remove(client, id)
    })
    return this.open()
  }

  private async remove(client: pg.PoolClient, id: string): Promise<void> {
    const { rows: objects } = await client.query<ObjectFilter>(
      'SELECT object_type AS "objectType", object_id AS "objectId" FROM demo.sandbox_objects WHERE sandbox_id = $1',
      [id],
    )
    const tuples = (await Promise.all(objects.map((object) => this.keymaker.tuplesOn(object)))).flat()
    for (let start = 0; start < tuples.length; start += largestWrite) {
      await this.keymaker.write(tuples.slice(start, start + largestWrite).map((tuple) => ({ op: 'delete', tuple })))
    }
    await client.query('DELETE FROM demo.sandboxes WHERE id = $1', [id])
  }

  private async inTransaction(work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await work(client)
      await client.query('COMMIT')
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
