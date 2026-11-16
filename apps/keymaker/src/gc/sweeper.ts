import { Logger } from '@nestjs/common'
import type { Snapshots } from '../check/snapshots.ts'
import type { GroupIndex } from '../groups/group-index.ts'
import type { Planted } from '../planted/planted.ts'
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
  everyMs?: number | undefined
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
  private collectedThrough = 0n
  private readonly ignoresInFlight: boolean
  private readonly ignoresIndex: boolean

  private constructor(
    private readonly store: TupleStore,
    private readonly snapshots: Snapshots,
    private readonly index: GroupIndex,
    planted: Planted,
    private readonly windowMs: number,
  ) {
    this.ignoresInFlight = planted.bugs.has('gc-early')
    this.ignoresIndex = planted.bugs.has('gc-past-index')
  }

  static start(store: TupleStore, snapshots: Snapshots, index: GroupIndex, planted: Planted, { windowMs, everyMs }: SweeperOptions): Sweeper {
    const sweeper = new Sweeper(store, snapshots, index, planted, windowMs)
    if (everyMs !== undefined) sweeper.schedule(everyMs)
    return sweeper
  }

  async sweep(): Promise<Revision | undefined> {
    const windowed = await this.store.newestWrittenBefore(this.windowMs)
    const held = this.ignoresInFlight ? undefined : this.snapshots.oldestHeld()
    const applied = this.ignoresIndex ? undefined : this.index.applied
    const horizon = lowest(windowed, held, applied)
    this.stats.sweeps += 1
    if (held !== undefined && held < lowest(windowed, applied)) this.stats.heldByInFlight += 1
    if (applied !== undefined && applied < lowest(windowed, held)) this.stats.heldByIndex += 1
    if (horizon <= this.collectedThrough) return undefined
    if (horizon > this.snapshots.horizon) this.stats.horizonRaises += 1
    this.snapshots.raiseHorizon(horizon)
    await this.store.raiseHorizon(horizon)
    this.index.prune(horizon)
    await this.collect(horizon)
    this.collectedThrough = horizon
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

  private async collect(horizon: Revision): Promise<void> {
    let collected = rowsPerBatch
    while (collected === rowsPerBatch) {
      collected = await this.store.collectTuples(horizon, rowsPerBatch)
      this.stats.rowsCollected += collected
    }
    let forgotten = rowsPerBatch
    while (forgotten === rowsPerBatch) forgotten = await this.store.collectRevisions(horizon, rowsPerBatch)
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
