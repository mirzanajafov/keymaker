import { Random } from '@keymaker/proof/random'
import type { Cell } from './cell.ts'

export interface AnchorReadings {
  opening: number | undefined
  closing: number | undefined
  firstStood: number | undefined
}

const anchorLimit = 0.1
const sessionName = /^session-(\d+)(\.json)?$/

export function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = new Random(seed)
  return items
    .map((item) => ({ item, key: random.next() }))
    .sort((first, second) => first.key - second.key)
    .map(({ item }) => item)
}

export function cellName({ world, subject, switches }: Cell): string {
  return [world, subject, ...(switches.checkCaches ? [] : ['no-caches']), ...(switches.groupIndex ? [] : ['no-index'])].join('-')
}

export function nextSessionNumber(names: readonly string[]): number {
  const numbers = names.flatMap((name) => {
    const number = sessionName.exec(name)?.[1]
    return number === undefined ? [] : [Number(number)]
  })
  return Math.max(0, ...numbers) + 1
}

const drift = (measured: number, reference: number) => Math.abs(measured / reference - 1)
const ms = (value: number) => `${value.toFixed(3)} ms`
const percent = (value: number) => `${(value * 100).toFixed(1)}%`

export function sessionProblems({ opening, closing, firstStood }: AnchorReadings, contaminatedCells: readonly string[]): string[] {
  if (opening === undefined) return ['the opening anchor was contaminated, so no cell ran']
  const problems: string[] = []
  if (firstStood !== undefined && drift(opening, firstStood) > anchorLimit) {
    problems.push(
      `the opening anchor's client p50 of ${ms(opening)} is ${percent(drift(opening, firstStood))} from the first session that stood (${ms(firstStood)})`,
    )
  }
  if (contaminatedCells.length > 0) problems.push(`these cells were contaminated: ${contaminatedCells.join(', ')}`)
  if (closing === undefined) problems.push('the closing anchor was contaminated')
  else if (drift(closing, opening) > anchorLimit) {
    problems.push(`the closing anchor's client p50 of ${ms(closing)} is ${percent(drift(closing, opening))} from the opening one (${ms(opening)})`)
  }
  return problems
}
