import { Random } from '@keymaker/service/test-support/random'
import type { Cell } from './cell.ts'
import type { Ladder, Run } from './experiments.ts'
import type { OrgCell } from './k6.ts'
import type { SpiceDbArm } from './lab.ts'
import { orgWorldName } from './worlds.ts'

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

const servedBy = (spiceDb: SpiceDbArm | undefined) =>
  spiceDb === undefined
    ? []
    : [
        `spicedb-${spiceDb.transport}`,
        ...(spiceDb.pools === 'shipped' ? ['shipped-pools'] : []),
        ...(spiceDb.dispatchCacheMaxCostBytes === undefined ? [] : [`cache-${String(spiceDb.dispatchCacheMaxCostBytes)}`]),
      ]

export function cellName({ world, subject, switches, spiceDb }: Pick<Cell, 'world' | 'subject' | 'switches' | 'spiceDb'>): string {
  const groups = { index: [], walk: ['no-index'], cte: ['cte'] }[switches.groupMode]
  const quantum = switches.quantumMs === undefined ? [] : [`q${String(switches.quantumMs)}`]
  return [world, subject, ...(switches.checkCaches ? [] : ['no-caches']), ...groups, ...quantum, ...servedBy(spiceDb)].join('-')
}

const noDedup = (dedup: boolean) => (dedup ? [] : ['no-dedup'])

export function orgName({ freshness, dedup, freshShare, spiceDb }: Pick<OrgCell, 'freshness' | 'dedup' | 'freshShare' | 'spiceDb'>): string {
  const fresh = freshShare > 0 ? [`fresh-${String(freshShare)}`] : []
  const quantum = freshness === 'fully_consistent' ? 'fully-consistent' : `q${String(freshness.quantumMs)}`
  return [orgWorldName, quantum, ...fresh, ...noDedup(dedup), ...servedBy(spiceDb)].join('-')
}

const ladderedName = (ladder: Ladder) => ('org' in ladder ? orgName(ladder.org) : cellName(ladder.cell))

export function runName(run: Run): string {
  if ('check' in run) return cellName(run.check)
  if ('org' in run) return orgName(run.org)
  if ('hot' in run) return [`hot-${run.hot.target}`, ...noDedup(run.hot.dedup), ...servedBy(run.hot.spiceDb)].join('-')
  if ('ladder' in run) return `${ladderedName(run.ladder)}-ladder`
  if ('churn' in run) return `churn-${run.churn.mode}-${run.churn.world}`
  if ('write' in run) {
    const { scheme, writers, tuplesPerWrite, readsRate } = run.write
    return `write-${scheme === 'b' ? 'b-' : ''}${String(writers)}x${String(tuplesPerWrite)}${readsRate === undefined ? '' : `-reads-${String(readsRate)}`}`
  }
  return `empty-${run.empty}`
}

export function stepName(ladder: Ladder, rate: number): string {
  return `${ladderedName(ladder)}-at-${String(rate)}`
}

export interface CountedCell {
  name: string
  cell: Cell
  p50Ms: number
  p99Ms: number
}

export interface Relative {
  p50: number
  p99: number
}

const sameKind = (one: Cell, other: Cell) =>
  one.subject === other.subject &&
  one.rate === other.rate &&
  one.switches.checkCaches === other.switches.checkCaches &&
  one.switches.groupMode === other.switches.groupMode &&
  one.switches.quantumMs === other.switches.quantumMs &&
  JSON.stringify(one.spiceDb) === JSON.stringify(other.spiceDb)

export function relativeTo(world: string, cells: readonly CountedCell[]): Record<string, Relative> {
  return Object.fromEntries(
    cells.flatMap(({ name, cell, p50Ms, p99Ms }) => {
      const reference = cells.find((candidate) => candidate.cell.world === world && sameKind(candidate.cell, cell))
      return reference === undefined ? [] : [[name, { p50: p50Ms / reference.p50Ms, p99: p99Ms / reference.p99Ms }]]
    }),
  )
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

export function closingProblems(openingP50Ms: number, closing: AnchorOutcome): string[] {
  if ('failure' in closing) return [`the closing anchor ${closing.failure}`]
  if (drift(closing.p50Ms, openingP50Ms) <= anchorLimit) return []
  return [
    `the closing anchor's client p50 of ${ms(closing.p50Ms)} is ${percent(drift(closing.p50Ms, openingP50Ms))} from the opening one (${ms(openingP50Ms)})`,
  ]
}
