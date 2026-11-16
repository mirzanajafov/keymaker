import type { Schema } from '@keymaker/service/schema/schema'
import { formatTuple, type Revision, type Tuple, type TupleFilter } from '@keymaker/service/store/tuples'
import type { Entry, History, Version } from './history.ts'
import { evaluate, type ReferenceModel } from './reference.ts'

type WriteEntry = Extract<Entry, { kind: 'write' }>
type CheckEntry = Extract<Entry, { kind: 'check' }>
type ReadEntry = Extract<Entry, { kind: 'read' }>

export interface Coverage {
  writes: number
  checks: number
  reads: number
  zookieAboveWindow: number
  writesThatWaited: number
  newEnemyCases: number
}

export interface Violation {
  at: number
  message: string
}

export interface Verdict {
  violations: Violation[]
  coverage: Coverage
}

const newEnemyLookback = 200n

function byRevision(a: Revision, b: Revision): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function matches(tuple: Tuple, filter: TupleFilter): boolean {
  return (
    tuple.objectType === filter.objectType &&
    (filter.objectId === undefined || tuple.objectId === filter.objectId) &&
    (filter.relation === undefined || tuple.relation === filter.relation) &&
    (filter.subjectType === undefined || tuple.subjectType === filter.subjectType) &&
    (filter.subjectId === undefined || tuple.subjectId === filter.subjectId) &&
    (filter.subjectRelation === undefined || tuple.subjectRelation === filter.subjectRelation)
  )
}

function asked({ question: { objectType, objectId, permission, subject } }: CheckEntry): string {
  return `${objectType}:${objectId}#${permission}@${subject.type}:${subject.id}${subject.relation === '' ? '' : `#${subject.relation}`}`
}

class HighestBefore {
  private readonly times: number[]
  private readonly highest: Revision[] = []

  constructor(points: readonly { at: number; revision: Revision }[]) {
    const sorted = points.toSorted((a, b) => a.at - b.at)
    this.times = sorted.map(({ at }) => at)
    let highest = 0n
    for (const { revision } of sorted) {
      if (revision > highest) highest = revision
      this.highest.push(highest)
    }
  }

  upTo(time: number, inclusive: boolean): Revision {
    let low = 0
    let high = this.times.length
    while (low < high) {
      const middle = (low + high) >> 1
      const at = this.times[middle] ?? Infinity
      if (at < time || (inclusive && at === time)) low = middle + 1
      else high = middle
    }
    return low === 0 ? 0n : (this.highest[low - 1] ?? 0n)
  }
}

export function verify(schema: Schema, { entries, pauses, writtenAt, quantumMs, clockSlackMs }: History): Verdict {
  const writes = entries.filter((entry): entry is WriteEntry => entry.kind === 'write').toSorted((a, b) => byRevision(a.revision, b.revision))
  const writeAt = new Map(writes.map((write) => [write.revision, write]))
  const acknowledged = new HighestBefore(writes.map(({ ackAt, revision }) => ({ at: ackAt, revision })))
  const written = new HighestBefore([...writtenAt].map(([revision, at]) => ({ at, revision })))
  const models = new Map<Revision, ReferenceModel>()
  const violations: Violation[] = []
  const coverage: Coverage = { writes: writes.length, checks: 0, reads: 0, zookieAboveWindow: 0, writesThatWaited: 0, newEnemyCases: 0 }
  const flag = (at: number, message: string) => violations.push({ at, message })

  const stateAt = (snapshot: Revision): Tuple[] => {
    const state = new Map<string, Tuple>()
    for (const write of writes) {
      if (write.revision > snapshot) break
      for (const { op, tuple } of write.updates) {
        if (op === 'delete') state.delete(formatTuple(tuple))
        else state.set(formatTuple(tuple), tuple)
      }
    }
    return [...state.values()]
  }

  const modelAt = (snapshot: Revision): ReferenceModel => {
    const cached = models.get(snapshot)
    if (cached) return cached
    const model = evaluate(schema, stateAt(snapshot))
    models.set(snapshot, model)
    return model
  }

  const verifyNewEnemy = (check: CheckEntry, version: Version) => {
    const { objectType, objectId, permission, subject } = check.question
    const allows = (revision: Revision) => modelAt(revision).allows(objectType, objectId, permission, subject)
    if (allows(version.zookie)) return
    for (let revision = version.zookie; revision > 0n && revision > version.zookie - newEnemyLookback; revision -= 1n) {
      if (!allows(revision - 1n)) continue
      const revoke = writeAt.get(revision)
      if (!revoke || revoke.ackAt >= version.checkStartedAt) return
      coverage.newEnemyCases += 1
      if (check.allowed && (check.snapshot < revision || !allows(check.snapshot))) {
        flag(
          check.sentAt,
          `client ${String(check.client)}: new enemy: ${asked(check)} saw the version written at ${String(version.zookie)}, though revision ${String(revision)} revoked it before that version's content check`,
        )
      }
      return
    }
  }

  const verifyCheck = (check: CheckEntry) => {
    coverage.checks += 1
    const { question, snapshot, allowed, consistency, sentAt } = check
    const where = `client ${String(check.client)}: ${asked(check)} at ${String(snapshot)}`
    const reference = modelAt(snapshot).allows(question.objectType, question.objectId, question.permission, question.subject)
    if (reference !== allowed) flag(sentAt, `${where} answered ${String(allowed)}, and the reference says ${String(reference)}`)
    switch (consistency.mode) {
      case 'at_least_as_fresh': {
        const windowStart = Math.floor(sentAt / quantumMs) * quantumMs
        if (snapshot < consistency.zookie) flag(sentAt, `${where} is older than its zookie ${String(consistency.zookie)}`)
        else if (snapshot === consistency.zookie && consistency.zookie > written.upTo(windowStart, true)) coverage.zookieAboveWindow += 1
        break
      }
      case 'at_exact_snapshot':
        if (snapshot !== consistency.zookie) flag(sentAt, `${where} is not the exact snapshot ${String(consistency.zookie)} it asked for`)
        break
      case 'fully_consistent': {
        const floor = acknowledged.upTo(sentAt, false)
        if (snapshot < floor) flag(sentAt, `${where} misses revision ${String(floor)}, acknowledged before the check was sent`)
        break
      }
      case 'minimize_latency': {
        const floor = acknowledged.upTo(sentAt - quantumMs - clockSlackMs, false)
        if (snapshot < floor) flag(sentAt, `${where} misses revision ${String(floor)}, acknowledged more than a quantum before the check was sent`)
        break
      }
    }
    if (check.version) verifyNewEnemy(check, check.version)
  }

  const verifyRead = (read: ReadEntry) => {
    coverage.reads += 1
    const expected = stateAt(read.snapshot)
      .filter((tuple) => matches(tuple, read.filter))
      .map(formatTuple)
      .sort()
    const actual = read.tuples.map(formatTuple).sort()
    if (expected.join('\n') !== actual.join('\n')) {
      flag(
        read.sentAt,
        `client ${String(read.client)}: a read of ${JSON.stringify(read.filter)} at ${String(read.snapshot)} returned ${String(actual.length)} tuples, and the reference has ${String(expected.length)}`,
      )
    }
  }

  for (const entry of entries) {
    if (entry.kind === 'failure') flag(entry.sentAt, `client ${String(entry.client)}: a ${entry.operation} failed with ${entry.code}: ${entry.message}`)
    else if (entry.kind === 'check') verifyCheck(entry)
    else if (entry.kind === 'read') verifyRead(entry)
  }
  coverage.writesThatWaited = writes.filter((write) =>
    pauses.some((pause) => pause.write !== write.id && write.sentAt > pause.startedAt && write.sentAt < pause.endedAt && write.ackAt >= pause.endedAt),
  ).length
  return { violations: violations.toSorted((a, b) => a.at - b.at), coverage }
}
