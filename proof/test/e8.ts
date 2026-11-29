export function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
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
