import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { Checker, type CheckQuestion, checkDeadlineMs } from '@keymaker/service/check/checker'
import type { GroupMode } from '@keymaker/service/config'
import { type SweepOutcome, Sweeper } from '@keymaker/service/gc/sweeper'
import { indexedRelations } from '@keymaker/service/groups/group-index'
import { IndexConsumer } from '@keymaker/service/groups/index-consumer'
import { Snapshots } from '@keymaker/service/check/snapshots'
import { parseTuple } from '@keymaker/service/api/requests'
import { decodeZookie, encodeZookie } from '@keymaker/service/check/zookie'
import { KeymakerError } from '@keymaker/service/errors'
import { Expander } from '@keymaker/service/lookup/expander'
import { Lookup, type LookupQuestion } from '@keymaker/service/lookup/lookup'
import type { DelayPoint, Planted, PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { CheckReads } from '@keymaker/service/store/check-reads'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'
import { formatSubject, type Revision, type TupleFilter, type Update } from '@keymaker/service/store/tuples'
import { Watch } from '@keymaker/service/watch/watch'
import { clockSlackMs, DatabaseClock, preciseNow, type TimedReading } from './clock.ts'
import {
  type Entry,
  type ExpandQuestion,
  type History,
  HistoryCollector,
  type Moment,
  type Operation,
  type RecordedConsistency,
  type RecordSink,
  type RunEnd,
  type Version,
  type WriteEntry,
} from './history.ts'
import { InProcess } from './in-process.ts'
import { OverHttp, ServiceFailure } from './over-http.ts'
import { Served } from './served.ts'
import { apiConsistency, type Transport } from './transport.ts'

export type Delay = (point: DelayPoint, detail: string) => Promise<boolean>

function codeOf(error: unknown): string {
  if (error instanceof KeymakerError || error instanceof ServiceFailure) return error.code
  if (error instanceof Error && 'constraint' in error && typeof error.constraint === 'string') return `violates_${error.constraint}`
  return 'unexpected'
}

const clockReadEveryMs = 300_000
const readLimit = 1000
const recentKept = 20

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
  overHttp?: readonly number[]
  sink?: RecordSink
}

interface System {
  database: Database
  store: TupleStore
  reads: CheckReads
  snapshots: Snapshots
  consumer: IndexConsumer
  sweeper: Sweeper
  checker: Checker
  expander: Expander
  lookup: Lookup
  watch: Watch
}

interface HttpClients {
  app: Served
  transport: Transport
  ids: ReadonlySet<number>
}

async function serve(system: System, schema: Schema, planted: Planted, ids: readonly number[]): Promise<HttpClients> {
  const serviceToken = randomBytes(32).toString('hex')
  const app = await Served.start({ ...system, schema, planted }, serviceToken)
  return { app, transport: new OverHttp(app.url, serviceToken, system.snapshots.epoch), ids: new Set(ids) }
}

class PauseLog {
  readonly currentWrite = new AsyncLocalStorage<number>()

  constructor(
    private readonly clock: DatabaseClock,
    private readonly delay: Delay,
    private readonly sink: RecordSink,
  ) {}

  async pause(point: DelayPoint, detail: string): Promise<void> {
    const write = this.currentWrite.getStore()
    const startedAt = this.clock.now()
    if ((await this.delay(point, detail)) && write !== undefined) this.sink.pause({ write, startedAt, endedAt: this.clock.now() })
  }
}

export class Recorder {
  readonly versions: Version[] = []
  readonly acknowledged: Revision[] = []
  private readonly startedAt: number
  private writes = 0
  private readonly writesInFlight = new Map<number, number>()

  private readonly inProcess: Transport

  private constructor(
    private readonly system: System,
    private readonly clock: DatabaseClock,
    private readonly pauseLog: PauseLog,
    private readonly quantumMs: number,
    private readonly overHttp: HttpClients | undefined,
    private readonly collector: HistoryCollector,
    private readonly sink: RecordSink,
  ) {
    this.startedAt = clock.now()
    this.inProcess = new InProcess(system)
  }

  static async start(url: string, schema: Schema, options: SystemOptions): Promise<Recorder> {
    const { overHttp = [], deadlineMs = checkDeadlineMs, sink } = options
    if (overHttp.length > 0 && deadlineMs !== checkDeadlineMs) {
      throw new Error(
        `clients over HTTP reach the served app's lookups and expands, which keep the service's ${String(checkDeadlineMs)} ms deadline, so a run with them can't take a deadline of ${String(deadlineMs)} ms`,
      )
    }
    const database = new Database(url, checkDeadlineMs)
    let clock: DatabaseClock | undefined
    try {
      clock = await DatabaseClock.start(
        () => databaseTime(database),
        clockReadEveryMs,
        (reading) => {
          sink?.clock?.(reading)
        },
      )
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
    { bugs, quantumMs, delay, deadlineMs = checkDeadlineMs, world = [], sweepEveryMs, groupMode = 'index', overHttp = [], sink }: SystemOptions,
  ): Promise<Recorder> {
    const collector = new HistoryCollector()
    const output = sink ?? collector
    const pauseLog = new PauseLog(clock, delay, output)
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
    const system = { database, store, reads, snapshots, consumer, sweeper, checker, expander, lookup, watch }
    let httpClients: HttpClients | undefined
    try {
      httpClients = overHttp.length === 0 ? undefined : await serve(system, schema, planted, overHttp)
    } catch (error) {
      await watch.stop()
      await sweeper.stop()
      await consumer.stop()
      throw error
    }
    const recorder = new Recorder(system, clock, pauseLog, quantumMs, httpClients, collector, output)
    if (worldAt !== undefined) {
      recorder.writes = worldWrite
      recorder.recordWrite({ id: worldWrite, client: -1, sentAt, ackAt, updates: world, revision: worldAt })
    }
    return recorder
  }

  async write(client: number, updates: Update[]): Promise<Revision | undefined> {
    const id = (this.writes += 1)
    const sentAt = this.clock.now()
    this.writesInFlight.set(id, sentAt)
    const revision = await this.answered(client, 'write', sentAt, undefined, () => this.pauseLog.currentWrite.run(id, () => this.via(client).write(updates)))
    this.writesInFlight.delete(id)
    return revision === undefined ? undefined : this.recordWrite({ id, client, sentAt, ackAt: this.clock.now(), updates, revision })
  }

  async check(
    client: number,
    question: CheckQuestion,
    consistency: RecordedConsistency,
    version?: Version,
  ): Promise<{ allowed: boolean; snapshot: Revision } | undefined> {
    const sentAt = this.clock.now()
    const answer = await this.answered(client, 'check', sentAt, consistency, () => this.via(client).check(question, consistency))
    if (!answer) return undefined
    const { allowed, snapshot, chosenBy } = answer
    this.keep({ kind: 'check', client, sentAt, ackAt: this.clock.now(), question, consistency, snapshot, chosenBy, allowed, version })
    return { allowed, snapshot }
  }

  async read(client: number, filter: TupleFilter, consistency: RecordedConsistency): Promise<void> {
    const sentAt = this.clock.now()
    const answer = await this.answered(client, 'read', sentAt, consistency, () => this.via(client).read(filter, consistency, readLimit))
    if (!answer) return
    const { snapshot, tuples } = answer
    this.keep({ kind: 'read', client, sentAt, ackAt: this.clock.now(), filter, snapshot, tuples })
  }

  async expand(client: number, question: ExpandQuestion, consistency: RecordedConsistency): Promise<void> {
    const sentAt = this.clock.now()
    const answer = await this.answered(client, 'expand', sentAt, consistency, () => this.via(client).expand(question, consistency))
    if (!answer) return
    const { snapshot, tree, truncated } = answer
    this.keep({ kind: 'expand', client, sentAt, ackAt: this.clock.now(), question, snapshot, tree, truncated })
  }

  async lookup(client: number, question: LookupQuestion, consistency: RecordedConsistency, limit: number): Promise<void> {
    const { resourceType, permission, subject } = question
    const asked = {
      resourceType,
      permission,
      subject: formatSubject(subject),
      limit,
    }
    let request: Record<string, unknown> = { ...asked, consistency: apiConsistency(consistency, this.system.snapshots.epoch) }
    let pageConsistency = consistency
    let after: string | undefined
    let first: Revision | undefined
    for (;;) {
      const sentAt = this.clock.now()
      const page = await this.answered(client, 'lookup', sentAt, pageConsistency, async () => {
        const { resourceIds, lookedUpAt, cursor } = await this.via(client).lookupPage(request)
        return { resourceIds, snapshot: decodeZookie(lookedUpAt).revision, cursor }
      })
      if (!page) return
      const { resourceIds, snapshot, cursor } = page
      first ??= snapshot
      const more = cursor !== null
      this.keep({ kind: 'lookup', client, sentAt, ackAt: this.clock.now(), question, snapshot, first, after, limit, resourceIds, more })
      const last = resourceIds.at(-1)
      if (!more || last === undefined || (after !== undefined && last <= after)) return
      after = last
      request = { ...asked, cursor }
      pageConsistency = { mode: 'at_exact_snapshot', zookie: first }
    }
  }

  async watch(client: number, after: Revision, waitMs: number): Promise<void> {
    const sentAt = this.clock.now()
    const answer = await this.answered(client, 'watch', sentAt, { mode: 'at_exact_snapshot', zookie: after }, async () => {
      const query = { after: encodeZookie({ epoch: this.system.snapshots.epoch, revision: after }), waitMs: String(waitMs) }
      const { page, woken } = await this.via(client).watch(query)
      const changes = page.changes.map(({ revision, op, tuple }) => ({ revision: decodeZookie(revision).revision, op, tuple: parseTuple(tuple) }))
      return { next: decodeZookie(page.next).revision, changes, woken }
    })
    if (answer) this.keep({ kind: 'watch', client, sentAt, ackAt: this.clock.now(), after, ...answer })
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
    this.versions.splice(0, this.versions.length - recentKept)
    return version
  }

  history(): History {
    return { ...this.end(), entries: this.collector.entries, pauses: this.collector.pauses }
  }

  end(): RunEnd {
    return {
      startedAt: this.startedAt,
      versions: [...this.versions],
      quantumMs: this.quantumMs,
      clockReadings: [...this.clock.readings],
      cache: { ...this.system.checker.stats },
      gc: { ...this.system.sweeper.stats },
      lookup: { candidatesRefused: this.system.lookup.stats.candidatesRefused + (this.overHttp?.app.lookupStats.candidatesRefused ?? 0) },
      overHttp: [...(this.overHttp?.ids ?? [])],
    }
  }

  async finish(): Promise<void> {
    await this.clock.finish()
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
    const clockFailure = await this.clock.stop().then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    )
    await this.overHttp?.app.close()
    await this.system.watch.stop()
    await this.system.sweeper.stop()
    await this.system.consumer.stop()
    await this.system.database.close()
    this.sink.end?.(this.end())
    if (clockFailure) throw clockFailure
  }

  async caughtUp(): Promise<void> {
    await this.sink.caughtUp?.()
  }

  private async answered<T>(
    client: number,
    operation: Operation,
    sentAt: number,
    consistency: RecordedConsistency | undefined,
    call: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await call()
    } catch (error) {
      this.failed(client, operation, sentAt, error, consistency)
      return undefined
    }
  }

  private keep(entry: Entry): void {
    this.sink.record(entry, this.moment())
  }

  private moment(): Moment {
    return { inFlightSince: Math.min(Infinity, ...this.writesInFlight.values()), slackMs: clockSlackMs(this.clock.readings) }
  }

  private via(client: number): Transport {
    return this.overHttp?.ids.has(client) ? this.overHttp.transport : this.inProcess
  }

  private recordWrite(write: Omit<WriteEntry, 'kind'>): Revision {
    this.system.snapshots.noteCommitted(write.revision)
    this.keep({ kind: 'write', ...write })
    this.acknowledged.push(write.revision)
    this.acknowledged.splice(0, this.acknowledged.length - recentKept)
    return write.revision
  }

  private failed(client: number, operation: Operation, sentAt: number, error: unknown, consistency?: RecordedConsistency): void {
    const code = codeOf(error)
    const message = error instanceof Error ? error.message : String(error)
    const exactSnapshot = consistency?.mode === 'at_exact_snapshot' ? consistency.zookie : undefined
    this.keep({ kind: 'failure', client, sentAt, ackAt: this.clock.now(), operation, code, message, exactSnapshot })
  }
}
