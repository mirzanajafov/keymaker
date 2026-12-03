import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Cell } from './cell.ts'
import { type LineChart, lineChart, themes } from './line-chart.ts'
import { type Counted, medianOf, sessionOf } from './medians.ts'
import { roots } from './paths.ts'
import { stoodSessions } from './session.ts'

const chartsDir = new URL('../charts/', import.meta.url)

const e7s = (await stoodSessions('e7s', roots)).map(sessionOf)
const depths = [1, 8, 32]
const groupArms = [
  { name: 'Keymaker walk', serves: (cell: Cell) => cell.spiceDb === undefined && cell.switches.groupMode === 'walk' },
  { name: 'Keymaker index', serves: (cell: Cell) => cell.spiceDb === undefined && cell.switches.groupMode === 'index' },
  { name: 'SpiceDB', serves: (cell: Cell) => cell.spiceDb?.transport === 'grpc' && cell.spiceDb.setup === 'matched' },
]

const uncachedAllowedP50 =
  (world: string, serves: (cell: Cell) => boolean) =>
  ({ run, attempt }: Counted) =>
    'check' in run &&
    'client' in attempt &&
    run.check.world === world &&
    run.check.subject === 'allowed' &&
    run.check.rate === 50 &&
    run.check.seconds === 70 &&
    !run.check.switches.checkCaches &&
    serves(run.check)
      ? attempt.client.p50Ms
      : undefined

const depth: LineChart = {
  title: 'Check latency against nesting depth',
  subtitle: `p50 of uncached allowed checks at 50 a second, the median of ${String(e7s.length)} sessions (e7s)`,
  x: { title: 'groups in the chain', ticks: depths.map((count) => ({ at: count, label: String(count) })) },
  y: { title: 'ms', step: 5 },
  series: groupArms.map(({ name, serves }) => ({
    name,
    points: depths.map((count) => {
      const world = `depth-${String(count)}`
      return { x: count, y: medianOf(e7s, `${name} on ${world}`, uncachedAllowedP50(world, serves)) }
    }),
  })),
  value: (ms) => `${ms.toPrecision(3)} ms`,
}

const e6 = (await stoodSessions('e6', roots)).map(sessionOf)
const writerCounts = [1, 2, 4, 16, 64]
const schemes = [
  { name: 'counter row', scheme: 'a' },
  { name: 'xid8 prototype', scheme: 'b' },
] as const

const writesPerSecond =
  (scheme: 'a' | 'b', writers: number) =>
  ({ run, attempt }: Counted) =>
    'write' in run &&
    'writes' in attempt &&
    run.write.scheme === scheme &&
    run.write.writers === writers &&
    run.write.tuplesPerWrite === 1 &&
    run.write.seconds === 70 &&
    run.write.readsRate === undefined
      ? attempt.writes.perSecond
      : undefined

const writes: LineChart = {
  title: 'Write throughput against concurrent writers',
  subtitle: `One tuple a write, each writer in a closed loop, the median of ${String(e6.length)} sessions (e6)`,
  x: { title: 'writers, on a log scale', ticks: writerCounts.map((count) => ({ at: Math.log2(count), label: String(count) })) },
  y: { title: 'writes a second', step: 500 },
  series: schemes.map(({ name, scheme }) => ({
    name,
    points: writerCounts.map((count) => ({
      x: Math.log2(count),
      y: medianOf(e6, `${name} with ${String(count)} writers`, writesPerSecond(scheme, count)),
    })),
  })),
  value: (perSecond) => Math.round(perSecond).toLocaleString('en-US'),
}

await mkdir(chartsDir, { recursive: true })
await Promise.all(
  Object.entries({ depth, writes }).flatMap(([name, chart]) =>
    themes.map((theme) => writeFile(new URL(`${name}-${theme.name}.svg`, chartsDir), lineChart(chart, theme))),
  ),
)
console.info(`charts written to ${fileURLToPath(chartsDir)}`)
