import { mkdir, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { groupModes } from '@keymaker/service/config'
import type { ServiceStats } from '@keymaker/service/stats/service-stats'
import { type Cell, type CellResult, type Outcome, runUntilQuiet } from './cell.ts'
import type { WriteLoad } from './k6.ts'
import { type Lab, withLab } from './lab.ts'
import { rawPath } from './paths.ts'
import { type Sampling, shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'
import { type WriteResult, writePoolSize, writesUntilQuiet } from './writes.ts'

const usage = [
  'usage: once.ts --world <name> [--subject allowed|denied] [--rate <checks a second>] [--seconds <n>] [--no-caches] [--group-mode index|walk|cte]',
  '   or: once.ts --writers <n> [--tuples <per write>] [--scheme a|b] [--reads <checks a second>] [--seconds <n>]',
].join('\n')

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
    writers: { type: 'string' },
    tuples: { type: 'string', default: '10' },
    reads: { type: 'string' },
    scheme: { type: 'string', default: 'a' },
  },
  allowNegative: true,
})
const seconds = positive(values.seconds, '--seconds')
if (seconds < shortestRunSeconds) throw new Error(`--seconds must be at least ${String(shortestRunSeconds)}, or the run has too few samples to judge\n${usage}`)

function aCell(): Cell {
  if (values.world === undefined) throw new Error(usage)
  if (values.subject !== 'allowed' && values.subject !== 'denied') throw new Error(`--subject must be allowed or denied\n${usage}`)
  const groupMode = groupModes.find((mode) => mode === values['group-mode'])
  if (groupMode === undefined) throw new Error(`--group-mode must be one of ${groupModes.join(', ')}\n${usage}`)
  return { world: values.world, subject: values.subject, rate: positive(values.rate, '--rate'), seconds, switches: { checkCaches: values.caches, groupMode } }
}

function aWriteLoad(writers: string): WriteLoad {
  const load = { writers: positive(writers, '--writers'), tuplesPerWrite: positive(values.tuples, '--tuples'), seconds }
  if (load.writers > writePoolSize) throw new Error(`--writers can be at most ${String(writePoolSize)}, the pool both servers get in a write run\n${usage}`)
  if (values.scheme === 'b') {
    if (values.reads !== undefined) throw new Error(`--reads needs scheme a, since the B prototype answers no checks\n${usage}`)
    return { ...load, scheme: 'b' }
  }
  if (values.scheme !== 'a') throw new Error(`--scheme must be a or b\n${usage}`)
  return values.reads === undefined ? { ...load, scheme: 'a' } : { ...load, scheme: 'a', readsRate: positive(values.reads, '--reads') }
}

const rawDir = `once/${new Date().toISOString().replaceAll(':', '-')}`
const directory = rawPath(rawDir)

interface Measuring {
  measure: (lab: Lab, sampling: Sampling) => Promise<Outcome<{ result: CellResult | WriteResult; stats?: ServiceStats | undefined }>>
  bPrototype: boolean
}

function measuring(): Measuring {
  if (values.writers === undefined) {
    const cell = aCell()
    return { measure: (lab, sampling) => runUntilQuiet(lab, sampling, cell, rawDir, 'kept'), bPrototype: false }
  }
  const load = aWriteLoad(values.writers)
  return { measure: (lab, sampling) => writesUntilQuiet(lab, sampling, load, rawDir), bPrototype: load.scheme === 'b' }
}

const { measure, bPrototype } = measuring()
await mkdir(directory, { recursive: true })
const { session, outcome } = await withLab(
  (lab) => withSampling(async (sampling) => ({ session: await waitUntilQuiet(sampling), outcome: await measure(lab, sampling) })),
  { bPrototype },
)
const summary = { session, contaminated: !outcome.quiet, attempts: outcome.attempts.map(({ result }) => result) }
await writeFile(`${directory}summary.json`, `${JSON.stringify(summary, null, 2)}\n`)
if (outcome.quiet && outcome.counted.stats !== undefined)
  await writeFile(
    `${directory}stats.json`,
    `${JSON.stringify(outcome.counted.stats)}
`,
  )
console.info(JSON.stringify(summary, null, 2))
if (!outcome.quiet) throw new Error(`every attempt at the run was noisy, so it counts as contaminated`)
