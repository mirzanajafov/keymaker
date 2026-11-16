import { Logger } from '@nestjs/common'
import type { Snapshots } from '../check/snapshots.ts'
import type { GroupIndex } from '../groups/group-index.ts'
import type { TupleStore } from '../store/tuple-store.ts'
import type { Revision } from '../store/tuples.ts'

const rowsPerBatch = 1000

export interface SweepStats {
  sweeps: number
  horizonRaises: number
  rowsCollected: number
  heldByInFlight: number
  heldByIndex: number
}

export interface SweeperOptions {
  windowMs: number
  everyMs?: number
}

function lowest(first: Revision, ...rest: (Revision | undefined)[]): Revision {
  return rest.reduce<Revision>((low, revision) => (revision !== undefined && revision < low ? revision : low), first)
}

export class Sweeper {
  readonly stats: SweepStats = { sweeps: 0, horizonRaises: 0, rowsCollected: 0, heldByInFlight: 0, heldByIndex: 0 }
  private readonly logger = new Logger(Sweeper.name)
  private stopped = false
  private failing = false
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()

  private constructor(
    private readonly store: TupleStore,
    private readonly snapshots: Snapshots,
    private readonly index: GroupIndex,
    private readonly windowMs: number,
  ) {}

  static start(store: TupleStore, snapshots: Snapshots, index: GroupIndex, { windowMs, everyMs }: SweeperOptions): Sweeper {
    const sweeper = new Sweeper(store, snapshots, index, windowMs)
    if (everyMs !== undefined) sweeper.schedule(everyMs)
    return sweeper
  }

  async sweep(): Promise<Revision | undefined> {
    const windowed = await this.store.newestWrittenBefore(this.windowMs)
    const held = this.snapshots.oldestHeld()
    const applied = this.index.applied
    const horizon = lowest(windowed, held, applied)
    this.stats.sweeps += 1
    if (held !== undefined && held < lowest(windowed, applied)) this.stats.heldByInFlight += 1
    if (applied < lowest(windowed, held)) this.stats.heldByIndex += 1
    if (horizon <= this.snapshots.horizon) return undefined
    this.snapshots.raiseHorizon(horizon)
    await this.store.raiseHorizon(horizon)
    this.index.prune(horizon)
    this.stats.rowsCollected += await this.store.collect(horizon, rowsPerBatch)
    this.stats.horizonRaises += 1
    return horizon
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    await this.running
  }

  private schedule(everyMs: number): void {
    this.timer = setTimeout(() => {
      this.running = this.sweepAndLog().finally(() => {
        if (!this.stopped) this.schedule(everyMs)
      })
    }, everyMs)
  }

  private async sweepAndLog(): Promise<void> {
    try {
      await this.sweep()
      if (this.failing) this.logger.log('garbage collection sweeps again')
      this.failing = false
    } catch (error) {
      if (!this.failing)
        this.logger.error(`a garbage collection sweep failed, and the next one tries again: ${error instanceof Error ? error.message : String(error)}`)
      this.failing = true
    }
  }
}
