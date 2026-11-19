import type { CacheOccupancy } from '../check/checker.ts'
import type { HeldSnapshot } from '../check/snapshots.ts'
import type { IndexEntries } from '../groups/group-index.ts'
import type { HistogramSnapshot } from './histogram.ts'

export interface ServiceStats {
  checks: { evaluation: HistogramSnapshot; cache: Record<string, number>; occupancy: CacheOccupancy }
  database: { checkQueries: number; poolWait: HistogramSnapshot }
  groupIndex: {
    apply: { member: HistogramSnapshot; nest: HistogramSnapshot; unnest: HistogramSnapshot }
    lag: HistogramSnapshot
    lagsBelowZero: number
    entries: IndexEntries
    builtInMs: number
  }
  snapshots: Record<HeldSnapshot['chosenBy'], number>
  eventLoopDelay: HistogramSnapshot
  cpuMicros: number
  heapUsedBytes: number
}
