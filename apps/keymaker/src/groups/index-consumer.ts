import { Logger } from '@nestjs/common'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { RelationRef, Schema } from '../schema/schema.ts'
import type { Listener } from '../store/listener.ts'
import type { TupleStore } from '../store/tuple-store.ts'
import type { Revision, Tuple } from '../store/tuples.ts'
import { GroupIndex } from './group-index.ts'

const changeLogPollMs = 100
const revisionsPerRead = 1000

export interface ConsumerOptions {
  fullReadTimeoutMs: number
  pollMs?: number
}

async function fullRead(store: TupleStore, groupLike: readonly RelationRef[], timeoutMs: number): Promise<{ tuples: Tuple[]; at: Revision }> {
  return store.readGroupLike(groupLike, timeoutMs).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`the group index's full read failed, with INDEX_FULL_READ_TIMEOUT_MS at ${String(timeoutMs)} ms: ${reason}`, { cause: error })
  })
}

export class IndexConsumer {
  private readonly logger = new Logger(IndexConsumer.name)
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
    schema: Schema,
    planted: Planted,
    { fullReadTimeoutMs, pollMs = changeLogPollMs }: ConsumerOptions,
  ): Promise<IndexConsumer> {
    const { tuples, at } = await fullRead(store, schema.groupLike, fullReadTimeoutMs)
    const index = new GroupIndex(schema.groupLike, tuples, at, planted)
    const consumer = new IndexConsumer(store, schema.groupLike, index, planted, fullReadTimeoutMs, pollMs)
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
      try {
        if (this.rebuildWanted) await this.rebuildFromAFullRead()
        await this.catchUp()
        if (this.failing) this.logger.log('the group index reads the change log again')
        this.failing = false
      } catch (error) {
        if (error instanceof KeymakerError && error.code === 'revision_expired') {
          this.logger.warn(`the group index rebuilds from a full read: ${error.message}`)
          this.rebuildWanted = true
          continue
        }
        if (!this.failing)
          this.logger.error(`the group index could not read the change log, and keeps trying: ${error instanceof Error ? error.message : String(error)}`)
        this.failing = true
      }
      await this.nap()
    }
  }

  private async rebuildFromAFullRead(): Promise<void> {
    const { tuples, at } = await fullRead(this.store, this.groupLike, this.fullReadTimeoutMs)
    this.index.rebuild(tuples, at)
    this.rebuildWanted = false
  }

  private async catchUp(): Promise<void> {
    for (;;) {
      const { changes, through } = await this.store.readChanges(this.index.applied, revisionsPerRead)
      if (through === this.index.applied) return
      if (this.planted.pause) await this.planted.pause('before-index-apply', String(through))
      this.index.apply(changes, through)
    }
  }

  private async nap(): Promise<void> {
    if (this.stopped || this.notified || this.rebuildWanted) return
    const woken = Promise.withResolvers<undefined>()
    const wake = () => {
      woken.resolve(undefined)
    }
    this.wake = wake
    const timer = setTimeout(wake, this.pollMs)
    await woken.promise
    clearTimeout(timer)
  }
}
