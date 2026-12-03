import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { type LineChart, lineChart, themes } from './line-chart.ts'
import { medianOf, sessionsOf } from './medians.ts'
import { roots } from './paths.ts'

const chartsDir = new URL('../charts/', import.meta.url)

const e7s = await sessionsOf(roots.results, 'e7s')
const depths = [1, 8, 32]
const groupArms = [
  { name: 'Keymaker walk', check: { switches: { checkCaches: false, groupMode: 'walk' }, spiceDb: undefined } },
  { name: 'Keymaker index', check: { switches: { checkCaches: false, groupMode: 'index' }, spiceDb: undefined } },
  { name: 'SpiceDB', check: { switches: { checkCaches: false }, spiceDb: { transport: 'grpc' } } },
]

const depth: LineChart = {
  title: 'Check latency against nesting depth',
  subtitle: `p50 of uncached allowed checks at 50 a second, the median of ${String(e7s.length)} sessions (e7s)`,
  x: { title: 'groups in the chain', ticks: [1, 8, 16, 24, 32].map((count) => ({ at: count, label: String(count) })) },
  y: { title: 'ms', step: 5 },
  series: groupArms.map(({ name, check }) => ({
    name,
    points: depths.map((count) => ({
      x: count,
      y: medianOf(e7s, { check: { world: `depth-${String(count)}`, subject: 'allowed', ...check } }, ['client', 'p50Ms']),
    })),
  })),
  value: (ms) => `${ms.toPrecision(3)} ms`,
}

const e6 = await sessionsOf(roots.results, 'e6')
const writerCounts = [1, 2, 4, 16, 64]
const schemes = [
  { name: 'counter row', scheme: 'a' },
  { name: 'xid8 prototype', scheme: 'b' },
]

const writes: LineChart = {
  title: 'Write throughput against concurrent writers',
  subtitle: `One tuple a write, each writer in a closed loop, the median of ${String(e6.length)} sessions (e6)`,
  x: { title: 'writers, on a log scale', ticks: [1, 2, 4, 8, 16, 32, 64].map((count) => ({ at: Math.log2(count), label: String(count) })) },
  y: { title: 'writes a second', step: 500 },
  series: schemes.map(({ name, scheme }) => ({
    name,
    points: writerCounts.map((count) => ({
      x: Math.log2(count),
      y: medianOf(e6, { write: { scheme, writers: count, tuplesPerWrite: 1, readsRate: undefined } }, ['writes', 'perSecond']),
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
