import type { Zookie } from '@keymaker/zookie'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { Epoch, TupleStore } from '../store/tuple-store.ts'
import type { Revision } from '../store/tuples.ts'

export type RevisionSource = Pick<TupleStore, 'head' | 'quantizedRevision' | 'epochs' | 'horizon'>

export type Consistency = { mode: 'minimize_latency' } | { mode: 'fully_consistent' } | { mode: 'at_least_as_fresh' | 'at_exact_snapshot'; zookie: Zookie }

interface ResolvedSnapshot {
  revision: Revision
  chosenBy: 'window' | 'zookie' | 'head' | 'exact'
}

export interface HeldSnapshot {
  revision: Revision
  chosenBy: ResolvedSnapshot['chosenBy'] | 'horizon'
  release: () => void
}

export type CheckChoices = Record<Consistency['mode'], Record<HeldSnapshot['chosenBy'], number>>

const noChoices = (): Record<HeldSnapshot['chosenBy'], number> => ({ window: 0, head: 0, zookie: 0, exact: 0, horizon: 0 })

export class Snapshots {
  private window: { endsAt: number; revision: Revision } | undefined
  private refreshing: Promise<Revision> | undefined
  private knownCommitted: Revision = 0n
  readonly checkChoices: CheckChoices = {
    minimize_latency: noChoices(),
    fully_consistent: noChoices(),
    at_least_as_fresh: noChoices(),
    at_exact_snapshot: noChoices(),
  }
  private readonly held = new Map<Revision, number>()
  private readonly ignoreZookies: boolean

  private constructor(
    private readonly store: RevisionSource,
    private readonly epochs: readonly Epoch[],
    readonly epoch: number,
    private gcHorizon: Revision,
    private readonly quantumMs: number,
    private readonly planted: Planted,
  ) {
    this.ignoreZookies = planted.bugs.has('quantize-ignores-zookie')
  }

  static async load(store: RevisionSource, quantumMs: number, planted: Planted): Promise<Snapshots> {
    const [epochs, horizon] = await Promise.all([store.epochs(), store.horizon()])
    const current = epochs.at(-1)
    if (!current) throw new Error('the epochs table has no row')
    return new Snapshots(store, epochs, current.epoch, horizon, quantumMs, planted)
  }

  get horizon(): Revision {
    return this.gcHorizon
  }

  async holdForCheck(consistency: Consistency): Promise<HeldSnapshot> {
    const held = await this.hold(consistency)
    this.checkChoices[consistency.mode][held.chosenBy] += 1
    return held
  }

  async hold(consistency: Consistency): Promise<HeldSnapshot> {
    const resolved = await this.resolve(consistency)
    const below = resolved.revision < this.gcHorizon
    if (below && resolved.chosenBy === 'exact') {
      throw new KeymakerError('revision_expired', `revision ${String(resolved.revision)} is below the GC horizon ${String(this.gcHorizon)}`)
    }
    const revision = below ? this.gcHorizon : resolved.revision
    const chosenBy = below ? 'horizon' : resolved.chosenBy
    this.held.set(revision, (this.held.get(revision) ?? 0) + 1)
    if (this.planted.pause) await this.planted.pause('between-snapshot-and-evaluation', String(revision))
    return {
      revision,
      chosenBy,
      release: () => {
        this.release(revision)
      },
    }
  }

  oldestHeld(): Revision | undefined {
    let oldest: Revision | undefined
    for (const revision of this.held.keys()) if (oldest === undefined || revision < oldest) oldest = revision
    return oldest
  }

  raiseHorizon(to: Revision): void {
    if (to > this.gcHorizon) this.gcHorizon = to
  }

  private async resolve(consistency: Consistency): Promise<ResolvedSnapshot> {
    switch (consistency.mode) {
      case 'minimize_latency':
        return { revision: await this.quantized(), chosenBy: 'window' }
      case 'fully_consistent':
        return { revision: await this.head(), chosenBy: 'head' }
      case 'at_least_as_fresh': {
        const [quantized, wanted] = await Promise.all([this.quantized(), this.committed(consistency.zookie)])
        return this.ignoreZookies || quantized >= wanted ? { revision: quantized, chosenBy: 'window' } : { revision: wanted, chosenBy: 'zookie' }
      }
      case 'at_exact_snapshot':
        return { revision: await this.committed(consistency.zookie), chosenBy: 'exact' }
    }
  }

  noteCommitted(revision: Revision): void {
    if (revision > this.knownCommitted) this.knownCommitted = revision
  }

  private release(revision: Revision): void {
    const holders = this.held.get(revision) ?? 0
    if (holders <= 1) this.held.delete(revision)
    else this.held.set(revision, holders - 1)
  }

  async committed({ epoch, revision }: Zookie): Promise<Revision> {
    const fromTheFuture = new KeymakerError(
      'revision_from_future',
      `the zookie names revision ${String(revision)} of epoch ${String(epoch)}, which isn't committed`,
    )
    if (epoch > this.epoch) throw fromTheFuture
    if (epoch < this.epoch) {
      if (!this.epochs.some((known) => known.epoch === epoch)) throw fromTheFuture
      const restoredHeads = this.epochs.filter((later) => later.epoch > epoch).map(({ startedAfter }) => startedAfter)
      if (restoredHeads.some((head) => revision > head)) throw fromTheFuture
      return revision
    }
    if (revision > this.knownCommitted && revision > (await this.head())) throw fromTheFuture
    return revision
  }

  private async head(): Promise<Revision> {
    const head = await this.store.head()
    this.noteCommitted(head)
    return head
  }

  private async quantized(): Promise<Revision> {
    if (this.window && Date.now() < this.window.endsAt) return this.window.revision
    if (this.refreshing) return this.refreshing
    const askedAt = Date.now()
    this.refreshing = this.store
      .quantizedRevision(this.quantumMs)
      .then(({ boundary, now, revision }) => {
        this.window = { endsAt: askedAt + boundary.getTime() + this.quantumMs - now.getTime(), revision }
        this.noteCommitted(revision)
        return revision
      })
      .finally(() => {
        this.refreshing = undefined
      })
    return this.refreshing
  }
}
