import { Logger } from '@nestjs/common'
import type { Planted } from '../planted/planted.ts'
import type { Schema } from '../schema/schema.ts'
import type { Listener } from '../store/listener.ts'
import type { TupleStore } from '../store/tuple-store.ts'
import { GroupIndex } from './group-index.ts'

const changeLogPollMs = 100
const revisionsPerRead = 1000

export interface ConsumerOptions {
  fullReadTimeoutMs: number
  pollMs?: number
}

export class IndexConsumer {
  private readonly logger = new Logger(IndexConsumer.name)
  private stopped = false
  private notified = false
  private failing = false
  private wake: () => void = () => undefined
  private running: Promise<void> = Promise.resolve()
  private listener: Listener | undefined

  private constructor(
    private readonly store: TupleStore,
    readonly index: GroupIndex,
    private readonly planted: Planted,
    private readonly pollMs: number,
  ) {}

  static async start(
    store: TupleStore,
    schema: Schema,
    planted: Planted,
    { fullReadTimeoutMs, pollMs = changeLogPollMs }: ConsumerOptions,
  ): Promise<IndexConsumer> {
    const { tuples, at } = await store.readGroupLike(schema.groupLike, fullReadTimeoutMs).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`the group index's full read failed, with INDEX_FULL_READ_TIMEOUT_MS at ${String(fullReadTimeoutMs)} ms: ${reason}`, { cause: error })
    })
    const consumer = new IndexConsumer(store, new GroupIndex(schema.groupLike, tuples, at, planted), planted, pollMs)
    consumer.listener = await store.onChanges(() => {
      consumer.notified = true
      consumer.wake()
    })
    consumer.running = consumer.follow()
    return consumer
  }

  private async catchUp(): Promise<void> {
    for (;;) {
      const { changes, through } = await this.store.readChanges(this.index.applied, revisionsPerRead)
      if (through === this.index.applied) return
      if (this.planted.pause) await this.planted.pause('before-index-apply', String(through))
      this.index.apply(changes, through)
    }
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
        await this.catchUp()
        if (this.failing) this.logger.log('the group index reads the change log again')
        this.failing = false
      } catch (error) {
        if (!this.failing)
          this.logger.error(`the group index could not read the change log, and keeps trying: ${error instanceof Error ? error.message : String(error)}`)
        this.failing = true
      }
      await this.nap()
    }
  }

  private async nap(): Promise<void> {
    if (this.stopped || this.notified) return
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
