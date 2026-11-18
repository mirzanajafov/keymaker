import type { HistogramSnapshot } from './histogram.ts'

export interface ServiceStats {
  checks: { evaluation: HistogramSnapshot; cache: Record<string, number> }
  database: { checkQueries: number; poolWait: HistogramSnapshot }
  eventLoopDelay: HistogramSnapshot
  cpuMicros: number
}
