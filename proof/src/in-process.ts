import { type LookupPage, lookupPage } from '@keymaker/service/api/lookup-page'
import { watchPage } from '@keymaker/service/api/watch-page'
import type { Checker, CheckQuestion } from '@keymaker/service/check/checker'
import type { Consistency, Snapshots } from '@keymaker/service/check/snapshots'
import type { Expander } from '@keymaker/service/lookup/expander'
import type { Lookup } from '@keymaker/service/lookup/lookup'
import type { TupleStore } from '@keymaker/service/store/tuple-store'
import type { Revision, TupleFilter, Update } from '@keymaker/service/store/tuples'
import type { Watch } from '@keymaker/service/watch/watch'
import type { ExpandQuestion, RecordedConsistency } from './history.ts'
import type { Checked, Expanded, Read, Transport, Watched, WatchQuery } from './transport.ts'

interface ServiceInstances {
  store: TupleStore
  snapshots: Snapshots
  checker: Checker
  expander: Expander
  lookup: Lookup
  watch: Watch
}

export class InProcess implements Transport {
  constructor(private readonly service: ServiceInstances) {}

  async write(updates: Update[]): Promise<Revision> {
    return this.service.store.write(updates)
  }

  async check(question: CheckQuestion, consistency: RecordedConsistency): Promise<Checked> {
    const { revision: snapshot, chosenBy, release } = await this.service.snapshots.hold(this.forService(consistency))
    const { allowed } = await this.service.checker.check(question, snapshot).finally(release)
    return { allowed, snapshot, chosenBy }
  }

  async read(filter: TupleFilter, consistency: RecordedConsistency, limit: number): Promise<Read> {
    const { revision: snapshot, release } = await this.service.snapshots.hold(this.forService(consistency))
    const tuples = await this.service.store.read(filter, snapshot, { limit }).finally(release)
    return { snapshot, tuples }
  }

  async expand({ objectType, objectId, permission }: ExpandQuestion, consistency: RecordedConsistency): Promise<Expanded> {
    const { revision: snapshot, release } = await this.service.snapshots.hold(this.forService(consistency))
    const { tree, truncated } = await this.service.expander.expand(objectType, objectId, permission, snapshot).finally(release)
    return { snapshot, tree, truncated }
  }

  async lookupPage(request: Record<string, unknown>): Promise<LookupPage> {
    return lookupPage(request, this.service.snapshots, this.service.lookup)
  }

  async watch(query: WatchQuery): Promise<Watched> {
    return watchPage(query, this.service.snapshots, this.service.watch)
  }

  private forService(consistency: RecordedConsistency): Consistency {
    if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
    return { mode: consistency.mode, zookie: { epoch: this.service.snapshots.epoch, revision: consistency.zookie } }
  }
}
