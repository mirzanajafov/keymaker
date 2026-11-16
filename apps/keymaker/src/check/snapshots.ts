import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { Epoch, TupleStore } from '../store/tuple-store.ts'
import type { Revision } from '../store/tuples.ts'
import type { Zookie } from './zookie.ts'

export type RevisionSource = Pick<TupleStore, 'head' | 'quantizedRevision' | 'epochs'>

export type Consistency = { mode: 'minimize_latency' } | { mode: 'fully_consistent' } | { mode: 'at_least_as_fresh' | 'at_exact_snapshot'; zookie: Zookie }

export interface ResolvedSnapshot {
  revision: Revision
  chosenBy: 'window' | 'zookie' | 'head' | 'exact'
}

export class Snapshots {
  private window: { endsAt: number; revision: Revision } | undefined
  private refreshing: Promise<Revision> | undefined
  private knownCommitted: Revision = 0n
  private readonly ignoreZookies: boolean

  private constructor(
    private readonly store: RevisionSource,
    private readonly epochs: readonly Epoch[],
    readonly epoch: number,
    private readonly quantumMs: number,
    planted: Planted,
  ) {
    this.ignoreZookies = planted.bugs.has('quantize-ignores-zookie')
  }

  static async load(store: RevisionSource, quantumMs: number, planted: Planted): Promise<Snapshots> {
    const epochs = await store.epochs()
    const current = epochs.at(-1)
    if (!current) throw new Error('the epochs table has no row')
    return new Snapshots(store, epochs, current.epoch, quantumMs, planted)
  }

  async resolve(consistency: Consistency): Promise<ResolvedSnapshot> {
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

  private async committed({ epoch, revision }: Zookie): Promise<Revision> {
    const fromTheFuture = new KeymakerError(
      'revision_from_future',
      `the zookie names revision ${String(revision)} of epoch ${String(epoch)}, which isn't committed`,
    )
    if (epoch > this.epoch) throw fromTheFuture
    if (epoch < this.epoch) {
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
