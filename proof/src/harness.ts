import { setTimeout as sleep } from 'node:timers/promises'
import { type CheckQuestion, checkDeadlineMs } from '@keymaker/service/check/checker'
import type { GroupMode } from '@keymaker/service/config'
import type { DelayPoint, PlantedBug } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import type { Tuple, Update } from '@keymaker/service/store/tuples'
import { Random } from '@keymaker/service/test-support/random'
import type { History, RecordedConsistency, RecordSink, RunEnd } from './history.ts'
import { Recorder } from './recorder.ts'
import {
  aSubjectForTheLoops,
  allFolders,
  allGroups,
  documents,
  initialTuples,
  randomFilter,
  randomQuestion,
  randomSubject,
  randomUpdates,
  shuffled,
  users,
} from './world.ts'

export interface HarnessRun {
  url: string
  schema: Schema
  seed: number
  durationMs: number
  bugs?: readonly PlantedBug[]
  stopWhen?: (history: History) => boolean
  deadlineMs?: number
  groupMode?: GroupMode
  clientsInProcess?: number
  clientsOverHttp?: number
}

export const quantumMs = 200
type PauseRule = { chance: number; upToMs: number } | { everyMs: number; forMs: number }

const pauses: Record<DelayPoint, PauseRule> = {
  'write-after-revision': { chance: 0.5, upToMs: 100 },
  'between-snapshot-and-evaluation': { chance: 0.3, upToMs: 100 },
  'between-miss-and-fill': { chance: 0.05, upToMs: 20 },
  'before-index-apply': { chance: 0.1, upToMs: 200 },
  'before-change-read': { everyMs: 4000, forMs: 1000 },
  'during-change-read': { chance: 0.3, upToMs: 100 },
}
const firstStallAfterMs = 1000
const firstRebuildAfterMs = 2000
const rebuildEveryMs = 10_000
const watchEveryMs = 1000
const watchIdleFactor = 4
const lookupPageSize = 3
const watchUpToMs = 300

const sweeps = [
  { objectType: 'group', objectIds: allGroups, permission: 'member' },
  { objectType: 'folder', objectIds: allFolders, permission: 'view' },
]

function recentRevision(random: Random, { acknowledged }: Recorder): bigint | undefined {
  return acknowledged.length === 0 ? undefined : random.pick(acknowledged)
}

function randomConsistency(random: Random, recorder: Recorder): RecordedConsistency {
  const roll = random.next()
  const zookie = recentRevision(random, recorder)
  if (roll < 0.4 || zookie === undefined) return { mode: 'minimize_latency' }
  if (roll < 0.6) return { mode: 'fully_consistent' }
  return { mode: roll < 0.8 ? 'at_least_as_fresh' : 'at_exact_snapshot', zookie }
}

function questionAbout(random: Random, { objectType, objectId, subjectType, subjectId }: Tuple): CheckQuestion {
  const subject = subjectType === 'user' ? { type: 'user', id: subjectId, relation: '' } : randomSubject(random)
  if (objectType === 'group') return { objectType, objectId, permission: 'member', subject }
  return { objectType, objectId, permission: random.pick(['view', 'edit']), subject }
}

async function sweep(recorder: Recorder, random: Random, client: number, { objectType, objectIds, permission }: (typeof sweeps)[number]): Promise<void> {
  const subject = aSubjectForTheLoops(random)
  const [first, ...rest] = shuffled(random, objectIds)
  if (first === undefined) return
  const answer = await recorder.check(
    client,
    { objectType, objectId: first, permission, subject },
    { mode: random.pick(['minimize_latency', 'fully_consistent']) },
  )
  if (!answer) return
  await Promise.all(
    rest.map((objectId) => recorder.check(client, { objectType, objectId, permission, subject }, { mode: 'at_exact_snapshot', zookie: answer.snapshot })),
  )
}

async function atTheWindowAndTheHead(recorder: Recorder, client: number, question: CheckQuestion): Promise<void> {
  await Promise.all([recorder.check(client, question, { mode: 'minimize_latency' }), recorder.check(client, question, { mode: 'fully_consistent' })])
}

interface Sent {
  recent: Update[]
  revoked: Tuple[]
}

async function step(recorder: Recorder, random: Random, client: number, sent: Sent): Promise<void> {
  const roll = random.next()
  if (roll < 0.25) {
    const updates = randomUpdates(random, sent.recent)
    sent.recent.push(...updates)
    sent.recent.splice(0, Math.max(0, sent.recent.length - 4))
    sent.revoked.push(...updates.filter(({ op }) => op === 'delete').map(({ tuple }) => tuple))
    sent.revoked.splice(0, Math.max(0, sent.revoked.length - 16))
    const askAfter = random.chance(0.5)
    const question = questionAbout(random, random.pick(updates).tuple)
    const written = await recorder.write(client, updates)
    if (askAfter && written !== undefined) await atTheWindowAndTheHead(recorder, client, question)
  } else if (roll < 0.35) {
    await recorder.writeContent(client, random.pick(documents), random.pick(users))
  } else if (roll < 0.5) {
    await Promise.all(sweeps.map((kind) => sweep(recorder, random, client, kind)))
  } else if (roll < 0.78) {
    const version = random.chance(0.4) && recorder.versions.length > 0 ? random.pick(recorder.versions) : undefined
    if (version) {
      const question = { objectType: 'document', objectId: version.document, permission: 'view', subject: randomSubject(random) }
      await recorder.check(client, question, { mode: 'at_least_as_fresh', zookie: version.zookie }, version)
    } else {
      if (random.chance(0.5) && sent.recent.length > 0) {
        await atTheWindowAndTheHead(recorder, client, questionAbout(random, random.pick(sent.recent).tuple))
      } else {
        const question = random.chance(0.3) && sent.revoked.length > 0 ? questionAbout(random, random.pick(sent.revoked)) : randomQuestion(random)
        await recorder.check(client, question, randomConsistency(random, recorder))
      }
    }
  } else if (roll < 0.86) {
    await recorder.read(client, randomFilter(random), randomConsistency(random, recorder))
  } else if (roll < 0.92) {
    const { objectType, objectId, permission } = randomQuestion(random)
    await recorder.expand(client, { objectType, objectId, permission }, randomConsistency(random, recorder))
  } else if (roll < 0.96) {
    const { objectType, permission, subject } = randomQuestion(random)
    await recorder.lookup(client, { resourceType: objectType, permission, subject }, randomConsistency(random, recorder), lookupPageSize)
  } else {
    const waitMs = random.below(watchUpToMs)
    const recent = recentRevision(random, recorder) ?? 0n
    await recorder.watch(client, recent > recorder.indexApplied ? recent : recorder.indexApplied, waitMs)
  }
}

async function runRecorder(
  {
    url,
    schema,
    seed,
    durationMs,
    bugs = [],
    stopWhen,
    deadlineMs = checkDeadlineMs,
    groupMode = 'index',
    clientsInProcess = 8,
    clientsOverHttp = 0,
  }: HarnessRun,
  sink: RecordSink | undefined,
): Promise<Recorder> {
  const clients = clientsInProcess + clientsOverHttp
  const delays = new Random(seed ^ 0x5eed)
  let nextStall = Number.POSITIVE_INFINITY
  const recorder = await Recorder.start(url, schema, {
    bugs,
    quantumMs,
    deadlineMs,
    groupMode,
    overHttp: Array.from({ length: clientsOverHttp }, (_, index) => clientsInProcess + index),
    sweepEveryMs: 10,
    world: initialTuples(new Random(seed)).map((tuple) => ({ op: 'touch', tuple })),
    delay: async (point) => {
      const rule = pauses[point]
      if ('everyMs' in rule) {
        if (Date.now() < nextStall) return false
        nextStall = Date.now() + rule.everyMs
        await sleep(rule.forMs)
        return true
      }
      if (!delays.chance(rule.chance)) return false
      await sleep(delays.below(rule.upToMs))
      return true
    },
    ...(sink ? { sink } : {}),
  })
  try {
    const deadline = Date.now() + durationMs
    nextStall = Date.now() + firstStallAfterMs
    const sent: Sent = { recent: [], revoked: [] }
    let stopped = false
    let stopCheckFailure: Error | undefined
    let rebuilds = setTimeout(function rebuild() {
      recorder.rebuildIndex()
      rebuilds = setTimeout(rebuild, rebuildEveryMs)
    }, firstRebuildAfterMs)
    let watcher = setTimeout(function watch() {
      const started = performance.now()
      try {
        if (stopWhen?.(recorder.history())) stopped = true
      } catch (error) {
        stopCheckFailure = new Error(`the run's stop check failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        stopped = true
        return
      }
      watcher = setTimeout(watch, Math.max(watchEveryMs, watchIdleFactor * (performance.now() - started)))
    }, watchEveryMs)
    try {
      await Promise.all(
        Array.from({ length: clients }, async (_, client) => {
          const random = new Random(seed * 31 + client + 1)
          while (Date.now() < deadline && !stopped) {
            await step(recorder, random, client, sent)
            await recorder.caughtUp()
          }
        }),
      )
    } finally {
      clearTimeout(watcher)
      clearTimeout(rebuilds)
    }
    if (stopCheckFailure) throw stopCheckFailure
    await recorder.finish()
  } finally {
    await recorder.close()
  }
  return recorder
}

export async function runHarness(run: HarnessRun): Promise<History> {
  return (await runRecorder(run, undefined)).history()
}

export async function runHarnessInto(run: Omit<HarnessRun, 'stopWhen'>, sink: RecordSink): Promise<RunEnd> {
  return (await runRecorder(run, sink)).end()
}
