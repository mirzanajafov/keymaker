import { measuredOptions, summarize } from './measured.ts'
import { askOnce, statsAt } from './service.ts'

export const options = measuredOptions('ask')
export const handleSummary = summarize

export function ask(): void {
  askOnce()
}

export function edgeBefore(): void {
  statsAt('before')
}

export function edgeAfter(): void {
  statsAt('after')
}
