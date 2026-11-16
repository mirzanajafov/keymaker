import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { Revision, Tuple, TupleFilter, Update } from '@keymaker/service/store/tuples'

export type RecordedConsistency =
  { mode: 'minimize_latency' } | { mode: 'fully_consistent' } | { mode: 'at_least_as_fresh' | 'at_exact_snapshot'; zookie: Revision }

interface Timed {
  client: number
  sentAt: number
  ackAt: number
}

export type Entry =
  | (Timed & { kind: 'write'; id: number; updates: Update[]; revision: Revision })
  | (Timed & { kind: 'check'; question: CheckQuestion; consistency: RecordedConsistency; snapshot: Revision; allowed: boolean; version: Version | undefined })
  | (Timed & { kind: 'read'; filter: TupleFilter; snapshot: Revision; tuples: Tuple[] })
  | (Timed & { kind: 'failure'; operation: string; code: string; message: string })

export interface Version {
  document: string
  zookie: Revision
  checkStartedAt: number
}

export interface Pause {
  write: number
  startedAt: number
  endedAt: number
}

export interface History {
  startedAt: number
  entries: Entry[]
  versions: Version[]
  pauses: Pause[]
  writtenAt: Map<Revision, number>
  quantumMs: number
  clockSlackMs: number
}
