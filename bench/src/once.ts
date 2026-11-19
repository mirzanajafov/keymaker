import { mkdir, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { groupModes } from '@keymaker/service/config'
import { type Cell, runUntilQuiet } from './cell.ts'
import { withLab } from './lab.ts'
import { rawPath } from './paths.ts'
import { shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'

const usage = 'usage: once.ts --world <name> [--subject allowed|denied] [--rate <checks a second>] [--seconds <n>] [--no-caches] [--group-mode index|walk|cte]'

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
    'group-mode': { type: 'string', default: 'index' },
  },
  allowNegative: true,
})
if (values.world === undefined) throw new Error(usage)
if (values.subject !== 'allowed' && values.subject !== 'denied') throw new Error(`--subject must be allowed or denied\n${usage}`)
const groupMode = groupModes.find((mode) => mode === values['group-mode'])
if (groupMode === undefined) throw new Error(`--group-mode must be one of ${groupModes.join(', ')}\n${usage}`)
const cell: Cell = {
  world: values.world,
  subject: values.subject,
  rate: positive(values.rate, '--rate'),
  seconds: positive(values.seconds, '--seconds'),
  switches: { checkCaches: values.caches, groupMode },
}

if (cell.seconds < shortestRunSeconds)
  throw new Error(`--seconds must be at least ${String(shortestRunSeconds)}, or the run has too few samples to judge\n${usage}`)

const rawDir = `once/${new Date().toISOString().replaceAll(':', '-')}`
const directory = rawPath(rawDir)
await mkdir(directory, { recursive: true })
const { session, outcome } = await withLab((lab) =>
  withSampling(async (sampling) => ({ session: await waitUntilQuiet(sampling), outcome: await runUntilQuiet(lab, sampling, cell, rawDir, 'kept') })),
)
const summary = { session, contaminated: !outcome.quiet, attempts: outcome.attempts.map(({ result }) => result) }
await writeFile(`${directory}summary.json`, `${JSON.stringify(summary, null, 2)}\n`)
if (outcome.quiet) await writeFile(`${directory}stats.json`, `${JSON.stringify(outcome.counted.stats)}\n`)
console.info(JSON.stringify(summary, null, 2))
if (!outcome.quiet) throw new Error(`every attempt at the cell was noisy, so it counts as contaminated`)
