import { Random } from '@keymaker/service/test-support/random'
import type { Cell } from './cell.ts'
import type { Run } from './experiments.ts'

export type AnchorOutcome = { p50Ms: number } | { failure: string }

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

export function runName(run: Run): string {
  return 'check' in run ? cellName(run.check) : `empty-${run.empty}`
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

export function openingProblems(opening: AnchorOutcome, firstStood: number | undefined): string[] {
  if ('failure' in opening) return [`the opening anchor ${opening.failure}, so no cell ran`]
  if (firstStood === undefined || drift(opening.p50Ms, firstStood) <= anchorLimit) return []
  return [
    `the opening anchor's client p50 of ${ms(opening.p50Ms)} is ${percent(drift(opening.p50Ms, firstStood))} from the first session that stood (${ms(firstStood)}), so no cell ran`,
  ]
}

export function closingProblems(
  openingP50Ms: number,
  closing: AnchorOutcome,
  contaminatedCells: readonly string[],
  invalidFloors: readonly string[] = [],
): string[] {
  const problems = [
    ...(contaminatedCells.length > 0 ? [`these cells were contaminated: ${contaminatedCells.join(', ')}`] : []),
    ...(invalidFloors.length > 0 ? [`these floors weren't valid: ${invalidFloors.join(', ')}`] : []),
  ]
  if ('failure' in closing) return [...problems, `the closing anchor ${closing.failure}`]
  if (drift(closing.p50Ms, openingP50Ms) <= anchorLimit) return problems
  return [
    ...problems,
    `the closing anchor's client p50 of ${ms(closing.p50Ms)} is ${percent(drift(closing.p50Ms, openingP50Ms))} from the opening one (${ms(openingP50Ms)})`,
  ]
}
