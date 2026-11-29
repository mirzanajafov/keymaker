import type { LookupPage } from '@keymaker/service/api/lookup-page'
import type { WatchPage } from '@keymaker/service/api/watch-page'
import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { HeldSnapshot } from '@keymaker/service/check/snapshots'
import { encodeZookie } from '@keymaker/service/check/zookie'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import type { Revision, Tuple, TupleFilter, Update } from '@keymaker/service/store/tuples'
import type { ExpandQuestion, RecordedConsistency } from './history.ts'

export interface Checked {
  allowed: boolean
  snapshot: Revision
  chosenBy: HeldSnapshot['chosenBy'] | undefined
}

export interface Read {
  snapshot: Revision
  tuples: Tuple[]
}

export interface Expanded {
  snapshot: Revision
  tree: ExpandNode
  truncated: boolean
}

export interface WatchQuery {
  after: string
  waitMs: string
}

export interface Watched {
  page: WatchPage
  woken: boolean | undefined
}

export interface Transport {
  write(updates: Update[]): Promise<Revision>
  check(question: CheckQuestion, consistency: RecordedConsistency): Promise<Checked>
  read(filter: TupleFilter, consistency: RecordedConsistency, limit: number): Promise<Read>
  expand(question: ExpandQuestion, consistency: RecordedConsistency): Promise<Expanded>
  lookupPage(request: Record<string, unknown>): Promise<LookupPage>
  watch(query: WatchQuery): Promise<Watched>
}

export function apiConsistency(consistency: RecordedConsistency, epoch: number): { mode: string; zookie?: string } {
  if (consistency.mode === 'minimize_latency' || consistency.mode === 'fully_consistent') return consistency
  return { mode: consistency.mode, zookie: encodeZookie({ epoch, revision: consistency.zookie }) }
}
