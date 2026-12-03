import type { MeasuredRun } from './experiments.ts'
import type { RunRecord, StoodSession } from './session.ts'

export interface Counted {
  run: MeasuredRun
  attempt: RunRecord['attempts'][number]
}

export interface Session {
  file: string
  counted: Counted[]
}

export function sessionOf({ file, record }: StoodSession): Session {
  const counted = record.cells.flatMap((cell) => {
    if ('steps' in cell || cell.contaminated) return []
    const attempt = cell.attempts.at(-1)
    return attempt?.valid === true ? [{ run: cell.run, attempt }] : []
  })
  return { file, counted }
}

export function medianOf(sessions: readonly Session[], what: string, metric: (counted: Counted) => number | undefined): number {
  const values = sessions.map(({ file, counted }) => {
    const found = counted.map(metric).filter((value) => value !== undefined)
    const [only] = found
    if (only === undefined || found.length > 1) throw new Error(`${file} has ${String(found.length)} valid runs of ${what}`)
    return only
  })
  const sorted = values.toSorted((first, second) => first - second)
  const low = sorted[Math.ceil(sorted.length / 2) - 1]
  const high = sorted[Math.floor(sorted.length / 2)]
  if (low === undefined || high === undefined) throw new Error(`no sessions for ${what}`)
  return (low + high) / 2
}
