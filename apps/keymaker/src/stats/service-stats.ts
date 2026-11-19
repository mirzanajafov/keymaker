import type { HistogramSnapshot } from './histogram.ts'

export interface IndexEntries {
  memberships: number
  descendantPairs: number
  history: number
}

export interface GroupIndexStats {
  apply: { member: HistogramSnapshot; nest: HistogramSnapshot; unnest: HistogramSnapshot }
  lag: HistogramSnapshot
  entries: IndexEntries
  builtInMs: number
}

export interface ServiceStats {
  checks: { evaluation: HistogramSnapshot; cache: Record<string, number> }
  database: { checkQueries: number; poolWait: HistogramSnapshot }
  groupIndex: GroupIndexStats
  eventLoopDelay: HistogramSnapshot
  cpuMicros: number
}
