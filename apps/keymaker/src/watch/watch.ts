import type { Listener } from '../store/listener.ts'
import type { ChangesRead, TupleStore } from '../store/tuple-store.ts'
import type { Revision } from '../store/tuples.ts'

export const changesPerWatch = 1000
export const longestWaitMs = 30_000
const revisionsPerWatch = 1000

export interface Watched extends ChangesRead {
  woken: boolean
}

export class Watch {
  private readonly waiting = new Set<() => void>()
  private listener: Listener | undefined
  private stopped = false

  private constructor(private readonly store: TupleStore) {}

  static async start(store: TupleStore): Promise<Watch> {
    const watch = new Watch(store)
    watch.listener = await store.onChanges(() => {
      watch.wakeEveryone()
    })
    return watch
  }

  async changesAfter(after: Revision, waitMs: number): Promise<Watched> {
    const givesUpAt = performance.now() + waitMs
    let woken = false
    for (;;) {
      const nextWrite = this.nextWrite(Math.max(0, givesUpAt - performance.now()))
      try {
        const read = await this.store.readChanges(after, revisionsPerWatch, changesPerWatch)
        if (read.through > after || performance.now() >= givesUpAt || this.stopped) return { ...read, woken }
        woken = await nextWrite.done
      } finally {
        nextWrite.cancel()
      }
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.wakeEveryone()
    await this.listener?.stop()
  }

  private nextWrite(waitMs: number): { done: Promise<boolean>; cancel: () => void } {
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const wake = () => {
      resolve(true)
    }
    const timer = setTimeout(() => {
      resolve(false)
    }, waitMs)
    this.waiting.add(wake)
    return {
      done: promise,
      cancel: () => {
        clearTimeout(timer)
        this.waiting.delete(wake)
      },
    }
  }

  private wakeEveryone(): void {
    for (const wake of this.waiting) wake()
    this.waiting.clear()
  }
}
