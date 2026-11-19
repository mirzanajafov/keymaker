import { Logger } from '@nestjs/common'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { RelationRef } from '../schema/schema.ts'
import { Histogram } from '../stats/histogram.ts'
import type { Listener } from '../store/listener.ts'
import type { RevisionStamp, TupleStore } from '../store/tuple-store.ts'
import type { Revision, Tuple } from '../store/tuples.ts'
import { GroupIndex } from './group-index.ts'

const changeLogPollMs = 100
const revisionsPerRead = 1000

export interface ConsumerOptions {
  fullReadTimeoutMs: number
  pollMs?: number
}

class FullReadFailed extends Error {}

async function fullRead(store: TupleStore, groupLike: readonly RelationRef[], timeoutMs: number): Promise<{ tuples: Tuple[]; at: Revision }> {
  return store.readGroupLike(groupLike, timeoutMs).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    throw new FullReadFailed(`the group index's full read failed, with INDEX_FULL_READ_TIMEOUT_MS at ${String(timeoutMs)} ms: ${reason}`, { cause: error })
  })
}

export class IndexConsumer {
  readonly lag = new Histogram()
  private readonly logger = new Logger(IndexConsumer.name)
  private lagsReadBelowZero = 0
  private lastBuildMs = 0
  private stopped = false
  private notified = false
  private rebuildWanted = false
  private failing = false
  private wake: () => void = () => undefined
  private running: Promise<void> = Promise.resolve()
  private listener: Listener | undefined

  private constructor(
    private readonly store: TupleStore,
    private readonly groupLike: readonly RelationRef[],
    readonly index: GroupIndex,
    private readonly planted: Planted,
    private readonly fullReadTimeoutMs: number,
    private readonly pollMs: number,
  ) {}

  static async start(
    store: TupleStore,
    groupLike: readonly RelationRef[],
    planted: Planted,
    { fullReadTimeoutMs, pollMs = changeLogPollMs }: ConsumerOptions,
  ): Promise<IndexConsumer> {
    const started = performance.now()
    const { tuples, at } = await fullRead(store, groupLike, fullReadTimeoutMs)
    const index = new GroupIndex(groupLike, tuples, at, planted)
    const consumer = new IndexConsumer(store, groupLike, index, planted, fullReadTimeoutMs, pollMs)
    consumer.lastBuildMs = performance.now() - started
    consumer.listener = await store.onChanges(() => {
      consumer.notified = true
      consumer.wake()
    })
    consumer.running = consumer.follow()
    return consumer
  }

  rebuild(): void {
    this.rebuildWanted = true
    this.wake()
  }

  get builtInMs(): number {
    return this.lastBuildMs
  }

  get lagsBelowZero(): number {
    return this.lagsReadBelowZero
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.wake()
    await this.running
    await this.listener?.stop()
  }

  private async follow(): Promise<void> {
    while (!this.stopped) {
      this.notified = false
      const rebuilding = this.rebuildWanted
      this.rebuildWanted = false
      try {
        if (rebuilding) await this.rebuildFromAFullRead()
        await this.catchUp()
        if (this.failing) this.logger.log('the group index reads the change log again')
        this.failing = false
        await this.nap('notification')
      } catch (error) {
        const expired = error instanceof KeymakerError && error.code === 'revision_expired'
        if (expired) this.rebuildWanted = true
        if (!this.failing) this.logFailure(expired, error)
        this.failing = true
        await this.nap('stop')
      }
    }
  }

  private logFailure(expired: boolean, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error)
    if (expired) this.logger.warn(`the group index rebuilds from a full read: ${reason}`)
    else if (error instanceof FullReadFailed) this.logger.error(`the group index keeps trying: ${reason}`)
    else this.logger.error(`the group index could not read the change log, and keeps trying: ${reason}`)
  }

  private async rebuildFromAFullRead(): Promise<void> {
    const started = performance.now()
    const { tuples, at } = await fullRead(this.store, this.groupLike, this.fullReadTimeoutMs).catch((error: unknown) => {
      this.rebuildWanted = true
      throw error
    })
    this.index.rebuild(tuples, at)
    this.lastBuildMs = performance.now() - started
  }

  private async catchUp(): Promise<void> {
    for (;;) {
      if (this.planted.pause) await this.planted.pause('before-change-read', String(this.index.applied))
      const { changes, through, stamps } = await this.store.readChanges(this.index.applied, revisionsPerRead, this.groupLike.length > 0)
      if (through === this.index.applied) return
      if (this.planted.pause) await this.planted.pause('before-index-apply', String(through))
      this.index.apply(changes, through)
      this.recordLags(stamps)
    }
  }

  private recordLags(stamps: readonly RevisionStamp[]): void {
    const appliedAtMs = Date.now()
    for (const { writtenAtMs } of stamps) {
      const lagMs = appliedAtMs - writtenAtMs
      if (lagMs < 0) this.lagsReadBelowZero += 1
      this.lag.record(Math.max(0, lagMs))
    }
  }

  private async nap(wakeOn: 'notification' | 'stop'): Promise<void> {
    if (this.stopped || (wakeOn === 'notification' && (this.notified || this.rebuildWanted))) return
    const woken = Promise.withResolvers<undefined>()
    const wake = () => {
      woken.resolve(undefined)
    }
    this.wake = () => {
      if (wakeOn === 'notification' || this.stopped) wake()
    }
    const timer = setTimeout(wake, this.pollMs)
    await woken.promise
    clearTimeout(timer)
  }
}
