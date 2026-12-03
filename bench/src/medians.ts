import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fieldsOf } from './json.ts'
import { sessionFile } from './paths.ts'

export interface Pattern {
  readonly [key: string]: Pattern | string | number | boolean | undefined
}

export interface Session {
  file: string
  counted: { run: unknown; attempt: unknown }[]
}

function matches(value: unknown, pattern: Pattern): boolean {
  const fields = fieldsOf(value)
  return Object.entries(pattern).every(([key, expected]) => (typeof expected === 'object' ? matches(fields[key], expected) : fields[key] === expected))
}

export function sessionOf(file: string, record: unknown): Session {
  const { cells } = fieldsOf(record)
  if (!Array.isArray(cells)) throw new Error(`${file} has no cells`)
  const counted = cells.flatMap((cell: unknown) => {
    const { run, contaminated, attempts } = fieldsOf(cell)
    const attempt: unknown = contaminated === false && Array.isArray(attempts) ? attempts.at(-1) : undefined
    return fieldsOf(attempt).valid === true ? [{ run, attempt }] : []
  })
  return { file, counted }
}

export async function sessionsOf(results: string, experiment: string): Promise<Session[]> {
  const dir = join(results, experiment)
  const files = (await readdir(dir, { recursive: true })).filter((entry) => sessionFile.test(entry)).sort()
  return Promise.all(
    files.map(async (file) => {
      const record: unknown = JSON.parse(await readFile(join(dir, file), 'utf8'))
      return sessionOf(join(experiment, file), record)
    }),
  )
}

export function medianOf(sessions: readonly Session[], run: Pattern, metric: readonly string[]): number {
  const values = sessions.map(({ file, counted }) => {
    const matching = counted.filter((candidate) => matches(candidate.run, run))
    const [only] = matching
    if (only === undefined || matching.length > 1) throw new Error(`${file} has ${String(matching.length)} valid runs matching ${JSON.stringify(run)}`)
    const value = metric.reduce<unknown>((at, key) => fieldsOf(at)[key], only.attempt)
    if (typeof value !== 'number') throw new Error(`${file} has no number at ${metric.join('.')} for ${JSON.stringify(run)}`)
    return value
  })
  const sorted = values.toSorted((first, second) => first - second)
  const low = sorted[Math.ceil(sorted.length / 2) - 1]
  const high = sorted[Math.floor(sorted.length / 2)]
  if (low === undefined || high === undefined) throw new Error(`no sessions for ${JSON.stringify(run)}`)
  return (low + high) / 2
}
