import type { CacheStats, CheckQuestion } from '@keymaker/service/check/checker'
import type { HeldSnapshot } from '@keymaker/service/check/snapshots'
import type { SweepStats } from '@keymaker/service/gc/sweeper'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import type { LookupQuestion, LookupStats } from '@keymaker/service/lookup/lookup'
import type { Change, Revision, Tuple, TupleFilter, Update } from '@keymaker/service/store/tuples'

export type RecordedConsistency =
  { mode: 'minimize_latency' } | { mode: 'fully_consistent' } | { mode: 'at_least_as_fresh' | 'at_exact_snapshot'; zookie: Revision }

export type Operation = 'write' | 'check' | 'read' | 'expand' | 'lookup' | 'watch'

export interface ExpandQuestion {
  objectType: string
  objectId: string
  permission: string
}

interface Timed {
  client: number
  sentAt: number
  ackAt: number
}

export type Entry =
  | (Timed & { kind: 'write'; id: number; updates: Update[]; revision: Revision })
  | (Timed & {
      kind: 'check'
      question: CheckQuestion
      consistency: RecordedConsistency
      snapshot: Revision
      chosenBy: HeldSnapshot['chosenBy'] | undefined
      allowed: boolean
      version: Version | undefined
    })
  | (Timed & { kind: 'read'; filter: TupleFilter; snapshot: Revision; tuples: Tuple[] })
  | (Timed & { kind: 'expand'; question: ExpandQuestion; snapshot: Revision; tree: ExpandNode; truncated: boolean })
  | (Timed & {
      kind: 'lookup'
      question: LookupQuestion
      snapshot: Revision
      first: Revision
      after: string | undefined
      limit: number
      resourceIds: string[]
      more: boolean
    })
  | (Timed & { kind: 'watch'; after: Revision; next: Revision; changes: Change[]; woken: boolean | undefined })
  | (Timed & { kind: 'failure'; operation: Operation; code: string; message: string; exactSnapshot: Revision | undefined })

export type WriteEntry = Extract<Entry, { kind: 'write' }>
export type CheckEntry = Extract<Entry, { kind: 'check' }>
export type ReadEntry = Extract<Entry, { kind: 'read' }>
export type ExpandEntry = Extract<Entry, { kind: 'expand' }>
export type LookupEntry = Extract<Entry, { kind: 'lookup' }>
export type WatchEntry = Extract<Entry, { kind: 'watch' }>
export type FailureEntry = Extract<Entry, { kind: 'failure' }>

export interface Version {
  document: string
  zookie: Revision
  checkStartedAt: number
}

export type ClockReading = { at: number; offsetMs: number; roundTripMs: number } | { at: number; failure: string }

export interface Pause {
  write: number
  startedAt: number
  endedAt: number
}

export interface Moment {
  inFlightSince: number
  slackMs: number
}

export interface History {
  startedAt: number
  entries: Entry[]
  versions: Version[]
  pauses: Pause[]
  quantumMs: number
  clockReadings: ClockReading[]
  cache: CacheStats
  gc: SweepStats
  lookup: LookupStats
  overHttp: number[]
}

export function revive(_key: string, value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'bigint' in value && typeof value.bigint === 'string' && Object.keys(value).length === 1)
    return BigInt(value.bigint)
  return value
}

export function isSent({ client }: Entry): boolean {
  return client >= 0
}

export function operationsSent({ entries }: History): Entry[] {
  return entries.filter(isSent)
}

export function replaceBigints(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { bigint: value.toString() } : value
}

export function serialize(history: History): string {
  return JSON.stringify(history, replaceBigints)
}

function isHistory(value: unknown): value is History {
  if (typeof value !== 'object' || value === null) return false
  const fields: Record<string, unknown> = { ...value }
  return (
    ['entries', 'versions', 'pauses', 'clockReadings', 'overHttp'].every((field) => Array.isArray(fields[field])) &&
    ['startedAt', 'quantumMs'].every((field) => typeof fields[field] === 'number') &&
    ['cache', 'gc', 'lookup'].every((field) => typeof fields[field] === 'object' && fields[field] !== null)
  )
}

export function deserialize(text: string): History {
  const parsed: unknown = JSON.parse(text, revive)
  if (!isHistory(parsed)) throw new Error('the file is not a recorded harness history')
  return parsed
}
