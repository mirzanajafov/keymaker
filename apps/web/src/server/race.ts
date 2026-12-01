import { decodeZookie } from '@keymaker/zookie'
import type pg from 'pg'
import { type Barred, documentQuestion, type Documents, type Reader } from './documents.ts'
import { type CheckQuestion, type Consistency, type Keymaker, RevisionExpired, type TupleUpdate } from './keymaker.ts'
import { idIn, objectIn, partsOf, personIn, tupleIn } from './names.ts'
import { seedTuples } from './seed.ts'
import { type ShownWalk, shownWalkOf } from './trace.ts'
import { inTransaction } from './transaction.ts'
import { noteWrite } from './written.ts'

const raceDocument = 'race'

export const raceSecret = 'The secret: the board approved the acquisition, and it is announced on Friday. Bob was removed so he would not read this.'

export type Lane = { allowed: boolean; revision: string; walk: ShownWalk; body: string | undefined } | 'revision-expired'

export interface Played {
  before: string
  revoked: string
  saved: string
  withZookie: Lane
  withoutZookie: Lane
}

export type RaceNotice = Barred | 'keymaker-unavailable'

export type RaceState = { played: Played } | { notice: RaceNotice }

const revisionOf = (zookie: string): string => String(decodeZookie(zookie).revision)

export class Race {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
    private readonly documents: Documents,
  ) {}

  play(sandbox: Reader): Promise<Played | Barred> {
    return inTransaction(this.pool, async (client): Promise<Played | Barred> => {
      const { rows } = await client.query<{ taken: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('demo.race:' || $1)) AS taken", [sandbox.id])
      return rows[0]?.taken === true ? this.played(sandbox) : 'busy'
    })
  }

  private async played(sandbox: Reader): Promise<Played | Barred> {
    const { rowCount } = await this.pool.query('SELECT 1 FROM demo.documents WHERE sandbox_id = $1 AND name = $2', [sandbox.id, raceDocument])
    if (rowCount === 0) return 'unknown'
    const before = await this.restore(sandbox.id)
    const revoked = await this.written(sandbox.id, [
      { op: 'delete', tuple: tupleIn(sandbox.id, 'document', raceDocument, 'viewer', personIn(sandbox.id, 'bob')) },
    ])
    const saved = await this.documents.save({ ...sandbox, actingAs: 'alice' }, raceDocument, raceSecret)
    if (saved !== 'saved') return saved
    const { rows } = await this.pool.query<{ zookie: string; body: string }>(
      'SELECT zookie, body FROM demo.versions WHERE sandbox_id = $1 AND document = $2 ORDER BY number DESC LIMIT 1',
      [sandbox.id, raceDocument],
    )
    const [secret] = rows
    if (secret === undefined) throw new Error(`the race of sandbox ${sandbox.id} saved a version it can't find`)
    const bobViews = documentQuestion({ ...sandbox, actingAs: 'bob' }, raceDocument, 'view')
    const [withZookie, withoutZookie] = await Promise.all([
      this.lane(sandbox.id, bobViews, { mode: 'at_least_as_fresh', zookie: secret.zookie }, secret.body),
      this.lane(sandbox.id, bobViews, { mode: 'at_exact_snapshot', zookie: before }, secret.body),
    ])
    return { before: revisionOf(before), revoked: revisionOf(revoked), saved: revisionOf(secret.zookie), withZookie, withoutZookie }
  }

  private async restore(sandbox: string): Promise<string> {
    const seeded = seedTuples(sandbox).filter((tuple) => partsOf(tuple).object === objectIn(sandbox, 'document', raceDocument))
    const { tuples } = await this.keymaker.tuplesOn({ objectType: 'document', objectId: idIn(sandbox, raceDocument) })
    await this.pool.query('DELETE FROM demo.versions WHERE sandbox_id = $1 AND document = $2 AND number > 1', [sandbox, raceDocument])
    return this.written(sandbox, [
      ...tuples.filter((tuple) => !seeded.includes(tuple)).map((tuple): TupleUpdate => ({ op: 'delete', tuple })),
      ...seeded.map((tuple): TupleUpdate => ({ op: 'touch', tuple })),
    ])
  }

  private async written(sandbox: string, updates: readonly TupleUpdate[]): Promise<string> {
    const writtenAt = await this.keymaker.write(updates)
    await noteWrite(this.pool, sandbox, writtenAt)
    return writtenAt
  }

  private async lane(sandbox: string, question: CheckQuestion, consistency: Consistency, body: string): Promise<Lane> {
    try {
      const answer = await this.keymaker.check(question, consistency, { trace: true })
      return { allowed: answer.allowed, revision: revisionOf(answer.checkedAt), walk: shownWalkOf(answer, sandbox), body: answer.allowed ? body : undefined }
    } catch (error) {
      if (error instanceof RevisionExpired) return 'revision-expired'
      throw error
    }
  }
}
