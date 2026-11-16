import { AsyncLocalStorage } from 'node:async_hooks'
import { Checker, type CheckQuestion, checkDeadlineMs } from '@keymaker/service/check/checker'
import { type Consistency, Snapshots } from '@keymaker/service/check/snapshots'
import { KeymakerError } from '@keymaker/service/errors'
import type { DelayPoint, PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { CheckReads } from '@keymaker/service/store/check-reads'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'
import type { Revision, TupleFilter, Update } from '@keymaker/service/store/tuples'
import type { Entry, History, Pause, RecordedConsistency, Version } from './history.ts'

export type Delay = (point: DelayPoint) => Promise<boolean>

export interface SystemOptions {
  bugs: readonly PlantedBug[]
  quantumMs: number
  delay: Delay
}

export class Recorder {
  readonly entries: Entry[] = []
  readonly versions: Version[] = []
  readonly acknowledged: Revision[] = []
  private readonly pauses: Pause[] = []
  private readonly currentWrite = new AsyncLocalStorage<number>()
  private writes = 0
  private readonly startedAt: number
  private store: TupleStore | undefined
  private snapshots: Snapshots | undefined
  private checker: Checker | undefined

  private constructor(
    private readonly database: Database,
    private readonly offsetMs: number,
    private readonly clockSlackMs: number,
    private readonly quantumMs: number,
    private readonly delay: Delay,
  ) {
    this.startedAt = this.now()
  }

  static async start(url: string, schema: Schema, { bugs, quantumMs, delay }: SystemOptions): Promise<Recorder> {
    const database = new Database(url, checkDeadlineMs)
    const before = Date.now()
    const [clock] = await database.query<{ now: Date }>('SELECT clock_timestamp() AS now')
    const after = Date.now()
    if (!clock) throw new Error('reading the database clock returned no row')
    const recorder = new Recorder(database, clock.now.getTime() - (before + after) / 2, after - before + 2, quantumMs, delay)
    const planted = { bugs: new Set(bugs), pause: (point: DelayPoint) => recorder.pause(point) }
    const store = new TupleStore(database, planted)
    recorder.store = store
    recorder.snapshots = await Snapshots.load(store, quantumMs, planted)
    recorder.checker = new Checker(schema, new CheckReads(database))
    return recorder
  }

  now(): number {
    return Date.now() + this.offsetMs
  }

  async write(client: number, updates: Update[]): Promise<Revision | undefined> {
    const id = (this.writes += 1)
    const sentAt = this.now()
    try {
      const revision = await this.currentWrite.run(id, () => this.parts().store.write(updates))
      this.parts().snapshots.noteCommitted(revision)
      this.entries.push({ kind: 'write', id, client, sentAt, ackAt: this.now(), updates, revision })
      this.acknowledged.push(revision)
      return revision
    } catch (error) {
      this.failed(client, 'write', sentAt, error)
      return undefined
    }
  }

  async check(
    client: number,
    question: CheckQuestion,
    consistency: RecordedConsistency,
    version?: Version,
  ): Promise<{ allowed: boolean; snapshot: Revision } | undefined> {
    const sentAt = this.now()
    const { snapshots, checker } = this.parts()
    try {
      const snapshot = await snapshots.resolve(this.forService(consistency))
      const { allowed } = await checker.check(question, snapshot)
      this.entries.push({ kind: 'check', client, sentAt, ackAt: this.now(), question, consistency, snapshot, allowed, version })
      return { allowed, snapshot }
    } catch (error) {
      this.failed(client, 'check', sentAt, error)
      return undefined
    }
  }

  async read(client: number, filter: TupleFilter, consistency: RecordedConsistency): Promise<void> {
    const sentAt = this.now()
    const { snapshots, store } = this.parts()
    try {
      const snapshot = await snapshots.resolve(this.forService(consistency))
      const tuples = await store.read(filter, snapshot, { limit: 1000 })
      this.entries.push({ kind: 'read', client, sentAt, ackAt: this.now(), filter, snapshot, tuples })
    } catch (error) {
      this.failed(client, 'read', sentAt, error)
    }
  }

  async writeContent(client: number, document: string, editor: string): Promise<Version | undefined> {
    const checkStartedAt = this.now()
    const answer = await this.check(
      client,
      { objectType: 'document', objectId: document, permission: 'edit', subject: { type: 'user', id: editor, relation: '' } },
      { mode: 'fully_consistent' },
    )
    if (!answer?.allowed) return undefined
    const version = { document, zookie: answer.snapshot, checkStartedAt }
    this.versions.push(version)
    return version
  }

  async history(): Promise<History> {
    const rows = await this.database.query<{ rev: string; written_at: Date }>('SELECT rev, written_at FROM revisions')
    return {
      startedAt: this.startedAt,
      entries: this.entries,
      versions: this.versions,
      pauses: this.pauses,
      writtenAt: new Map(rows.map((row) => [BigInt(row.rev), row.written_at.getTime()])),
      quantumMs: this.quantumMs,
      clockSlackMs: this.clockSlackMs,
    }
  }

  async close(): Promise<void> {
    await this.database.close()
  }

  private async pause(point: DelayPoint): Promise<void> {
    const write = this.currentWrite.getStore()
    const startedAt = this.now()
    if ((await this.delay(point)) && write !== undefined) this.pauses.push({ write, startedAt, endedAt: this.now() })
  }

  private forService(consistency: RecordedConsistency): Consistency {
    if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
    return { mode: consistency.mode, zookie: { epoch: this.parts().snapshots.epoch, revision: consistency.zookie } }
  }

  private failed(client: number, operation: string, sentAt: number, error: unknown): void {
    const code = error instanceof KeymakerError ? error.code : 'unexpected'
    const message = error instanceof Error ? error.message : String(error)
    this.entries.push({ kind: 'failure', client, sentAt, ackAt: this.now(), operation, code, message })
  }

  private parts(): { store: TupleStore; snapshots: Snapshots; checker: Checker } {
    const { store, snapshots, checker } = this
    if (!store || !snapshots || !checker) throw new Error('the recorder was used before it started')
    return { store, snapshots, checker }
  }
}
