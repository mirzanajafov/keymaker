import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import type { Schema } from '@keymaker/service/schema/schema'
import { type Change, formatSubject, formatTuple, type Revision, type Tuple, type TupleFilter } from '@keymaker/service/store/tuples'
import type { ClockReading, Entry, History, Operation } from './history.ts'
import { evaluate, type ReferenceModel } from './reference.ts'

type WriteEntry = Extract<Entry, { kind: 'write' }>
type CheckEntry = Extract<Entry, { kind: 'check' }>
type ReadEntry = Extract<Entry, { kind: 'read' }>
type ExpandEntry = Extract<Entry, { kind: 'expand' }>
type LookupEntry = Extract<Entry, { kind: 'lookup' }>
type WatchEntry = Extract<Entry, { kind: 'watch' }>

const settleMs = 1000
const clockMarginMs = 2

export interface Coverage {
  writes: number
  checks: number
  reads: number
  zookieAboveWindow: number
  writesThatWaited: number
  newEnemyCases: number
  answerCacheHits: number
  readCacheHits: number
  inexactAnswersNotCached: number
  joinedAnswers: number
  joinsRefused: number
  inexactJoinsRedone: number
  joinedReads: number
  indexAnswers: number
  walksPastIndex: number
  walksBelowIndex: number
  cteAnswers: number
  horizonRaises: number
  rowsCollected: number
  sweepsHeldByInFlight: number
  sweepsHeldByIndex: number
  expiredRefused: number
  expandsEvaluated: number
  expandsWithCycle: number
  lookupsPaged: number
  candidatesRefused: number
  watchesWithChanges: number
  watchesWoken: number
}

export type Property = 'answer' | 'freshness' | 'new-enemy' | 'read' | 'expand' | 'lookup' | 'watch'

export type Violation =
  | { kind: 'wrong'; at: number; message: string; property: Property }
  | { kind: 'failed'; at: number; message: string; operation: Operation | 'clock'; code: string }

export type Symptom = 'violation' | 'check-deadline' | 'tuples-check'

export type CatchOutcome = { kind: 'caught'; by: Violation } | { kind: 'failed'; by: Violation } | { kind: 'missed' }

export interface Verdict {
  violations: Violation[]
  coverage: Coverage
}

interface Transition {
  revision: Revision
  allowed: boolean
}

function clockSlackMs(readings: readonly ClockReading[]): number {
  let longestRoundTripMs = 0
  let largestMoveMs = 0
  let lastOffsetMs: number | undefined
  for (const reading of readings) {
    if (!('offsetMs' in reading)) continue
    longestRoundTripMs = Math.max(longestRoundTripMs, reading.roundTripMs)
    if (lastOffsetMs !== undefined) largestMoveMs = Math.max(largestMoveMs, Math.abs(reading.offsetMs - lastOffsetMs))
    lastOffsetMs = reading.offsetMs
  }
  return longestRoundTripMs + clockMarginMs + largestMoveMs
}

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

function asked({ objectType, objectId, permission, subject }: CheckQuestion): string {
  return `${objectType}:${objectId}#${permission}@${formatSubject(subject)}`
}

function answers(model: ReferenceModel, { objectType, objectId, permission, subject }: CheckQuestion): boolean {
  return model.allows(objectType, objectId, permission, subject)
}

function lastAtOrBefore(transitions: readonly Transition[], revision: Revision): Transition | undefined {
  return transitions.findLast((transition) => transition.revision <= revision)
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

  before(time: number): Revision {
    let low = 0
    let high = this.times.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((this.times[middle] ?? Infinity) < time) low = middle + 1
      else high = middle
    }
    return low === 0 ? 0n : (this.highest[low - 1] ?? 0n)
  }
}

function subjectAtom({ subjectType, subjectId, subjectRelation }: Tuple): string {
  return formatSubject({ type: subjectType, id: subjectId, relation: subjectRelation })
}

function nodeAtom(node: ExpandNode): string {
  switch (node.kind) {
    case 'permission':
      return `${node.object}#${node.permission}`
    case 'relation':
    case 'cycle':
    case 'truncated':
      return `${node.object}#${node.relation}`
    default:
      return node.kind
  }
}

function holds(node: ExpandNode, atom: string): boolean {
  switch (node.kind) {
    case 'union':
      return node.children.some((child) => holds(child, atom))
    case 'intersection':
      return node.children.every((child) => holds(child, atom))
    case 'exclusion':
      return holds(node.base, atom) && !holds(node.subtracted, atom)
    case 'relation':
      return node.subjects.includes(atom) || node.usersets.some((userset) => nodeAtom(userset) === atom || holds(userset, atom))
    case 'permission':
      return holds(node.rewrite, atom)
    case 'arrow':
      return node.through.some((target) => holds(target, atom))
    case 'cycle':
    case 'truncated':
      return false
  }
}

function containsCut(node: ExpandNode): boolean {
  return node.kind === 'truncated' || ((node.kind === 'relation' || node.kind === 'arrow') && node.truncated === true) || childrenOf(node).some(containsCut)
}

function containsCycle(node: ExpandNode): boolean {
  return node.kind === 'cycle' || childrenOf(node).some(containsCycle)
}

function childrenOf(node: ExpandNode): ExpandNode[] {
  switch (node.kind) {
    case 'union':
    case 'intersection':
      return node.children
    case 'exclusion':
      return [node.base, node.subtracted]
    case 'relation':
      return node.usersets
    case 'permission':
      return [node.rewrite]
    case 'arrow':
      return node.through
    case 'cycle':
    case 'truncated':
      return []
  }
}

function listingProblem(node: ExpandNode, owner: string, stored: ReadonlyMap<string, readonly Tuple[]>): string | undefined {
  const cut = (node.kind === 'relation' || node.kind === 'arrow') && node.truncated === true
  const differ = (listed: string[], expected: string[], what: string) =>
    (cut ? listed.every((atom) => expected.includes(atom)) : listed.join(' ') === expected.join(' '))
      ? undefined
      : `lists [${listed.join(', ')}] ${what}, and the reference has [${expected.join(', ')}]`
  let problem: string | undefined
  if (node.kind === 'relation') {
    const listed = [...node.subjects, ...node.usersets.map(nodeAtom)].sort()
    const expected = (stored.get(`${node.object}#${node.relation}`) ?? []).map(subjectAtom).sort()
    problem = differ(listed, expected, `for ${node.object}#${node.relation}`)
  } else if (node.kind === 'arrow') {
    const listed = node.through.map((target) => ('object' in target ? target.object : target.kind)).sort()
    const expected = (stored.get(`${owner}#${node.tupleset}`) ?? [])
      .filter(({ subjectRelation }) => subjectRelation === '')
      .map(subjectAtom)
      .sort()
    problem = differ(listed, expected, `through ${owner}#${node.tupleset}`)
  }
  const inside = node.kind === 'relation' || node.kind === 'permission' ? node.object : owner
  for (const child of childrenOf(node)) problem ??= listingProblem(child, inside, stored)
  return problem
}

function expandProblem(
  expand: ExpandEntry,
  stored: ReadonlyMap<string, readonly Tuple[]>,
  atoms: ReadonlySet<string>,
  model: ReferenceModel,
): string | undefined {
  const { objectType, objectId, permission } = expand.question
  const cut = containsCut(expand.tree)
  if (cut !== expand.truncated) return `says truncated is ${String(expand.truncated)}, and its tree ${cut ? 'has a' : 'has no'} cut`
  const listing = listingProblem(expand.tree, `${objectType}:${objectId}`, stored)
  if (listing !== undefined || expand.truncated) return listing
  const members = model.members(objectType, objectId, permission)
  for (const atom of new Set([...atoms, ...members])) {
    const held = holds(expand.tree, atom)
    if (held !== members.has(atom)) return `gives ${String(held)} for ${atom}, and the reference says ${String(members.has(atom))}`
  }
  return undefined
}

function inChangeOrder(a: Change, b: Change): number {
  if (a.revision !== b.revision) return a.revision < b.revision ? -1 : 1
  if (a.op !== b.op) return a.op === 'delete' ? -1 : 1
  const key = ({ tuple }: Change) =>
    [tuple.objectType, tuple.objectId, tuple.relation, tuple.subjectType, tuple.subjectId, tuple.subjectRelation].join('\u0000')
  const [left, right] = [key(a), key(b)]
  return left < right ? -1 : left > right ? 1 : 0
}

function without(lines: readonly string[], taken: readonly string[]): string[] {
  const left = [...lines]
  for (const line of taken) {
    const at = left.indexOf(line)
    if (at >= 0) left.splice(at, 1)
  }
  return left
}

function watchProblem({ after, next, changes }: WatchEntry, effectiveAt: ReadonlyMap<Revision, readonly Change[]>, acknowledged: Revision): string | undefined {
  if (next < acknowledged) return `stopped at ${String(next)}, below revision ${String(acknowledged)}, acknowledged before it was sent`
  const line = ({ revision, op, tuple }: Change) => `${String(revision)} ${op} ${formatTuple(tuple)}`
  const reference: Change[] = []
  for (let revision = after + 1n; revision <= next; revision += 1n) reference.push(...(effectiveAt.get(revision) ?? []))
  const expected = reference.toSorted(inChangeOrder).map(line)
  const listed = changes.map(line)
  const missing = without(expected, listed)
  if (missing.length > 0) return `through ${String(next)} misses [${missing.join(', ')}]`
  const extra = without(listed, expected)
  if (extra.length > 0) return `through ${String(next)} has [${extra.join(', ')}], which the reference does not`
  return listed.join('\n') === expected.join('\n') ? undefined : `through ${String(next)} lists its changes out of order`
}

function lookupProblem(
  { question: { resourceType, permission, subject }, snapshot, first, after, limit, resourceIds, more }: LookupEntry,
  model: ReferenceModel,
): string | undefined {
  if (snapshot !== first) return `was read at ${String(snapshot)}, not at its first page's snapshot ${String(first)}`
  if (after !== undefined && resourceIds.some((id) => id <= after)) return `returned [${resourceIds.join(', ')}], which doesn't move past its cursor`
  if (more && resourceIds.length === 0) return 'said more pages follow from an empty page'
  const atom = formatSubject(subject)
  const allowed = model
    .objectsOf(resourceType)
    .filter((id) => model.members(resourceType, id, permission).has(atom))
    .sort()
    .filter((id) => after === undefined || id > after)
  const page = allowed.slice(0, limit)
  if (page.join(' ') !== resourceIds.join(' ')) return `returned [${resourceIds.join(', ')}], and the reference has [${page.join(', ')}]`
  if (more !== allowed.length > limit) return `said ${more ? 'more' : 'no more'} pages follow, and the reference has ${String(allowed.length)} ids from there`
  return undefined
}

export function verify(schema: Schema, { entries, pauses, quantumMs, clockReadings, cache, gc, lookup }: History): Verdict {
  const writes = entries.filter((entry): entry is WriteEntry => entry.kind === 'write').toSorted((a, b) => byRevision(a.revision, b.revision))
  const checks = entries.filter((entry): entry is CheckEntry => entry.kind === 'check')
  const reads = entries.filter((entry): entry is ReadEntry => entry.kind === 'read')
  const expands = entries.filter((entry): entry is ExpandEntry => entry.kind === 'expand')
  const lookups = entries.filter((entry): entry is LookupEntry => entry.kind === 'lookup')
  const watches = entries.filter((entry): entry is WatchEntry => entry.kind === 'watch')
  const effectiveAt = new Map<Revision, Change[]>()
  const writeAt = new Map(writes.map((write) => [write.revision, write]))
  const acknowledged = new HighestBefore(writes.map(({ ackAt, revision }) => ({ at: ackAt, revision })))
  const sent = new HighestBefore(writes.map(({ sentAt, revision }) => ({ at: sentAt, revision })))
  const violations: Violation[] = []
  const coverage: Coverage = {
    writes: writes.length,
    checks: checks.length,
    reads: reads.length,
    zookieAboveWindow: 0,
    writesThatWaited: 0,
    newEnemyCases: 0,
    answerCacheHits: cache.answerHits,
    readCacheHits: cache.readHits,
    inexactAnswersNotCached: cache.inexactRefused,
    joinedAnswers: cache.joinedAnswers,
    joinsRefused: cache.joinsRefused,
    inexactJoinsRedone: cache.inexactJoinsRedone,
    joinedReads: cache.joinedReads,
    indexAnswers: cache.indexAnswers,
    walksPastIndex: cache.walksPastIndex,
    walksBelowIndex: cache.walksBelowIndex,
    cteAnswers: cache.cteAnswers,
    horizonRaises: gc.horizonRaises,
    rowsCollected: gc.rowsCollected,
    sweepsHeldByInFlight: gc.heldByInFlight,
    sweepsHeldByIndex: gc.heldByIndex,
    expiredRefused: 0,
    expandsEvaluated: expands.filter(({ truncated }) => !truncated).length,
    expandsWithCycle: expands.filter(({ tree, truncated }) => !truncated && containsCycle(tree)).length,
    lookupsPaged: lookups.filter(({ after }) => after !== undefined).length,
    candidatesRefused: lookup.candidatesRefused,
    watchesWithChanges: watches.filter(({ changes }) => changes.length > 0).length,
    watchesWoken: watches.filter(({ changes, woken }) => woken && changes.length > 0).length,
  }
  const flag = (at: number, message: string, property: Property) => violations.push({ kind: 'wrong', at, message, property })
  const slackMs = clockSlackMs(clockReadings)
  const lastReading = clockReadings.at(-1)
  if (lastReading && 'failure' in lastReading) {
    const message = `the last clock reading failed with ${lastReading.failure}, so the slack doesn't cover the run's end`
    violations.push({ kind: 'failed', at: lastReading.at, message, operation: 'clock', code: 'unmeasured' })
  }
  const where = (check: CheckEntry) => `client ${String(check.client)}: ${asked(check.question)} at ${String(check.snapshot)}`

  for (const entry of entries) {
    if (entry.kind !== 'failure') continue
    if (entry.code === 'revision_expired' && entry.exactSnapshot !== undefined && sent.before(entry.ackAt) > entry.exactSnapshot) coverage.expiredRefused += 1
    else {
      const message = `client ${String(entry.client)}: a ${entry.operation} failed with ${entry.code}: ${entry.message}`
      violations.push({ kind: 'failed', at: entry.sentAt, message, operation: entry.operation, code: entry.code })
    }
  }

  for (const check of checks) {
    const { snapshot, consistency, sentAt } = check
    if (check.chosenBy === 'zookie') coverage.zookieAboveWindow += 1
    switch (consistency.mode) {
      case 'at_least_as_fresh':
        if (snapshot < consistency.zookie) flag(sentAt, `${where(check)} is older than its zookie ${String(consistency.zookie)}`, 'freshness')
        break
      case 'at_exact_snapshot':
        if (snapshot !== consistency.zookie) flag(sentAt, `${where(check)} is not the exact snapshot ${String(consistency.zookie)} it asked for`, 'freshness')
        break
      case 'fully_consistent': {
        const floor = acknowledged.before(sentAt)
        if (snapshot < floor) flag(sentAt, `${where(check)} misses revision ${String(floor)}, acknowledged before the check was sent`, 'freshness')
        break
      }
      case 'minimize_latency': {
        const floor = acknowledged.before(sentAt - quantumMs - slackMs)
        if (snapshot < floor)
          flag(sentAt, `${where(check)} misses revision ${String(floor)}, acknowledged more than a quantum before the check was sent`, 'freshness')
        break
      }
    }
  }

  const versionChecks = checks.filter((check) => check.version !== undefined)
  const watched = new Map(versionChecks.map((check) => [asked(check.question), check.question]))
  const transitions = new Map<string, Transition[]>()
  const checksAt = Map.groupBy(checks, ({ snapshot }) => snapshot)
  const readsAt = Map.groupBy(reads, ({ snapshot }) => snapshot)
  const expandsAt = Map.groupBy(expands, ({ snapshot }) => snapshot)
  const lookupsAt = Map.groupBy(lookups, ({ snapshot }) => snapshot)
  const last = [...writeAt.keys(), ...checksAt.keys(), ...readsAt.keys(), ...expandsAt.keys(), ...lookupsAt.keys(), ...watches.map(({ next }) => next)].reduce(
    (highest, revision) => (revision > highest ? revision : highest),
    0n,
  )
  const state = new Map<string, Tuple>()
  let model = evaluate(schema, [])
  for (let revision = 0n; revision <= last; revision += 1n) {
    const write = writeAt.get(revision)
    if (write) {
      const effective: Change[] = []
      for (const { op, tuple } of write.updates) {
        const key = formatTuple(tuple)
        if (op === 'delete' ? state.delete(key) : !state.has(key)) effective.push({ revision, op: op === 'delete' ? 'delete' : 'create', tuple })
        if (op !== 'delete') state.set(key, tuple)
      }
      effectiveAt.set(revision, effective)
      model = evaluate(schema, [...state.values()])
    }
    for (const check of checksAt.get(revision) ?? []) {
      const reference = answers(model, check.question)
      if (reference !== check.allowed)
        flag(check.sentAt, `${where(check)} answered ${String(check.allowed)}, and the reference says ${String(reference)}`, 'answer')
    }
    for (const read of readsAt.get(revision) ?? []) {
      const expected = [...state.values()]
        .filter((tuple) => matches(tuple, read.filter))
        .map(formatTuple)
        .sort()
      const actual = read.tuples.map(formatTuple).sort()
      if (expected.join('\n') !== actual.join('\n')) {
        flag(
          read.sentAt,
          `client ${String(read.client)}: a read of ${JSON.stringify(read.filter)} at ${String(revision)} returned ${String(actual.length)} tuples, and the reference has ${String(expected.length)}`,
          'read',
        )
      }
    }
    const expandsHere = expandsAt.get(revision) ?? []
    if (expandsHere.length > 0) {
      const stored = Map.groupBy(state.values(), ({ objectType, objectId, relation }) => `${objectType}:${objectId}#${relation}`)
      const atoms = new Set([...state.values()].map(subjectAtom))
      for (const expand of expandsHere) {
        const problem = expandProblem(expand, stored, atoms, model)
        const { objectType, objectId, permission } = expand.question
        if (problem)
          flag(
            expand.sentAt,
            `client ${String(expand.client)}: an expand of ${objectType}:${objectId}#${permission} at ${String(revision)} ${problem}`,
            'expand',
          )
      }
    }
    for (const found of lookupsAt.get(revision) ?? []) {
      const problem = lookupProblem(found, model)
      const { resourceType, permission, subject } = found.question
      const from = found.after === undefined ? '' : ` after '${found.after}'`
      if (problem)
        flag(
          found.sentAt,
          `client ${String(found.client)}: a lookup of ${resourceType}#${permission} for ${formatSubject(subject)} at ${String(revision)}${from} ${problem}`,
          'lookup',
        )
    }
    for (const [key, question] of watched) {
      const allowed = answers(model, question)
      const history = transitions.get(key) ?? []
      if (history.at(-1)?.allowed !== allowed || history.length === 0) transitions.set(key, [...history, { revision, allowed }])
    }
  }

  for (const check of versionChecks) {
    const { version } = check
    if (!version) continue
    const history = transitions.get(asked(check.question)) ?? []
    const atZookie = lastAtOrBefore(history, version.zookie)
    if (!atZookie || atZookie.allowed || atZookie.revision === 0n) continue
    const revoke = writeAt.get(atZookie.revision)
    if (!revoke || revoke.ackAt >= version.checkStartedAt) continue
    coverage.newEnemyCases += 1
    if (check.allowed && (check.snapshot < atZookie.revision || !lastAtOrBefore(history, check.snapshot)?.allowed)) {
      flag(
        check.sentAt,
        `client ${String(check.client)}: new enemy: ${asked(check.question)} saw the version written at ${String(version.zookie)}, though revision ${String(atZookie.revision)} revoked it before that version's content check`,
        'new-enemy',
      )
    }
  }

  coverage.writesThatWaited = writes.filter((write) =>
    pauses.some((pause) => pause.write !== write.id && write.sentAt > pause.startedAt && write.sentAt < pause.endedAt && write.ackAt >= pause.endedAt),
  ).length
  for (const watch of watches) {
    const problem = watchProblem(watch, effectiveAt, acknowledged.before(watch.sentAt))
    if (problem) flag(watch.sentAt, `client ${String(watch.client)}: a watch after ${String(watch.after)} ${problem}`, 'watch')
  }

  return { violations: violations.toSorted((a, b) => a.at - b.at), coverage }
}

export function settledPart(history: History): History {
  const latest = history.entries.at(-1)?.ackAt ?? history.startedAt
  return { ...history, entries: history.entries.filter((entry) => entry.kind === 'write' || entry.ackAt < latest - settleMs) }
}

export function judgeCatch(violations: readonly Violation[], symptom: Symptom): CatchOutcome {
  const isSymptom = (violation: Violation) =>
    violation.kind === 'wrong' ||
    (symptom === 'check-deadline' && (violation.operation === 'check' || violation.operation === 'lookup') && violation.code === 'deadline_exceeded') ||
    (symptom === 'tuples-check' && violation.operation === 'write' && violation.code === 'violates_tuples_check')
  const first = violations.find(isSymptom)
  const failed = violations.find((violation) => !isSymptom(violation) && (first === undefined || violation.at <= first.at))
  if (failed) return { kind: 'failed', by: failed }
  return first ? { kind: 'caught', by: first } : { kind: 'missed' }
}
