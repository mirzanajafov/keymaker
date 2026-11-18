import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Cell, runUntilQuiet } from './cell.ts'
import { withLab } from './lab.ts'
import { shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'

const usage = 'usage: once.ts --world <name> [--subject allowed|denied] [--rate <checks a second>] [--seconds <n>] [--no-caches] [--no-index]'

function positive(raw: string, what: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${what} must be a positive integer, got "${raw}"\n${usage}`)
  return Number(raw)
}

const { values } = parseArgs({
  options: {
    world: { type: 'string' },
    subject: { type: 'string', default: 'allowed' },
    rate: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '70' },
    caches: { type: 'boolean', default: true },
    index: { type: 'boolean', default: true },
  },
  allowNegative: true,
})
if (values.world === undefined) throw new Error(usage)
if (values.subject !== 'allowed' && values.subject !== 'denied') throw new Error(`--subject must be allowed or denied\n${usage}`)
const cell: Cell = {
  world: values.world,
  subject: values.subject,
  rate: positive(values.rate, '--rate'),
  seconds: positive(values.seconds, '--seconds'),
  switches: { checkCaches: values.caches, groupIndex: values.index },
}

if (cell.seconds < shortestRunSeconds)
  throw new Error(`--seconds must be at least ${String(shortestRunSeconds)}, or the run has too few samples to judge\n${usage}`)

const rawDir = `once/${new Date().toISOString().replaceAll(':', '-')}`
const directory = fileURLToPath(new URL(`../raw/${rawDir}/`, import.meta.url))
await mkdir(directory, { recursive: true })
const { stats, ...result } = await withLab((lab) =>
  withSampling(async (sampling) => {
    const session = await waitUntilQuiet(sampling)
    return { session, ...(await runUntilQuiet(lab, sampling, cell, rawDir)) }
  }),
)
await writeFile(`${directory}summary.json`, `${JSON.stringify(result, null, 2)}\n`)
await writeFile(`${directory}stats.json`, `${JSON.stringify(stats)}\n`)
console.info(JSON.stringify(result, null, 2))
