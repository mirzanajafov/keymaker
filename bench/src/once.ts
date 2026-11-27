import { mkdir, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { groupModes } from '@keymaker/service/config'
import { churnModeOf, churnModes, freshSettledAfterMs, hotTargetOf, hotTargets, settledAfterMs } from '../k6/keys.ts'
import { type Cell, type CellResult, type Outcome, runUntilQuiet } from './cell.ts'
import { type ChurnResult, churnUntilQuiet } from './churn.ts'
import { churnLoad } from './experiments.ts'
import { type HotResult, hotUntilQuiet } from './hot.ts'
import { type ChurnLoad, type HotCell, type OrgCell, orgChecksPerWrite, type WriteLoad } from './k6.ts'
import { type Lab, type SpiceDbArm, withLab } from './lab.ts'
import { orgNeedsOfCells, orgQuestionsIn, type OrgResult, orgUntilQuiet } from './org.ts'
import { rawPath } from './paths.ts'
import { scripted } from './scripts.ts'
import { type Sampling, shortestRunSeconds, waitUntilQuiet, withSampling } from './sampling.ts'
import type { RunStats } from './stats.ts'
import { smallWorld } from './worlds.ts'
import { type WriteResult, writePoolSize, writesUntilQuiet } from './writes.ts'

const usage = [
  'usage: once.ts --world <name> [--subject allowed|denied] [--rate <checks a second>] [--seconds <n>] [--no-caches] [--group-mode index|walk|cte] [--quantum <ms>] [--spicedb grpc|http [--shipped-pools]]',
  '   or: once.ts --writers <n> [--tuples <per write>] [--scheme a|b] [--reads <checks a second>] [--seconds <n>]',
  '   or: once.ts --churn members|nesting --world <name> [--seconds <n>]',
  `   or: once.ts --org [--rate <checks a second, a multiple of ${String(orgChecksPerWrite)}>] [--quantum <ms, 0 for fully consistent>] [--fresh <percent of checks after a write of their own>] [--no-dedup] [--seconds <n>] [--spicedb grpc|http [--shipped-pools]]`,
  '   or: once.ts --hot document|folder [--no-dedup] [--spicedb grpc|http [--shipped-pools]]',
].join('\n')

function positive(raw: string, what: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${what} must be a positive integer, got "${raw}"\n${usage}`)
  return Number(raw)
}

const { values } = parseArgs({
  options: {
    world: { type: 'string' },
    subject: { type: 'string' },
    rate: { type: 'string' },
    seconds: { type: 'string' },
    caches: { type: 'boolean' },
    'group-mode': { type: 'string' },
    writers: { type: 'string' },
    tuples: { type: 'string' },
    reads: { type: 'string' },
    scheme: { type: 'string' },
    churn: { type: 'string' },
    org: { type: 'boolean' },
    hot: { type: 'string' },
    quantum: { type: 'string' },
    fresh: { type: 'string' },
    dedup: { type: 'boolean' },
    spicedb: { type: 'string' },
    'shipped-pools': { type: 'boolean' },
  },
  allowNegative: true,
})
const seconds = positive(values.seconds ?? '70', '--seconds')
if (seconds < shortestRunSeconds) throw new Error(`--seconds must be at least ${String(shortestRunSeconds)}, or the run has too few samples to judge\n${usage}`)

type Option = keyof typeof values

function refuseGiven(options: readonly Option[], why: string): void {
  const given = options.filter((option) => values[option] !== undefined).map((option) => `--${option}`)
  if (given.length > 0) throw new Error(`${given.join(', ')}: ${why}\n${usage}`)
}

function servedBy(): { spiceDb?: SpiceDbArm } {
  if (values.spicedb === undefined) {
    refuseGiven(['shipped-pools'], 'only for a run SpiceDB serves, with --spicedb')
    return {}
  }
  const transport = values.spicedb
  if (transport !== 'grpc' && transport !== 'http') throw new Error(`--spicedb must be grpc or http\n${usage}`)
  return { spiceDb: { transport, pools: values['shipped-pools'] === true ? 'shipped' : 'matched' } }
}

function aCell(): Cell {
  refuseGiven(['tuples', 'scheme', 'reads', 'fresh', 'dedup'], 'not for a check cell')
  if (values.world === undefined) throw new Error(usage)
  const subject = values.subject ?? 'allowed'
  if (subject !== 'allowed' && subject !== 'denied') throw new Error(`--subject must be allowed or denied\n${usage}`)
  const served = servedBy()
  const groupMode = groupModes.find((mode) => mode === (values['group-mode'] ?? (served.spiceDb === undefined ? 'index' : 'walk')))
  if (groupMode === undefined) throw new Error(`--group-mode must be one of ${groupModes.join(', ')}\n${usage}`)
  const quantum = values.quantum === undefined ? {} : { quantumMs: positive(values.quantum, '--quantum') }
  const switches = { checkCaches: values.caches ?? true, groupMode, ...quantum }
  return { world: values.world, subject, rate: positive(values.rate ?? '100', '--rate'), seconds, switches, ...served }
}

function aWriteLoad(writers: string): WriteLoad {
  refuseGiven(['world', 'subject', 'rate', 'caches', 'group-mode', 'quantum', 'fresh', 'dedup', 'spicedb', 'shipped-pools'], 'not for a write run')
  const load = { writers: positive(writers, '--writers'), tuplesPerWrite: positive(values.tuples ?? '10', '--tuples'), seconds }
  if (load.writers > writePoolSize) throw new Error(`--writers can be at most ${String(writePoolSize)}, the pool both servers get in a write run\n${usage}`)
  const scheme = values.scheme ?? 'a'
  if (scheme === 'b') {
    if (values.reads !== undefined) throw new Error(`--reads needs scheme a, since the B prototype answers no checks\n${usage}`)
    return { ...load, scheme: 'b' }
  }
  if (scheme !== 'a') throw new Error(`--scheme must be a or b\n${usage}`)
  return values.reads === undefined ? { ...load, scheme: 'a' } : { ...load, scheme: 'a', readsRate: positive(values.reads, '--reads') }
}

function aChurnLoad(churn: string): ChurnLoad {
  refuseGiven(
    ['subject', 'rate', 'caches', 'group-mode', 'writers', 'tuples', 'scheme', 'reads', 'quantum', 'fresh', 'dedup', 'spicedb', 'shipped-pools'],
    'not for a churn run, which takes only --world and --seconds',
  )
  const mode = churnModeOf(churn)
  if (mode === undefined) throw new Error(`--churn must be one of ${churnModes.join(', ')}\n${usage}`)
  if (values.world === undefined) throw new Error(usage)
  if (smallWorld(values.world).churnGroup === undefined) throw new Error(`${values.world} has no group to churn\n${usage}`)
  return { ...churnLoad(values.world, mode), seconds }
}

function anOrgCell(): OrgCell {
  refuseGiven(
    ['world', 'subject', 'caches', 'group-mode', 'writers', 'tuples', 'scheme', 'reads', 'churn', 'hot'],
    'not for an org run, which takes only --rate, --quantum, --fresh, --no-dedup, --seconds and --spicedb',
  )
  const quantum = values.quantum ?? '1000'
  return {
    ...servedBy(),
    rate: positive(values.rate ?? '100', '--rate'),
    seconds,
    freshness: quantum === '0' ? 'fully_consistent' : { quantumMs: positive(quantum, '--quantum') },
    dedup: values.dedup ?? true,
    freshShare: values.fresh === undefined || values.fresh === '0' ? 0 : positive(values.fresh, '--fresh'),
    settleMs: values.fresh === undefined ? settledAfterMs : freshSettledAfterMs,
  }
}

function aHotCell(asked: string): HotCell {
  refuseGiven(
    ['world', 'subject', 'rate', 'seconds', 'caches', 'group-mode', 'writers', 'tuples', 'scheme', 'reads', 'churn', 'org', 'quantum', 'fresh'],
    'not for a hot cell, which takes only --no-dedup and --spicedb',
  )
  const target = hotTargetOf(asked)
  if (target === undefined) throw new Error(`--hot must be one of ${hotTargets.join(', ')}\n${usage}`)
  return { target, dedup: values.dedup ?? true, ...servedBy() }
}

const rawDir = `once/${new Date().toISOString().replaceAll(':', '-')}`
const directory = rawPath(rawDir)
const questionsDir = `${rawDir}/org-questions`
const readsDir = `/raw/${questionsDir}`

interface Measuring {
  measure: (
    lab: Lab,
    sampling: Sampling,
  ) => Promise<Outcome<{ result: CellResult | WriteResult | ChurnResult | OrgResult | HotResult; stats?: RunStats | undefined }>>
  bPrototype: boolean
}

function measuring(): Measuring {
  if (values.org) {
    const run = scripted({ org: anOrgCell() }, readsDir)
    return {
      measure: async (lab, sampling) =>
        orgUntilQuiet(lab, sampling, run, await orgQuestionsIn(lab, questionsDir, orgNeedsOfCells([run.run.org], false)), rawDir),
      bPrototype: false,
    }
  }
  if (values.hot !== undefined) {
    const run = scripted({ hot: aHotCell(values.hot) }, readsDir)
    return {
      measure: async (lab, sampling) => {
        await orgQuestionsIn(lab, questionsDir, orgNeedsOfCells([], true))
        return hotUntilQuiet(lab, sampling, run, rawDir)
      },
      bPrototype: false,
    }
  }
  if (values.churn !== undefined) {
    const run = scripted({ churn: aChurnLoad(values.churn) }, readsDir)
    return { measure: (lab, sampling) => churnUntilQuiet(lab, sampling, run, rawDir), bPrototype: false }
  }
  if (values.writers === undefined) {
    const run = scripted({ check: aCell() }, readsDir)
    return { measure: (lab, sampling) => runUntilQuiet(lab, sampling, run, rawDir, 'kept'), bPrototype: false }
  }
  const run = scripted({ write: aWriteLoad(values.writers) }, readsDir)
  return { measure: (lab, sampling) => writesUntilQuiet(lab, sampling, run, rawDir), bPrototype: run.run.write.scheme === 'b' }
}

const { measure, bPrototype } = measuring()
await mkdir(directory, { recursive: true })
const { session, outcome } = await withLab(
  (lab) => withSampling(async (sampling) => ({ session: await waitUntilQuiet(sampling, `${directory}start.json`), outcome: await measure(lab, sampling) })),
  { bPrototype },
)
const summary = { session, contaminated: !outcome.quiet, attempts: outcome.attempts.map(({ result }) => result) }
await writeFile(`${directory}summary.json`, `${JSON.stringify(summary, null, 2)}\n`)
if (outcome.quiet && outcome.counted.stats !== undefined) await writeFile(`${directory}stats.json`, `${JSON.stringify(outcome.counted.stats)}\n`)
console.info(JSON.stringify(summary, null, 2))
if (!outcome.quiet) throw new Error(`every attempt at the run was noisy, so it counts as contaminated`)
