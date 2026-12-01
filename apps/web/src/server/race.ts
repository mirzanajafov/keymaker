import { decodeZookie } from '@keymaker/zookie'
import type pg from 'pg'
import { type Barred, documentQuestion, type Reader, saveOn, underDocumentLock } from './documents.ts'
import { type CheckQuestion, type Consistency, type Keymaker, RevisionExpired, type TupleUpdate } from './keymaker.ts'
import { idIn, objectIn, partsOf, personIn, tupleIn } from './names.ts'
import { raceDocument, seedTuples } from './seed.ts'
import { type ShownWalk, shownWalkOf } from './trace.ts'
import { noteWrite } from './written.ts'

export const raceSecret = 'The secret: the board approved the acquisition, and it is announced on Friday. Bob was removed so he would not read this.'

interface Answered {
  revision: string
  walk: ShownWalk
}

export type Lane = (Answered & { allowed: true; body: string }) | (Answered & { allowed: false }) | 'revision-expired'

export interface Played {
  before: string
  revoked: string
  saved: string
  withZookie: Lane
  withoutZookie: Lane
}

interface Written {
  before: string
  revoked: string
  version: string
}

const revisionOf = (zookie: string): string => String(decodeZookie(zookie).revision)

export class Race {
  constructor(
    private readonly pool: pg.Pool,
    private readonly keymaker: Keymaker,
  ) {}

  async play(sandbox: Reader): Promise<Played | Barred> {
    const written = await underDocumentLock(this.pool, sandbox.id, raceDocument, (client) => this.write(client, sandbox))
    if (typeof written === 'string') return written
    await noteWrite(this.pool, sandbox.id, written.revoked)
    const bobViews = documentQuestion({ ...sandbox, actingAs: 'bob' }, raceDocument, 'view')
    const [withZookie, withoutZookie] = await Promise.all([
      this.lane(sandbox.id, bobViews, { mode: 'at_least_as_fresh', zookie: written.version }),
      this.lane(sandbox.id, bobViews, { mode: 'at_exact_snapshot', zookie: written.before }),
    ])
    return { before: revisionOf(written.before), revoked: revisionOf(written.revoked), saved: revisionOf(written.version), withZookie, withoutZookie }
  }

  private async write(client: pg.PoolClient, sandbox: Reader): Promise<Written | 'refused'> {
    const before = await this.restore(client, sandbox.id)
    const revoked = await this.keymaker.write([{ op: 'delete', tuple: tupleIn(sandbox.id, 'document', raceDocument, 'viewer', personIn(sandbox.id, 'bob')) }])
    const saved = await saveOn(client, this.keymaker, { ...sandbox, actingAs: 'alice' }, raceDocument, raceSecret)
    if (saved === 'versions-full') throw new Error(`the race of sandbox ${sandbox.id} found its document full right after keeping only its first version`)
    return saved === 'refused' ? saved : { before, revoked, version: saved.zookie }
  }

  private async restore(client: pg.PoolClient, sandbox: string): Promise<string> {
    const seeded = seedTuples(sandbox).filter((tuple) => partsOf(tuple).object === objectIn(sandbox, 'document', raceDocument))
    const { tuples } = await this.keymaker.tuplesOn({ objectType: 'document', objectId: idIn(sandbox, raceDocument) })
    await client.query('DELETE FROM demo.versions WHERE sandbox_id = $1 AND document = $2 AND number > 1', [sandbox, raceDocument])
    await client.query('UPDATE demo.documents SET folder = NULL WHERE sandbox_id = $1 AND name = $2', [sandbox, raceDocument])
    return this.keymaker.write([
      ...tuples.filter((tuple) => !seeded.includes(tuple)).map((tuple): TupleUpdate => ({ op: 'delete', tuple })),
      ...seeded.map((tuple): TupleUpdate => ({ op: 'touch', tuple })),
    ])
  }

  private async lane(sandbox: string, question: CheckQuestion, consistency: Consistency): Promise<Lane> {
    try {
      const answer = await this.keymaker.check(question, consistency, { trace: true })
      const answered = { revision: revisionOf(answer.checkedAt), walk: shownWalkOf(answer, sandbox) }
      return answer.allowed ? { ...answered, allowed: true, body: raceSecret } : { ...answered, allowed: false }
    } catch (error) {
      if (error instanceof RevisionExpired) return 'revision-expired'
      throw error
    }
  }
}
