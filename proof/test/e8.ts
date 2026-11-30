export function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

function positiveIntegerIn(name: string, text: string): number {
  const value = text.trim()
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${name} takes positive integers, got "${value}"`)
  return Number(value)
}

export function positiveIntegerOf(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  return positiveIntegerIn(name, raw)
}

export function positiveIntegersOf(name: string): number[] {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return []
  return raw.split(',').map((part) => positiveIntegerIn(name, part))
}

export function bugsOf<Bug extends string>(text: string | undefined, known: readonly Bug[]): Bug[] {
  if (text === undefined || text.trim() === '') return [...known]
  return text.split(',').map((part) => {
    const bug = known.find((name) => name === part.trim())
    if (bug === undefined) throw new Error(`"${part.trim()}" is not a planted bug, which are ${known.join(', ')}`)
    return bug
  })
}

export function seedsOf(text: string): number[] {
  return text.split(',').flatMap((part) => {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim())
    if (!match?.[1]) throw new Error(`"${part}" is neither a seed nor a range of seeds like 1001-1020`)
    const first = Number(match[1])
    const last = Number(match[2] ?? match[1])
    if (last < first) throw new Error(`the range ${part} ends before it starts`)
    return Array.from({ length: last - first + 1 }, (_, index) => first + index)
  })
}

export interface Spread {
  median: number
  max: number
}

export function spreadOf(values: readonly number[]): Spread | undefined {
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[(sorted.length - 1) >> 1]
  const upper = sorted[sorted.length >> 1]
  const max = sorted.at(-1)
  if (lower === undefined || upper === undefined || max === undefined) return undefined
  return { median: (lower + upper) / 2, max }
}
