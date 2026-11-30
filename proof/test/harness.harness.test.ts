import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDeadlineMs } from '@keymaker/service/check/checker'
import type { GroupMode } from '@keymaker/service/config'
import { compileSchema } from '@keymaker/service/schema/compile'
import { documentsSchemaFile } from '@keymaker/service/schema/documents'
import { aMigratedDatabase } from '@keymaker/service/test-support/stores'
import { describe, expect, it } from 'vitest'
import { catches, howCaught, type PlantedCatch, runCatch } from '../src/catches.ts'
import { type HarnessRun, quantumMs, runHarness } from '../src/harness.ts'
import { type History, HistoryCollector, type Operation, type RecordSink, serialize } from '../src/history.ts'
import { backlogLimit } from '../src/long-run.ts'
import { SettledVerifier } from '../src/settled.ts'
import { type CatchOutcome, type Verdict, verify } from '../src/verify.ts'
import { expectCoverage, notApplyingToTheIndex } from './coverage.ts'
import { replay } from './replay.ts'

const schema = compileSchema(readFileSync(documentsSchemaFile, 'utf8'))
const cleanRunSeconds = Number(process.env.HARNESS_SECONDS ?? '15')
const cleanRuns: { groupMode: GroupMode; seconds: number; notApplying: string[] }[] = [
  { groupMode: 'index', seconds: cleanRunSeconds, notApplying: notApplyingToTheIndex },
  { groupMode: 'cte', seconds: 15, notApplying: ['indexAnswers', 'walksPastIndex', 'walksBelowIndex'] },
]

function aSeed(): number {
  return Number(process.env.HARNESS_SEED ?? String(Date.now() % 2_147_483_647))
}

const operationsOverHttp: Record<Operation, true> = { write: true, check: true, read: true, expand: true, lookup: true, watch: true }

async function expectTheSettledVerifierToAgree(history: History, verdict: Verdict): Promise<void> {
  const { violations, coverage } = await replay(schema, history)

  expect({ violations, coverage }).toEqual(verdict)
}

async function aCleanRun(name: string, seconds: number, options: Pick<HarnessRun, 'groupMode' | 'clientsOverHttp'>): Promise<{ history: History } & Verdict> {
  const seed = aSeed()
  const collected = new HistoryCollector()
  const live = new SettledVerifier(schema, quantumMs)
  const sink: RecordSink = {
    record(entry, moment) {
      collected.record(entry)
      live.record(entry, moment)
    },
    pause(pause) {
      collected.pause(pause)
      live.pause(pause)
    },
    async caughtUp() {
      if (live.backlog > backlogLimit) await live.caughtUp()
    },
  }
  const ran = await runHarness({ url: await aMigratedDatabase(), schema, seed, durationMs: seconds * 1000, sink, ...options })
  const history = { ...ran, entries: collected.entries, pauses: collected.pauses }
  const { violations, coverage } = verify(schema, history)
  console.info(
    `clean run of ${String(seconds)} s with ${name} (seed ${String(seed)} picks the operations, the interleaving is the run's own): ${JSON.stringify(coverage)}`,
  )
  if (violations.length > 0) {
    const record = join(process.env.HARNESS_RECORDS ?? tmpdir(), `keymaker-harness-${name.replaceAll(' ', '-')}-${String(seed)}.json`)
    await writeFile(record, serialize(history))
    console.info(`the run's record is in ${record}, and pnpm proof:reverify ${record} checks it again`)
  }
  const settled = await live.finish(history)
  const { peakHeld, heldAtFinish, peakBacklog, longestSliceMs } = settled
  console.info(
    `the live settled verifier on ${String(history.entries.length)} entries: ${JSON.stringify({ peakHeld, heldAtFinish, peakBacklog, longestSliceMs })}`,
  )

  expect({ violations: settled.violations, coverage: settled.coverage }).toEqual({ violations, coverage })
  expect(peakHeld).toBeLessThan(history.entries.length / 5)
  expect(heldAtFinish).toBeLessThan(history.entries.length / 100)
  return { history, violations, coverage }
}

async function aCatchRun(
  planted: Pick<PlantedCatch, 'bug' | 'capSeconds' | 'deadlineMs' | 'symptom'>,
  clients: Pick<HarnessRun, 'clientsInProcess' | 'clientsOverHttp'> = {},
): Promise<{ history: History; outcome: CatchOutcome }> {
  const { bug, capSeconds } = planted
  const { history, outcome } = await runCatch(await aMigratedDatabase(), schema, aSeed(), planted, capSeconds * 1000, clients)
  if (outcome.kind !== 'missed') {
    const what = outcome.kind === 'caught' ? 'first caught' : 'a harness failure'
    const { by, atMs } = howCaught(outcome.by, history)
    console.info(`${bug}: ${what} after ${String(atMs)} ms by ${by}: ${outcome.by.message}`)
  }
  await expectTheSettledVerifierToAgree(history, verify(schema, history))
  return { history, outcome }
}

describe('the random harness', () => {
  it.each(cleanRuns)(
    'finds no violation in $seconds s with groups answered by $groupMode, with every coverage counter that applies above zero and the live settled verifier agreeing as it goes',
    async ({ groupMode, seconds, notApplying }) => {
      const { violations, coverage } = await aCleanRun(groupMode, seconds, { groupMode })

      expect(violations.slice(0, 5)).toEqual([])
      expectCoverage(coverage, notApplying)
    },
  )

  it('finds no violation in 15 s with 8 clients in process and 2 over HTTP, verifies every kind of operation the HTTP clients sent, and the live settled verifier agrees as it goes', async () => {
    const { history, violations, coverage } = await aCleanRun('index and HTTP', 15, { clientsOverHttp: 2 })

    expect(violations.slice(0, 5)).toEqual([])
    expectCoverage(coverage, notApplyingToTheIndex)
    expect(history.overHttp).toEqual([8, 9])
    const sentOverHttp = history.entries.filter(({ client }) => history.overHttp.includes(client))
    for (const operation of Object.keys(operationsOverHttp)) expect(sentOverHttp.filter(({ kind }) => kind === operation).length, operation).toBeGreaterThan(0)
    const carriedInProcessOnly = history.entries.flatMap((entry): { client: number; kind: string; carried: boolean }[] => {
      if (entry.kind === 'check') return [{ client: entry.client, kind: entry.kind, carried: entry.chosenBy !== undefined }]
      if (entry.kind === 'watch') return [{ client: entry.client, kind: entry.kind, carried: entry.woken !== undefined }]
      return []
    })
    expect(carriedInProcessOnly.filter(({ client, carried }) => carried === history.overHttp.includes(client))).toEqual([])
  })

  it('stops a run whose stop check throws, and fails it with the reason', async () => {
    const url = await aMigratedDatabase()
    const started = performance.now()

    await expect(
      runHarness({
        url,
        schema,
        seed: aSeed(),
        durationMs: 60_000,
        stopWhen: () => {
          throw new Error('the verifier broke')
        },
      }),
    ).rejects.toThrow("the run's stop check failed: the verifier broke")
    expect(performance.now() - started).toBeLessThan(15_000)
  })

  it.each(catches)('catches $bug from a fresh seed, and the settled verifier gives the same violations', async (planted) => {
    const { outcome } = await aCatchRun(planted)

    expect(outcome, planted.bug).toMatchObject({ kind: 'caught' })
  })

  it('catches cache-no-revision with clients over HTTP alone, so a wrong answer that comes back over HTTP is seen, and the settled verifier agrees', async () => {
    const { history, outcome } = await aCatchRun(
      { bug: 'cache-no-revision', capSeconds: 30, deadlineMs: checkDeadlineMs },
      { clientsInProcess: 0, clientsOverHttp: 4 },
    )

    expect(history.overHttp).toEqual([0, 1, 2, 3])
    const checks = history.entries.filter((entry) => entry.kind === 'check')
    expect(checks.length).toBeGreaterThan(0)
    expect(checks.filter(({ chosenBy }) => chosenBy !== undefined)).toEqual([])
    expect(outcome).toMatchObject({ kind: 'caught' })
  })
})
