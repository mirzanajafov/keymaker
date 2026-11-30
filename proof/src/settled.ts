import { setImmediate as yieldToEvents } from 'node:timers/promises'
import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { Schema } from '@keymaker/service/schema/schema'
import { type Change, formatSubject, formatTuple, type Revision, type Tuple, type Update } from '@keymaker/service/store/tuples'
import { clockSlackMs } from './clock.ts'
import type { CheckEntry, Entry, FailureEntry, History, Moment, Pause, WriteEntry } from './history.ts'
import { evaluate, type ReferenceModel } from './reference.ts'
import {
  answerViolation,
  applyWrite,
  byRevision,
  clockViolation,
  countEntry,
  coverageOf,
  expandContextOf,
  expandViolation,
  failureViolation,
  freshnessViolation,
  HighestBefore,
  isRefusal,
  lookupViolation,
  newEnemyCase,
  noneCounted,
  readViolation,
  revisionOrderViolation,
  type Transition,
  type Verdict,
  type Violation,
  waited,
  watchViolation,
} from './verify.ts'

export type FinalStats = Pick<History, 'clockReadings' | 'cache' | 'gc' | 'lookup'>

export interface SettledVerdict extends Verdict {
  longestSliceMs: number
  peakBacklog: number
  modelsRebuilt: number
}

interface Ordered {
  violation: Violation
  phase: number
  revision: Revision
  rank: number
  index: number
}

interface AtRevision {
  tuples: Tuple[]
  model: ReferenceModel
}

interface Waiting {
  needs: Revision
  settle: () => void
}

interface Pair {
  question: Pick<CheckQuestion, 'objectType' | 'objectId' | 'permission'>
  members: ReadonlySet<string>
  flips: Map<string, Transition[]>
}

type Item = { kind: 'entry'; entry: Entry; moment: Moment } | { kind: 'pause'; pause: Pause }

const sliceMs = 5
const modelsKept = 1024
const neverAllowed: readonly Transition[] = [{ revision: 0n, allowed: false }]
const phase = { clock: 0, failure: 1, freshness: 2, snapshot: 3, newEnemy: 4, watch: 5 }
const rank = { check: 0, read: 1, expand: 2, lookup: 3 }

function inOrder(a: Ordered, b: Ordered): number {
  return a.violation.at - b.violation.at || a.phase - b.phase || byRevision(a.revision, b.revision) || a.rank - b.rank || a.index - b.index
}

function insertSorted<T>(items: T[], item: T, before: (a: T, b: T) => boolean): void {
  let at = items.length
  for (let previous = items[at - 1]; previous !== undefined && before(item, previous); previous = items[at - 1]) at -= 1
  items.splice(at, 0, item)
}

function takeWhile<T>(items: T[], ready: (item: T) => boolean): T[] {
  const firstNotReady = items.findIndex((item) => !ready(item))
  return items.splice(0, firstNotReady < 0 ? items.length : firstNotReady)
}

function applyChanges(state: Map<string, Tuple>, changes: readonly Change[]): void {
  for (const { op, tuple } of changes) {
    if (op === 'delete') state.delete(formatTuple(tuple))
    else state.set(formatTuple(tuple), tuple)
  }
}

export class SettledVerifier {
  private readonly queue: Item[] = []
  private queueHead = 0
  private readonly ordered: Ordered[] = []
  private readonly candidates: { check: CheckEntry; index: number }[] = []
  private readonly acknowledged = new HighestBefore()
  private readonly unswept: WriteEntry[] = []
  private sentHighest = 0n
  private readonly pendingWrites: WriteEntry[] = []
  private readonly processedRevisions: Revision[] = []
  private readonly processedAckAt: number[] = []
  private readonly state = new Map<string, Tuple>()
  private readonly interned = new Map<string, Tuple>()
  private readonly effectiveAt = new Map<Revision, Change[]>()
  private readonly models = new Map<Revision, AtRevision>()
  private readonly empty: AtRevision
  private readonly pairs = new Map<string, Pair>()
  private readonly waiting: Waiting[] = []
  private readonly refusals: { entry: FailureEntry & { exactSnapshot: Revision }; index: number }[] = []
  private pauses: Pause[] = []
  private readonly counted = noneCounted()
  private recorded = 0
  private settledRevision = 0n
  private draining: Promise<void> | undefined
  private longestSliceMs = 0
  private peakBacklog = 0
  private modelsRebuilt = 0

  constructor(
    private readonly schema: Schema,
    private readonly quantumMs: number,
  ) {
    this.empty = { tuples: [], model: evaluate(schema, []) }
  }

  get backlog(): number {
    return this.queue.length - this.queueHead
  }

  async caughtUp(): Promise<void> {
    while (this.draining) await this.draining
  }

  record(entry: Entry, moment: Moment): void {
    this.queue.push({ kind: 'entry', entry, moment })
    this.peakBacklog = Math.max(this.peakBacklog, this.backlog)
    this.draining ??= this.drain()
  }

  pause(pause: Pause): void {
    this.queue.push({ kind: 'pause', pause })
    this.draining ??= this.drain()
  }

  async finish(stats: FinalStats): Promise<SettledVerdict> {
    await this.caughtUp()
    this.settle(Infinity, true)
    const slackMs = clockSlackMs(stats.clockReadings)
    for (const { check, index } of this.candidates) this.keep(freshnessViolation(check, this.acknowledged, this.quantumMs, slackMs), phase.freshness, index)
    this.keep(clockViolation(stats.clockReadings), phase.clock, -1)
    return {
      violations: this.ordered.toSorted(inOrder).map(({ violation }) => violation),
      coverage: coverageOf(this.counted, stats),
      longestSliceMs: this.longestSliceMs,
      peakBacklog: this.peakBacklog,
      modelsRebuilt: this.modelsRebuilt,
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.queueHead < this.queue.length) {
        await yieldToEvents()
        const started = performance.now()
        while (this.queueHead < this.queue.length && performance.now() - started < sliceMs) {
          const item = this.queue[this.queueHead]
          this.queueHead += 1
          if (item?.kind === 'entry') this.take(item.entry, item.moment)
          else if (item) this.pauses.push(item.pause)
        }
        this.longestSliceMs = Math.max(this.longestSliceMs, performance.now() - started)
        this.queue.splice(0, this.queueHead)
        this.queueHead = 0
      }
    } finally {
      this.draining = undefined
    }
  }

  private keep(violation: Violation | undefined, ordering: number, index: number, revision = 0n, kind = 0): void {
    if (violation) this.ordered.push({ violation, phase: ordering, revision, rank: kind, index })
  }

  private wait(needs: Revision, settle: () => void): void {
    insertSorted(this.waiting, { needs, settle }, (a, b) => a.needs < b.needs)
  }

  private take(entry: Entry, moment: Moment): void {
    const index = this.recorded
    this.recorded += 1
    countEntry(this.counted, entry)
    switch (entry.kind) {
      case 'write':
        this.takeWrite(entry, index)
        break
      case 'check':
        this.takeFreshness(entry, index, moment.slackMs)
        this.wait(entry.snapshot, () => {
          this.keep(answerViolation(entry, this.at(entry.snapshot).model), phase.snapshot, index, entry.snapshot, rank.check)
        })
        this.takeVersionCheck(entry, index)
        break
      case 'read':
        this.wait(entry.snapshot, () => {
          this.keep(readViolation(entry, this.at(entry.snapshot).tuples), phase.snapshot, index, entry.snapshot, rank.read)
        })
        break
      case 'expand':
        this.wait(entry.snapshot, () => {
          const { tuples, model } = this.at(entry.snapshot)
          this.keep(expandViolation(entry, expandContextOf(tuples), model), phase.snapshot, index, entry.snapshot, rank.expand)
        })
        break
      case 'lookup':
        this.wait(entry.snapshot, () => {
          this.keep(lookupViolation(entry, this.at(entry.snapshot).model), phase.snapshot, index, entry.snapshot, rank.lookup)
        })
        break
      case 'watch': {
        const floor = this.acknowledged.before(entry.sentAt)
        this.wait(entry.next, () => {
          this.keep(watchViolation(entry, this.effectiveAt, floor), phase.watch, index)
        })
        break
      }
      case 'failure':
        if (isRefusal(entry)) this.refusals.push({ entry, index })
        else this.keep(failureViolation(entry), phase.failure, index)
        break
    }
    this.moveTo(moment.inFlightSince)
  }

  private takeWrite(write: WriteEntry, index: number): void {
    this.keep(revisionOrderViolation(write, this.acknowledged), phase.failure, index)
    if (waited(write, this.pauses)) this.counted.writesThatWaited += 1
    this.acknowledged.add(write.ackAt, write.revision)
    insertSorted(this.unswept, write, (a, b) => a.sentAt < b.sentAt)
    insertSorted(this.pendingWrites, write, (a, b) => a.revision < b.revision)
  }

  private takeFreshness(check: CheckEntry, index: number, slackMs: number): void {
    const violation = freshnessViolation(check, this.acknowledged, this.quantumMs, slackMs)
    if (violation && check.consistency.mode === 'minimize_latency') this.candidates.push({ check, index })
    else this.keep(violation, phase.freshness, index)
  }

  private takeVersionCheck(check: CheckEntry, index: number): void {
    const { version, question } = check
    if (!version) return
    const pair = this.pairFor(question)
    const atom = formatSubject(question.subject)
    this.wait(version.zookie > check.snapshot ? version.zookie : check.snapshot, () => {
      const { isCase, violation } = newEnemyCase(check, version, pair.flips.get(atom) ?? neverAllowed, (revision) => this.acknowledgedAt(revision))
      if (isCase) this.counted.newEnemyCases += 1
      this.keep(violation, phase.newEnemy, index)
    })
  }

  private moveTo(inFlightSince: number): void {
    const settled = this.acknowledged.before(inFlightSince)
    if (settled > this.settledRevision) this.settledRevision = settled
    this.pauses = this.pauses.filter(({ endedAt }) => endedAt > inFlightSince)
    this.settle(inFlightSince, false)
  }

  private settle(inFlightSince: number, atTheEnd: boolean): void {
    const isSettled = (revision: Revision) => atTheEnd || revision <= this.settledRevision
    for (const write of takeWhile(this.pendingWrites, ({ revision }) => isSettled(revision))) {
      for (const { settle } of takeWhile(this.waiting, ({ needs }) => needs < write.revision)) settle()
      this.process(write)
    }
    for (const { entry, index } of takeWhile(this.refusals, ({ entry }) => atTheEnd || entry.ackAt <= inFlightSince)) {
      this.sweepSentBefore(entry.ackAt)
      if (this.sentHighest > entry.exactSnapshot) this.counted.expiredRefused += 1
      else this.keep(failureViolation(entry), phase.failure, index)
    }
    this.sweepSentBefore(inFlightSince)
    for (const { settle } of takeWhile(this.waiting, ({ needs }) => isSettled(needs))) settle()
  }

  private sweepSentBefore(time: number): void {
    for (const { revision } of takeWhile(this.unswept, ({ sentAt }) => sentAt < time)) {
      if (revision > this.sentHighest) this.sentHighest = revision
    }
  }

  private process(write: WriteEntry): void {
    const last = this.processedRevisions.at(-1)
    if (last !== undefined && write.revision <= last) return
    const updates = write.updates.map(({ op, tuple }): Update => ({ op, tuple: this.intern(tuple) }))
    const effective = applyWrite({ ...write, updates }, this.state)
    if (effective.length > 0) this.effectiveAt.set(write.revision, effective)
    const tuples = [...this.state.values()]
    const atRevision = { tuples, model: evaluate(this.schema, tuples) }
    this.models.set(write.revision, atRevision)
    for (const [oldest] of this.models) {
      if (this.models.size <= modelsKept) break
      this.models.delete(oldest)
    }
    this.processedRevisions.push(write.revision)
    this.processedAckAt.push(write.ackAt)
    for (const pair of this.pairs.values()) this.flip(pair, write.revision, atRevision.model)
  }

  private intern(tuple: Tuple): Tuple {
    const key = formatTuple(tuple)
    const known = this.interned.get(key)
    if (known) return known
    this.interned.set(key, tuple)
    return tuple
  }

  private flip(pair: Pair, revision: Revision, model: ReferenceModel): void {
    const { objectType, objectId, permission } = pair.question
    const members = model.members(objectType, objectId, permission)
    for (const atom of new Set([...pair.members, ...members])) {
      const allowed = members.has(atom)
      if (allowed === pair.members.has(atom)) continue
      const flips = pair.flips.get(atom) ?? [...neverAllowed]
      flips.push({ revision, allowed })
      pair.flips.set(atom, flips)
    }
    pair.members = members
  }

  private pairFor({ objectType, objectId, permission }: CheckQuestion): Pair {
    const key = `${objectType}:${objectId}#${permission}`
    const known = this.pairs.get(key)
    if (known) return known
    const pair: Pair = { question: { objectType, objectId, permission }, members: new Set(), flips: new Map() }
    const state = new Map<string, Tuple>()
    for (const [revision, changes] of this.effectiveAt) {
      applyChanges(state, changes)
      this.flip(pair, revision, this.models.get(revision)?.model ?? evaluate(this.schema, [...state.values()]))
    }
    this.pairs.set(key, pair)
    return pair
  }

  private at(snapshot: Revision): AtRevision {
    const processed = this.processedAtOrBefore(snapshot)
    const revision = this.processedRevisions[processed - 1]
    if (revision === undefined) return this.empty
    const cached = this.models.get(revision)
    if (cached) return cached
    this.modelsRebuilt += 1
    const state = new Map<string, Tuple>()
    for (const [at, changes] of this.effectiveAt) {
      if (at > revision) break
      applyChanges(state, changes)
    }
    const tuples = [...state.values()]
    return { tuples, model: evaluate(this.schema, tuples) }
  }

  private processedAtOrBefore(revision: Revision): number {
    let low = 0
    let high = this.processedRevisions.length
    while (low < high) {
      const middle = (low + high) >> 1
      const at = this.processedRevisions[middle]
      if (at !== undefined && at <= revision) low = middle + 1
      else high = middle
    }
    return low
  }

  private acknowledgedAt(revision: Revision): number | undefined {
    const processed = this.processedAtOrBefore(revision)
    return this.processedRevisions[processed - 1] === revision ? this.processedAckAt[processed - 1] : undefined
  }
}
