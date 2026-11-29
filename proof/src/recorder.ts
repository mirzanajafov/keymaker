import { AsyncLocalStorage } from 'node:async_hooks'
import { Checker, type CheckQuestion, checkDeadlineMs } from '@keymaker/service/check/checker'
import type { GroupMode } from '@keymaker/service/config'
import { type SweepOutcome, Sweeper } from '@keymaker/service/gc/sweeper'
import { indexedRelations } from '@keymaker/service/groups/group-index'
import { IndexConsumer } from '@keymaker/service/groups/index-consumer'
import { type Consistency, Snapshots } from '@keymaker/service/check/snapshots'
import { lookupPage } from '@keymaker/service/api/lookup-page'
import { parseTuple } from '@keymaker/service/api/requests'
import { watchPage } from '@keymaker/service/api/watch-page'
import { decodeZookie, encodeZookie } from '@keymaker/service/check/zookie'
import { KeymakerError } from '@keymaker/service/errors'
import { Expander } from '@keymaker/service/lookup/expander'
import { Lookup, type LookupQuestion } from '@keymaker/service/lookup/lookup'
import type { DelayPoint, PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { CheckReads } from '@keymaker/service/store/check-reads'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'
import { formatSubject, type Revision, type TupleFilter, type Update } from '@keymaker/service/store/tuples'
import { Watch } from '@keymaker/service/watch/watch'
import { DatabaseClock, preciseNow, type TimedReading } from './clock.ts'
import type { Entry, ExpandQuestion, History, Operation, Pause, RecordedConsistency, Version } from './history.ts'

type WriteEntry = Extract<Entry, { kind: 'write' }>

export type Delay = (point: DelayPoint, detail: string) => Promise<boolean>

function codeOf(error: unknown): string {
  if (error instanceof KeymakerError) return error.code
  if (error instanceof Error && 'constraint' in error && typeof error.constraint === 'string') return `violates_${error.constraint}`
  return 'unexpected'
}

const clockReadEveryMs = 300_000

async function databaseTime(database: Database): Promise<TimedReading> {
  return database.transaction('read committed', async (connection) => {
    const before = preciseNow()
    const [reading] = await connection.query<{ now: Date }>('SELECT clock_timestamp() AS now')
    const after = preciseNow()
    if (!reading) throw new Error('reading the database clock returned no row')
    return { before, at: reading.now.getTime(), after }
  })
}

export interface SystemOptions {
  bugs: readonly PlantedBug[]
  quantumMs: number
  delay: Delay
  deadlineMs?: number
  world?: Update[]
  sweepEveryMs?: number
  groupMode?: GroupMode
}

interface System {
  database: Database
  store: TupleStore
  snapshots: Snapshots
  consumer: IndexConsumer
  sweeper: Sweeper
  checker: Checker
  expander: Expander
  lookup: Lookup
  watch: Watch
}

class PauseLog {
  readonly pauses: Pause[] = []
  readonly currentWrite = new AsyncLocalStorage<number>()

  constructor(
    private readonly clock: DatabaseClock,
    private readonly delay: Delay,
  ) {}

  async pause(point: DelayPoint, detail: string): Promise<void> {
    const write = this.currentWrite.getStore()
    const startedAt = this.clock.now()
    if ((await this.delay(point, detail)) && write !== undefined) this.pauses.push({ write, startedAt, endedAt: this.clock.now() })
  }
}

export class Recorder {
  readonly entries: Entry[] = []
  readonly versions: Version[] = []
  readonly acknowledged: Revision[] = []
  private readonly startedAt: number
  private writes = 0

  private constructor(
    private readonly system: System,
    private readonly clock: DatabaseClock,
    private readonly pauseLog: PauseLog,
    private readonly quantumMs: number,
  ) {
    this.startedAt = clock.now()
  }

  static async start(url: string, schema: Schema, options: SystemOptions): Promise<Recorder> {
    const database = new Database(url, checkDeadlineMs)
    let clock: DatabaseClock | undefined
    try {
      clock = await DatabaseClock.start(() => databaseTime(database), clockReadEveryMs)
      return await Recorder.startOn(database, clock, schema, options)
    } catch (error) {
      await clock?.stop()
      await database.close()
      throw error
    }
  }

  private static async startOn(
    database: Database,
    clock: DatabaseClock,
    schema: Schema,
    { bugs, quantumMs, delay, deadlineMs = checkDeadlineMs, world = [], sweepEveryMs, groupMode = 'index' }: SystemOptions,
  ): Promise<Recorder> {
    const pauseLog = new PauseLog(clock, delay)
    const planted = { bugs: new Set(bugs), pause: (point: DelayPoint, detail: string) => pauseLog.pause(point, detail) }
    const store = new TupleStore(database, planted)
    const snapshots = await Snapshots.load(store, quantumMs, planted)
    const worldWrite = 1
    const sentAt = clock.now()
    const worldAt = world.length === 0 ? undefined : await pauseLog.currentWrite.run(worldWrite, () => store.write(world))
    const ackAt = clock.now()
    const consumer = await IndexConsumer.start(store, indexedRelations(schema, groupMode), planted, { fullReadTimeoutMs: checkDeadlineMs })
    const sweeper =
      sweepEveryMs === undefined
        ? new Sweeper(store, snapshots, consumer.index, planted, 0)
        : Sweeper.start(store, snapshots, consumer.index, planted, { windowMs: 0, everyMs: sweepEveryMs })
    const reads = new CheckReads(database)
    const checker = new Checker(schema, reads, planted, consumer.index, { deadlineMs, groupMode })
    const expander = new Expander(schema, reads, planted, deadlineMs)
    const lookup = new Lookup(schema, reads, checker, planted, deadlineMs)
    const watch = await Watch.start(store)
    const recorder = new Recorder({ database, store, snapshots, consumer, sweeper, checker, expander, lookup, watch }, clock, pauseLog, quantumMs)
    if (worldAt !== undefined) {
      recorder.writes = worldWrite
      recorder.recordWrite({ id: worldWrite, client: -1, sentAt, ackAt, updates: world, revision: worldAt })
    }
    return recorder
  }

  async write(client: number, updates: Update[]): Promise<Revision | undefined> {
    const id = (this.writes += 1)
    const sentAt = this.clock.now()
    try {
      const revision = await this.pauseLog.currentWrite.run(id, () => this.system.store.write(updates))
      return this.recordWrite({ id, client, sentAt, ackAt: this.clock.now(), updates, revision })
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
    const sentAt = this.clock.now()
    try {
      const { revision: snapshot, chosenBy, release } = await this.system.snapshots.hold(this.forService(consistency))
      const { allowed } = await this.system.checker.check(question, snapshot).finally(release)
      this.entries.push({ kind: 'check', client, sentAt, ackAt: this.clock.now(), question, consistency, snapshot, chosenBy, allowed, version })
      return { allowed, snapshot }
    } catch (error) {
      this.failed(client, 'check', sentAt, error, consistency)
      return undefined
    }
  }

  async read(client: number, filter: TupleFilter, consistency: RecordedConsistency): Promise<void> {
    const sentAt = this.clock.now()
    try {
      const { revision: snapshot, release } = await this.system.snapshots.hold(this.forService(consistency))
      const tuples = await this.system.store.read(filter, snapshot, { limit: 1000 }).finally(release)
      this.entries.push({ kind: 'read', client, sentAt, ackAt: this.clock.now(), filter, snapshot, tuples })
    } catch (error) {
      this.failed(client, 'read', sentAt, error, consistency)
    }
  }

  async expand(client: number, question: ExpandQuestion, consistency: RecordedConsistency): Promise<void> {
    const sentAt = this.clock.now()
    try {
      const { revision: snapshot, release } = await this.system.snapshots.hold(this.forService(consistency))
      const { objectType, objectId, permission } = question
      const { tree, truncated } = await this.system.expander.expand(objectType, objectId, permission, snapshot).finally(release)
      this.entries.push({ kind: 'expand', client, sentAt, ackAt: this.clock.now(), question, snapshot, tree, truncated })
    } catch (error) {
      this.failed(client, 'expand', sentAt, error, consistency)
    }
  }

  async lookup(client: number, question: LookupQuestion, consistency: RecordedConsistency, limit: number): Promise<void> {
    const { resourceType, permission, subject } = question
    const asked = {
      resourceType,
      permission,
      subject: formatSubject(subject),
      limit,
    }
    let request: Record<string, unknown> = { ...asked, consistency: this.forApi(consistency) }
    let pageConsistency = consistency
    let after: string | undefined
    let first: Revision | undefined
    for (;;) {
      const sentAt = this.clock.now()
      try {
        const { resourceIds, lookedUpAt, cursor } = await lookupPage(request, this.system.snapshots, this.system.lookup)
        const snapshot = decodeZookie(lookedUpAt).revision
        first ??= snapshot
        const more = cursor !== null
        this.entries.push({ kind: 'lookup', client, sentAt, ackAt: this.clock.now(), question, snapshot, first, after, limit, resourceIds, more })
        const last = resourceIds.at(-1)
        if (!more || last === undefined || (after !== undefined && last <= after)) return
        after = last
        request = { ...asked, cursor }
        pageConsistency = { mode: 'at_exact_snapshot', zookie: first }
      } catch (error) {
        this.failed(client, 'lookup', sentAt, error, pageConsistency)
        return
      }
    }
  }

  async watch(client: number, after: Revision, waitMs: number): Promise<void> {
    const sentAt = this.clock.now()
    try {
      const query = { after: encodeZookie({ epoch: this.system.snapshots.epoch, revision: after }), waitMs: String(waitMs) }
      const { page, woken } = await watchPage(query, this.system.snapshots, this.system.watch)
      const changes = page.changes.map(({ revision, op, tuple }) => ({ revision: decodeZookie(revision).revision, op, tuple: parseTuple(tuple) }))
      this.entries.push({ kind: 'watch', client, sentAt, ackAt: this.clock.now(), after, next: decodeZookie(page.next).revision, changes, woken })
    } catch (error) {
      this.failed(client, 'watch', sentAt, error, { mode: 'at_exact_snapshot', zookie: after })
    }
  }

  async writeContent(client: number, document: string, editor: string): Promise<Version | undefined> {
    const checkStartedAt = this.clock.now()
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

  history(): History {
    return {
      startedAt: this.startedAt,
      entries: this.entries,
      versions: this.versions,
      pauses: this.pauseLog.pauses,
      quantumMs: this.quantumMs,
      clockSlackMs: this.clock.slackMs,
      clockReadings: [...this.clock.readings],
      cache: { ...this.system.checker.stats },
      gc: { ...this.system.sweeper.stats },
      lookup: { ...this.system.lookup.stats },
    }
  }

  async finish(): Promise<History> {
    await this.clock.stop()
    return this.history()
  }

  get indexApplied(): Revision {
    return this.system.consumer.index.applied
  }

  async sweep(): Promise<SweepOutcome> {
    return this.system.sweeper.sweep()
  }

  rebuildIndex(): void {
    this.system.consumer.rebuild()
  }

  async close(): Promise<void> {
    await this.clock.stop()
    await this.system.watch.stop()
    await this.system.sweeper.stop()
    await this.system.consumer.stop()
    await this.system.database.close()
  }

  private recordWrite(write: Omit<WriteEntry, 'kind'>): Revision {
    this.system.snapshots.noteCommitted(write.revision)
    this.entries.push({ kind: 'write', ...write })
    this.acknowledged.push(write.revision)
    return write.revision
  }

  private forApi(consistency: RecordedConsistency): { mode: string; zookie?: string } {
    if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
    return { mode: consistency.mode, zookie: encodeZookie({ epoch: this.system.snapshots.epoch, revision: consistency.zookie }) }
  }

  private forService(consistency: RecordedConsistency): Consistency {
    if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
    return { mode: consistency.mode, zookie: { epoch: this.system.snapshots.epoch, revision: consistency.zookie } }
  }

  private failed(client: number, operation: Operation, sentAt: number, error: unknown, consistency?: RecordedConsistency): void {
    const code = codeOf(error)
    const message = error instanceof Error ? error.message : String(error)
    const exactSnapshot = consistency?.mode === 'at_exact_snapshot' ? consistency.zookie : undefined
    this.entries.push({ kind: 'failure', client, sentAt, ackAt: this.clock.now(), operation, code, message, exactSnapshot })
  }
}
