import { setImmediate as yieldToEvents } from 'node:timers/promises'
import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { Schema } from '@keymaker/service/schema/schema'
import { type Change, formatSubject, formatTuple, type Revision, type Tuple, type Update } from '@keymaker/service/store/tuples'
import { clockSlackMs } from './clock.ts'
import type { CheckEntry, ClockReading, Entry, FailureEntry, Moment, Pause, RecordSink, RunEnd, WriteEntry } from './history.ts'
import { linesOf } from './record.ts'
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

export interface SettledStats {
  longestSliceMs: number
  peakBacklog: number
  peakHeld: number
  modelsRebuilt: number
  revisionsReplayed: number
}

export interface SettledVerdict extends Verdict, SettledStats {
  heldAtFinish: number
}

export interface Retained {
  backlog: number
  held: number
  writes: number
  effectiveChanges: number
  flips: number
  tuples: number
  keptModels: number
  keptMemberships: number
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

interface PendingWrite {
  write: WriteEntry
  index: number
  outOfOrder: boolean
}

interface Pair {
  question: Pick<CheckQuestion, 'objectType' | 'objectId' | 'permission'>
  members: ReadonlySet<string>
  flips: Map<string, Transition[]>
}

interface PairReplay {
  key: string
  pair: Pair
  state: Map<string, Tuple>
  revisions: Iterator<[Revision, Change[]]>
}

type Queued = { kind: 'entry'; entry: Entry; moment: Moment } | { kind: 'pause'; pause: Pause }

const sliceMs = 5
const backlogLimit = 10_000
const modelsKept = 1024
const neverAllowed: readonly Transition[] = [{ revision: 0n, allowed: false }]
const phases = { clock: 0, failure: 1, freshness: 2, snapshot: 3, newEnemy: 4, watch: 5 }
const ranks = { check: 0, read: 1, expand: 2, lookup: 3 }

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

function pairKey({ objectType, objectId, permission }: Pick<CheckQuestion, 'objectType' | 'objectId' | 'permission'>): string {
  return `${objectType}:${objectId}#${permission}`
}

function settledOrderViolation(write: WriteEntry, last: Revision): Violation {
  const message = `client ${String(write.client)}: write ${String(write.id)} at revision ${String(write.revision)} reached the settled verifier after it had judged through revision ${String(last)}, so the settled rule broke and verdicts were given on a state without it`
  return { kind: 'failed', at: write.sentAt, message, operation: 'write', code: 'settled_order' }
}

export class SettledVerifier implements RecordSink {
  private readonly queue: Queued[] = []
  private queueHead = 0
  private readonly ordered: Ordered[] = []
  private readonly candidates: { check: CheckEntry; index: number }[] = []
  private readonly acknowledged = new HighestBefore()
  private readonly unswept: WriteEntry[] = []
  private sentHighest = 0n
  private readonly pendingWrites: PendingWrite[] = []
  private readonly processedRevisions: Revision[] = []
  private readonly processedAckAt: number[] = []
  private readonly state = new Map<string, Tuple>()
  private readonly interned = new Map<string, Tuple>()
  private readonly effectiveAt = new Map<Revision, Change[]>()
  private readonly models = new Map<Revision, AtRevision>()
  private readonly empty: AtRevision
  private readonly pairs = new Map<string, Pair>()
  private replaying: PairReplay | undefined
  private readonly waiting: Waiting[] = []
  private readonly refusals: { entry: FailureEntry & { exactSnapshot: Revision }; index: number }[] = []
  private pauses: Pause[] = []
  private readonly counted = noneCounted()
  private recorded = 0
  private settledRevision = 0n
  private draining: Promise<void> | undefined
  private failure: Error | undefined
  private longestSliceMs = 0
  private peakBacklog = 0
  private peakHeld = 0
  private modelsRebuilt = 0
  private revisionsReplayed = 0
  private effectiveChanges = 0
  private flips = 0

  constructor(
    private readonly schema: Schema,
    private readonly quantumMs: number,
  ) {
    this.empty = { tuples: [], model: evaluate(schema, []) }
  }

  get backlog(): number {
    return this.queue.length - this.queueHead
  }

  get held(): number {
    return this.waiting.length + this.pendingWrites.length + this.refusals.length + this.candidates.length
  }

  get retained(): Retained {
    return {
      backlog: this.backlog,
      held: this.held,
      writes: this.processedRevisions.length,
      effectiveChanges: this.effectiveChanges,
      flips: this.flips,
      tuples: this.interned.size,
      keptModels: this.models.size,
      keptMemberships: [...this.models.values()].reduce((sum, { model }) => sum + model.memberships, 0),
    }
  }

  get stats(): SettledStats {
    return {
      longestSliceMs: this.longestSliceMs,
      peakBacklog: this.peakBacklog,
      peakHeld: this.peakHeld,
      modelsRebuilt: this.modelsRebuilt,
      revisionsReplayed: this.revisionsReplayed,
    }
  }

  async caughtUp(): Promise<void> {
    if (this.backlog > backlogLimit) await this.drained()
  }

  async drained(): Promise<void> {
    while (this.draining) await this.draining
    if (this.failure) throw this.failure
  }

  record(entry: Entry, moment: Moment): void {
    this.enqueue({ kind: 'entry', entry, moment })
    this.peakBacklog = Math.max(this.peakBacklog, this.backlog)
  }

  pause(pause: Pause): void {
    this.enqueue({ kind: 'pause', pause })
  }

  async finish(end: RunEnd): Promise<SettledVerdict> {
    await this.drained()
    const heldAtFinish = this.held
    this.settle(Infinity, true)
    const slackMs = clockSlackMs(end.clockReadings)
    for (const { check, index } of this.candidates) this.keep(freshnessViolation(check, this.acknowledged, this.quantumMs, slackMs), phases.freshness, index)
    this.keep(clockViolation(end.clockReadings), phases.clock, -1)
    return {
      violations: this.ordered.toSorted(inOrder).map(({ violation }) => violation),
      coverage: coverageOf(this.counted, end),
      ...this.stats,
      heldAtFinish,
    }
  }

  private enqueue(queued: Queued): void {
    if (this.failure) throw this.failure
    this.queue.push(queued)
    this.draining ??= this.drain()
  }

  private async drain(): Promise<void> {
    try {
      while (this.queueHead < this.queue.length) {
        await yieldToEvents()
        const started = performance.now()
        while (this.queueHead < this.queue.length && performance.now() - started < sliceMs) this.step()
        this.longestSliceMs = Math.max(this.longestSliceMs, performance.now() - started)
        this.queue.splice(0, this.queueHead)
        this.queueHead = 0
      }
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error))
    } finally {
      this.draining = undefined
    }
  }

  private step(): void {
    if (this.replaying) {
      this.replayStep(this.replaying)
      return
    }
    const queued = this.queue[this.queueHead]
    if (queued === undefined) return
    if (queued.kind === 'entry' && queued.entry.kind === 'check' && queued.entry.version && this.startsReplay(queued.entry.question)) return
    this.queueHead += 1
    if (queued.kind === 'entry') this.take(queued.entry, queued.moment)
    else this.pauses.push(queued.pause)
  }

  private keep(violation: Violation | undefined, phase: number, index: number, revision = 0n, rank = 0): void {
    if (violation) this.ordered.push({ violation, phase, revision, rank, index })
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
          this.keep(answerViolation(entry, this.at(entry.snapshot).model), phases.snapshot, index, entry.snapshot, ranks.check)
        })
        this.takeVersionCheck(entry, index)
        break
      case 'read':
        this.wait(entry.snapshot, () => {
          this.keep(readViolation(entry, this.at(entry.snapshot).tuples), phases.snapshot, index, entry.snapshot, ranks.read)
        })
        break
      case 'expand':
        this.wait(entry.snapshot, () => {
          const { tuples, model } = this.at(entry.snapshot)
          this.keep(expandViolation(entry, expandContextOf(tuples), model), phases.snapshot, index, entry.snapshot, ranks.expand)
        })
        break
      case 'lookup':
        this.wait(entry.snapshot, () => {
          this.keep(lookupViolation(entry, this.at(entry.snapshot).model), phases.snapshot, index, entry.snapshot, ranks.lookup)
        })
        break
      case 'watch': {
        const floor = this.acknowledged.before(entry.sentAt)
        this.wait(entry.next, () => {
          this.keep(watchViolation(entry, this.effectiveAt, floor), phases.watch, index)
        })
        break
      }
      case 'failure':
        if (isRefusal(entry)) this.refusals.push({ entry, index })
        else this.keep(failureViolation(entry), phases.failure, index)
        break
    }
    this.moveTo(moment.inFlightSince)
    this.peakHeld = Math.max(this.peakHeld, this.held)
  }

  private takeWrite(write: WriteEntry, index: number): void {
    const outOfOrder = revisionOrderViolation(write, this.acknowledged)
    this.keep(outOfOrder, phases.failure, index)
    if (waited(write, this.pauses)) this.counted.writesThatWaited += 1
    this.acknowledged.add(write.ackAt, write.revision)
    insertSorted(this.unswept, write, (a, b) => a.sentAt < b.sentAt)
    insertSorted(this.pendingWrites, { write, index, outOfOrder: outOfOrder !== undefined }, (a, b) => a.write.revision < b.write.revision)
  }

  private takeFreshness(check: CheckEntry, index: number, slackMs: number): void {
    const violation = freshnessViolation(check, this.acknowledged, this.quantumMs, slackMs)
    if (violation && check.consistency.mode === 'minimize_latency') this.candidates.push({ check, index })
    else this.keep(violation, phases.freshness, index)
  }

  private takeVersionCheck(check: CheckEntry, index: number): void {
    const { version, question } = check
    if (!version) return
    const pair = this.pairs.get(pairKey(question))
    if (!pair) throw new Error(`no answers kept for ${pairKey(question)}: a version check is taken only once its pair has caught up`)
    const atom = formatSubject(question.subject)
    this.wait(version.zookie > check.snapshot ? version.zookie : check.snapshot, () => {
      const { isCase, violation } = newEnemyCase(check, version, pair.flips.get(atom) ?? neverAllowed, (revision) => this.acknowledgedAt(revision))
      if (isCase) this.counted.newEnemyCases += 1
      this.keep(violation, phases.newEnemy, index)
    })
  }

  private startsReplay(question: CheckQuestion): boolean {
    const key = pairKey(question)
    if (this.pairs.has(key)) return false
    const { objectType, objectId, permission } = question
    const pair: Pair = { question: { objectType, objectId, permission }, members: new Set(), flips: new Map() }
    if (this.effectiveAt.size === 0) {
      this.pairs.set(key, pair)
      return false
    }
    this.replaying = { key, pair, state: new Map(), revisions: this.effectiveAt.entries() }
    return true
  }

  private replayStep(replay: PairReplay): void {
    const next = replay.revisions.next()
    if (next.done === true) {
      this.pairs.set(replay.key, replay.pair)
      this.replaying = undefined
      return
    }
    const [revision, changes] = next.value
    applyChanges(replay.state, changes)
    const kept = this.models.get(revision)
    if (!kept) this.revisionsReplayed += 1
    this.flip(replay.pair, revision, kept?.model ?? evaluate(this.schema, [...replay.state.values()]))
  }

  private moveTo(inFlightSince: number): void {
    const settled = this.acknowledged.before(inFlightSince)
    if (settled > this.settledRevision) this.settledRevision = settled
    this.pauses = this.pauses.filter(({ endedAt }) => endedAt > inFlightSince)
    this.settle(inFlightSince, false)
  }

  private settle(inFlightSince: number, atTheEnd: boolean): void {
    const isSettled = (revision: Revision) => atTheEnd || revision <= this.settledRevision
    for (const pending of takeWhile(this.pendingWrites, ({ write }) => isSettled(write.revision))) {
      for (const { settle } of takeWhile(this.waiting, ({ needs }) => needs < pending.write.revision)) settle()
      this.process(pending)
    }
    for (const { entry, index } of takeWhile(this.refusals, ({ entry }) => atTheEnd || entry.ackAt <= inFlightSince)) {
      this.sweepSentBefore(entry.ackAt)
      if (this.sentHighest > entry.exactSnapshot) this.counted.expiredRefused += 1
      else this.keep(failureViolation(entry), phases.failure, index)
    }
    this.sweepSentBefore(inFlightSince)
    for (const { settle } of takeWhile(this.waiting, ({ needs }) => isSettled(needs))) settle()
  }

  private sweepSentBefore(time: number): void {
    for (const { revision } of takeWhile(this.unswept, ({ sentAt }) => sentAt < time)) {
      if (revision > this.sentHighest) this.sentHighest = revision
    }
  }

  private process({ write, index, outOfOrder }: PendingWrite): void {
    const last = this.processedRevisions.at(-1)
    if (last !== undefined && write.revision <= last) {
      if (!outOfOrder) this.keep(settledOrderViolation(write, last), phases.failure, index)
      return
    }
    const updates = write.updates.map(({ op, tuple }): Update => ({ op, tuple: this.intern(tuple) }))
    const effective = applyWrite({ ...write, updates }, this.state)
    if (effective.length > 0) this.effectiveAt.set(write.revision, effective)
    this.effectiveChanges += effective.length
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
      this.flips += 1
    }
    pair.members = members
  }

  private at(snapshot: Revision): AtRevision {
    const processed = this.processedAtOrBefore(snapshot)
    const revision = this.processedRevisions[processed - 1]
    if (revision === undefined) return this.empty
    const kept = this.models.get(revision)
    if (kept) return kept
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

export async function reverifyRecord(schema: Schema, file: string): Promise<SettledVerdict> {
  let verifier: SettledVerifier | undefined
  const clockReadings: ClockReading[] = []
  for await (const line of linesOf(file)) {
    if (line.kind === 'start') verifier = new SettledVerifier(schema, line.quantumMs)
    else if (verifier === undefined) throw new Error(`${file} is not a whole record: it doesn't open with its start line`)
    else if (line.kind === 'entry') verifier.record(line.entry, line.moment)
    else if (line.kind === 'pause') verifier.pause(line.pause)
    else if (line.kind === 'clock') clockReadings.push(line.reading)
    else if (clockReadings.length === 0)
      throw new Error(`${file} holds no clock line, as a record written before each reading went in as its own line, so its slack can't be rebuilt`)
    else return verifier.finish({ ...line, clockReadings })
    await verifier.caughtUp()
  }
  throw new Error(`${file} is not a whole record: it has no end line`)
}
