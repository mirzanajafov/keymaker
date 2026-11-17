import { AsyncLocalStorage } from 'node:async_hooks'
import { Checker, type CheckQuestion, checkDeadlineMs } from '@keymaker/service/check/checker'
import { type SweepOutcome, Sweeper } from '@keymaker/service/gc/sweeper'
import { IndexConsumer } from '@keymaker/service/groups/index-consumer'
import { type Consistency, Snapshots } from '@keymaker/service/check/snapshots'
import { KeymakerError } from '@keymaker/service/errors'
import type { DelayPoint, PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { CheckReads } from '@keymaker/service/store/check-reads'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'
import type { Revision, TupleFilter, Update } from '@keymaker/service/store/tuples'
import type { Entry, History, Operation, Pause, RecordedConsistency, Version } from './history.ts'

type WriteEntry = Extract<Entry, { kind: 'write' }>

export type Delay = (point: DelayPoint, detail: string) => Promise<boolean>

function preciseNow(): number {
  return performance.timeOrigin + performance.now()
}

export interface SystemOptions {
  bugs: readonly PlantedBug[]
  quantumMs: number
  delay: Delay
  deadlineMs?: number
  world?: Update[]
  sweepEveryMs?: number
}

interface Clock {
  now: () => number
  slackMs: number
}

interface System {
  database: Database
  store: TupleStore
  snapshots: Snapshots
  consumer: IndexConsumer
  sweeper: Sweeper
  checker: Checker
}

class PauseLog {
  readonly pauses: Pause[] = []
  readonly currentWrite = new AsyncLocalStorage<number>()

  constructor(
    private readonly clock: Clock,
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
    private readonly clock: Clock,
    private readonly pauseLog: PauseLog,
    private readonly quantumMs: number,
  ) {
    this.startedAt = clock.now()
  }

  static async start(url: string, schema: Schema, options: SystemOptions): Promise<Recorder> {
    const database = new Database(url, checkDeadlineMs)
    try {
      return await Recorder.startOn(database, schema, options)
    } catch (error) {
      await database.close()
      throw error
    }
  }

  private static async startOn(
    database: Database,
    schema: Schema,
    { bugs, quantumMs, delay, deadlineMs = checkDeadlineMs, world = [], sweepEveryMs }: SystemOptions,
  ): Promise<Recorder> {
    const before = preciseNow()
    const [reading] = await database.query<{ now: Date }>('SELECT clock_timestamp() AS now')
    const after = preciseNow()
    if (!reading) throw new Error('reading the database clock returned no row')
    const offsetMs = reading.now.getTime() - (before + after) / 2
    const clock = { now: () => preciseNow() + offsetMs, slackMs: after - before + 2 }
    const pauseLog = new PauseLog(clock, delay)
    const planted = { bugs: new Set(bugs), pause: (point: DelayPoint, detail: string) => pauseLog.pause(point, detail) }
    const store = new TupleStore(database, planted)
    const snapshots = await Snapshots.load(store, quantumMs, planted)
    const worldWrite = 1
    const sentAt = clock.now()
    const worldAt = world.length === 0 ? undefined : await pauseLog.currentWrite.run(worldWrite, () => store.write(world))
    const ackAt = clock.now()
    const consumer = await IndexConsumer.start(store, schema, planted, { fullReadTimeoutMs: checkDeadlineMs })
    const sweeper =
      sweepEveryMs === undefined
        ? new Sweeper(store, snapshots, consumer.index, planted, 0)
        : Sweeper.start(store, snapshots, consumer.index, planted, { windowMs: 0, everyMs: sweepEveryMs })
    const checker = new Checker(schema, new CheckReads(database), planted, consumer.index, deadlineMs)
    const recorder = new Recorder({ database, store, snapshots, consumer, sweeper, checker }, clock, pauseLog, quantumMs)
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
      cache: { ...this.system.checker.stats },
      gc: { ...this.system.sweeper.stats },
    }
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

  private forService(consistency: RecordedConsistency): Consistency {
    if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
    return { mode: consistency.mode, zookie: { epoch: this.system.snapshots.epoch, revision: consistency.zookie } }
  }

  private failed(client: number, operation: Operation, sentAt: number, error: unknown, consistency?: RecordedConsistency): void {
    const code = error instanceof KeymakerError ? error.code : 'unexpected'
    const message = error instanceof Error ? error.message : String(error)
    const exactSnapshot = consistency?.mode === 'at_exact_snapshot' ? consistency.zookie : undefined
    this.entries.push({ kind: 'failure', client, sentAt, ackAt: this.clock.now(), operation, code, message, exactSnapshot })
  }
}
