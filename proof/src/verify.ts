import type { CheckQuestion } from '@keymaker/service/check/checker'
import type { ExpandNode } from '@keymaker/service/lookup/expander'
import type { Schema } from '@keymaker/service/schema/schema'
import { type Change, formatSubject, formatTuple, type Revision, type Tuple, type TupleFilter } from '@keymaker/service/store/tuples'
import type {
  CheckEntry,
  ClockReading,
  Entry,
  ExpandEntry,
  FailureEntry,
  History,
  LookupEntry,
  Operation,
  Pause,
  ReadEntry,
  Version,
  WatchEntry,
  WriteEntry,
} from './history.ts'
import { clockSlackMs } from './clock.ts'
import { evaluate, type ReferenceModel } from './reference.ts'

const agedMs = 1000

export interface Counted {
  writes: number
  checks: number
  reads: number
  zookieAboveWindow: number
  writesThatWaited: number
  newEnemyCases: number
  expiredRefused: number
  expandsEvaluated: number
  expandsWithCycle: number
  lookupsPaged: number
  watchesWithChanges: number
  watchesWoken: number
}

export interface Coverage extends Counted {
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
  candidatesRefused: number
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

export interface Transition {
  revision: Revision
  allowed: boolean
}

export function byRevision(a: Revision, b: Revision): number {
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

export class HighestBefore {
  private readonly times: number[] = []
  private readonly highest: Revision[] = []

  static of(points: readonly { at: number; revision: Revision }[]): HighestBefore {
    const index = new HighestBefore()
    for (const { at, revision } of points.toSorted((a, b) => a.at - b.at)) index.add(at, revision)
    return index
  }

  add(at: number, revision: Revision): void {
    const last = this.times.at(-1)
    if (last !== undefined && at < last)
      throw new Error(`revision ${String(revision)} came at ${String(at)}, before the last one at ${String(last)}: points must arrive in time order`)
    const highest = this.highest.at(-1) ?? 0n
    this.times.push(at)
    this.highest.push(revision > highest ? revision : highest)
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

export function containsCycle(node: ExpandNode): boolean {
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

function wrong(at: number, message: string, property: Property): Violation {
  return { kind: 'wrong', at, message, property }
}

function where(check: CheckEntry): string {
  return `client ${String(check.client)}: ${asked(check.question)} at ${String(check.snapshot)}`
}

export function clockViolation(readings: readonly ClockReading[]): Violation | undefined {
  const lastReading = readings.at(-1)
  if (!lastReading || !('failure' in lastReading)) return undefined
  const message = `the last clock reading failed with ${lastReading.failure}, so the slack doesn't cover the run's end`
  return { kind: 'failed', at: lastReading.at, message, operation: 'clock', code: 'unmeasured' }
}

export function noneCounted(): Counted {
  return {
    writes: 0,
    checks: 0,
    reads: 0,
    zookieAboveWindow: 0,
    writesThatWaited: 0,
    newEnemyCases: 0,
    expiredRefused: 0,
    expandsEvaluated: 0,
    expandsWithCycle: 0,
    lookupsPaged: 0,
    watchesWithChanges: 0,
    watchesWoken: 0,
  }
}

export function countEntry(counted: Counted, entry: Entry): void {
  switch (entry.kind) {
    case 'write':
      counted.writes += 1
      break
    case 'check':
      counted.checks += 1
      if (entry.chosenBy === 'zookie') counted.zookieAboveWindow += 1
      break
    case 'read':
      counted.reads += 1
      break
    case 'expand':
      if (entry.truncated) break
      counted.expandsEvaluated += 1
      if (containsCycle(entry.tree)) counted.expandsWithCycle += 1
      break
    case 'lookup':
      if (entry.after !== undefined) counted.lookupsPaged += 1
      break
    case 'watch':
      if (entry.changes.length === 0) break
      counted.watchesWithChanges += 1
      if (entry.woken === true) counted.watchesWoken += 1
      break
    case 'failure':
      break
  }
}

export function coverageOf(counted: Counted, { cache, gc, lookup }: Pick<History, 'cache' | 'gc' | 'lookup'>): Coverage {
  return {
    ...counted,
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
    candidatesRefused: lookup.candidatesRefused,
  }
}

export function isRefusal(entry: FailureEntry): entry is FailureEntry & { exactSnapshot: Revision } {
  return entry.code === 'revision_expired' && entry.exactSnapshot !== undefined
}

export function failureViolation(entry: FailureEntry): Violation {
  const message = `client ${String(entry.client)}: a ${entry.operation} failed with ${entry.code}: ${entry.message}`
  return { kind: 'failed', at: entry.sentAt, message, operation: entry.operation, code: entry.code }
}

export function freshnessViolation(check: CheckEntry, acknowledged: HighestBefore, quantumMs: number, slackMs: number): Violation | undefined {
  const { snapshot, consistency, sentAt } = check
  switch (consistency.mode) {
    case 'at_least_as_fresh':
      return snapshot < consistency.zookie ? wrong(sentAt, `${where(check)} is older than its zookie ${String(consistency.zookie)}`, 'freshness') : undefined
    case 'at_exact_snapshot':
      return snapshot !== consistency.zookie
        ? wrong(sentAt, `${where(check)} is not the exact snapshot ${String(consistency.zookie)} it asked for`, 'freshness')
        : undefined
    case 'fully_consistent': {
      const floor = acknowledged.before(sentAt)
      return snapshot < floor
        ? wrong(sentAt, `${where(check)} misses revision ${String(floor)}, acknowledged before the check was sent`, 'freshness')
        : undefined
    }
    case 'minimize_latency': {
      const floor = acknowledged.before(sentAt - quantumMs - slackMs)
      return snapshot < floor
        ? wrong(sentAt, `${where(check)} misses revision ${String(floor)}, acknowledged more than a quantum before the check was sent`, 'freshness')
        : undefined
    }
  }
}

export function revisionOrderViolation(write: WriteEntry, acknowledged: HighestBefore): Violation | undefined {
  const floor = acknowledged.before(write.sentAt)
  if (write.revision > floor) return undefined
  const message = `client ${String(write.client)}: write ${String(write.id)} took revision ${String(write.revision)}, not above revision ${String(floor)} acknowledged before it was sent, so revisions don't grow with time as the settled rule assumes`
  return { kind: 'failed', at: write.sentAt, message, operation: 'write', code: 'revision_order' }
}

export function applyWrite({ revision, updates }: WriteEntry, state: Map<string, Tuple>): Change[] {
  const effective: Change[] = []
  for (const { op, tuple } of updates) {
    const key = formatTuple(tuple)
    if (op === 'delete' ? state.delete(key) : !state.has(key)) effective.push({ revision, op: op === 'delete' ? 'delete' : 'create', tuple })
    if (op !== 'delete') state.set(key, tuple)
  }
  return effective
}

export function answerViolation(check: CheckEntry, model: ReferenceModel): Violation | undefined {
  const reference = answers(model, check.question)
  return reference === check.allowed
    ? undefined
    : wrong(check.sentAt, `${where(check)} answered ${String(check.allowed)}, and the reference says ${String(reference)}`, 'answer')
}

export function readViolation(read: ReadEntry, state: readonly Tuple[]): Violation | undefined {
  const expected = state
    .filter((tuple) => matches(tuple, read.filter))
    .map(formatTuple)
    .sort()
  const actual = read.tuples.map(formatTuple).sort()
  if (expected.join('\n') === actual.join('\n')) return undefined
  return wrong(
    read.sentAt,
    `client ${String(read.client)}: a read of ${JSON.stringify(read.filter)} at ${String(read.snapshot)} returned ${String(actual.length)} tuples, and the reference has ${String(expected.length)}`,
    'read',
  )
}

export interface ExpandContext {
  stored: ReadonlyMap<string, readonly Tuple[]>
  atoms: ReadonlySet<string>
}

export function expandContextOf(state: readonly Tuple[]): ExpandContext {
  return {
    stored: Map.groupBy(state, ({ objectType, objectId, relation }) => `${objectType}:${objectId}#${relation}`),
    atoms: new Set(state.map(subjectAtom)),
  }
}

export function expandViolation(expand: ExpandEntry, { stored, atoms }: ExpandContext, model: ReferenceModel): Violation | undefined {
  const problem = expandProblem(expand, stored, atoms, model)
  const { objectType, objectId, permission } = expand.question
  return problem
    ? wrong(
        expand.sentAt,
        `client ${String(expand.client)}: an expand of ${objectType}:${objectId}#${permission} at ${String(expand.snapshot)} ${problem}`,
        'expand',
      )
    : undefined
}

export function lookupViolation(found: LookupEntry, model: ReferenceModel): Violation | undefined {
  const problem = lookupProblem(found, model)
  const { resourceType, permission, subject } = found.question
  const from = found.after === undefined ? '' : ` after '${found.after}'`
  return problem
    ? wrong(
        found.sentAt,
        `client ${String(found.client)}: a lookup of ${resourceType}#${permission} for ${formatSubject(subject)} at ${String(found.snapshot)}${from} ${problem}`,
        'lookup',
      )
    : undefined
}

export function newEnemyCase(
  check: CheckEntry,
  version: Version,
  history: readonly Transition[],
  acknowledgedAt: (revision: Revision) => number | undefined,
): { isCase: boolean; violation: Violation | undefined } {
  const atZookie = lastAtOrBefore(history, version.zookie)
  if (!atZookie || atZookie.allowed || atZookie.revision === 0n) return { isCase: false, violation: undefined }
  const revokedAt = acknowledgedAt(atZookie.revision)
  if (revokedAt === undefined || revokedAt >= version.checkStartedAt) return { isCase: false, violation: undefined }
  const seen = check.allowed && (check.snapshot < atZookie.revision || !lastAtOrBefore(history, check.snapshot)?.allowed)
  return {
    isCase: true,
    violation: seen
      ? wrong(
          check.sentAt,
          `client ${String(check.client)}: new enemy: ${asked(check.question)} saw the version written at ${String(version.zookie)}, though revision ${String(atZookie.revision)} revoked it before that version's content check`,
          'new-enemy',
        )
      : undefined,
  }
}

export function watchViolation(watch: WatchEntry, effectiveAt: ReadonlyMap<Revision, readonly Change[]>, acknowledged: Revision): Violation | undefined {
  const problem = watchProblem(watch, effectiveAt, acknowledged)
  return problem ? wrong(watch.sentAt, `client ${String(watch.client)}: a watch after ${String(watch.after)} ${problem}`, 'watch') : undefined
}

export function waited(write: WriteEntry, pauses: readonly Pause[]): boolean {
  return pauses.some((pause) => pause.write !== write.id && write.sentAt > pause.startedAt && write.sentAt < pause.endedAt && write.ackAt >= pause.endedAt)
}

export function verify(schema: Schema, history: History): Verdict {
  const { entries, pauses, quantumMs, clockReadings } = history
  const writes = entries.filter((entry): entry is WriteEntry => entry.kind === 'write').toSorted((a, b) => byRevision(a.revision, b.revision))
  const checks = entries.filter((entry): entry is CheckEntry => entry.kind === 'check')
  const reads = entries.filter((entry): entry is ReadEntry => entry.kind === 'read')
  const expands = entries.filter((entry): entry is ExpandEntry => entry.kind === 'expand')
  const lookups = entries.filter((entry): entry is LookupEntry => entry.kind === 'lookup')
  const watches = entries.filter((entry): entry is WatchEntry => entry.kind === 'watch')
  const effectiveAt = new Map<Revision, Change[]>()
  const writeAt = new Map(writes.map((write) => [write.revision, write]))
  const acknowledged = HighestBefore.of(writes.map(({ ackAt, revision }) => ({ at: ackAt, revision })))
  const sent = HighestBefore.of(writes.map(({ sentAt, revision }) => ({ at: sentAt, revision })))
  const violations: Violation[] = []
  const counted = noneCounted()
  for (const entry of entries) countEntry(counted, entry)
  const keep = (violation: Violation | undefined) => {
    if (violation) violations.push(violation)
  }
  const slackMs = clockSlackMs(clockReadings)
  keep(clockViolation(clockReadings))

  for (const entry of entries) {
    if (entry.kind === 'write') keep(revisionOrderViolation(entry, acknowledged))
    if (entry.kind !== 'failure') continue
    if (isRefusal(entry) && sent.before(entry.ackAt) > entry.exactSnapshot) counted.expiredRefused += 1
    else violations.push(failureViolation(entry))
  }

  for (const check of checks) keep(freshnessViolation(check, acknowledged, quantumMs, slackMs))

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
      effectiveAt.set(revision, applyWrite(write, state))
      model = evaluate(schema, [...state.values()])
    }
    for (const check of checksAt.get(revision) ?? []) keep(answerViolation(check, model))
    for (const read of readsAt.get(revision) ?? []) keep(readViolation(read, [...state.values()]))
    const expandsHere = expandsAt.get(revision) ?? []
    if (expandsHere.length > 0) {
      const context = expandContextOf([...state.values()])
      for (const expand of expandsHere) keep(expandViolation(expand, context, model))
    }
    for (const found of lookupsAt.get(revision) ?? []) keep(lookupViolation(found, model))
    for (const [key, question] of watched) {
      const allowed = answers(model, question)
      const history = transitions.get(key) ?? []
      if (history.at(-1)?.allowed !== allowed || history.length === 0) transitions.set(key, [...history, { revision, allowed }])
    }
  }

  for (const check of versionChecks) {
    const { version } = check
    if (!version) continue
    const { isCase, violation } = newEnemyCase(check, version, transitions.get(asked(check.question)) ?? [], (revision) => writeAt.get(revision)?.ackAt)
    if (isCase) counted.newEnemyCases += 1
    keep(violation)
  }

  counted.writesThatWaited = writes.filter((write) => waited(write, pauses)).length
  for (const watch of watches) keep(watchViolation(watch, effectiveAt, acknowledged.before(watch.sentAt)))

  return { violations: violations.toSorted((a, b) => a.at - b.at), coverage: coverageOf(counted, history) }
}

export function agedPart(history: History): History {
  const latest = history.entries.at(-1)?.ackAt ?? history.startedAt
  return { ...history, entries: history.entries.filter((entry) => entry.kind === 'write' || entry.ackAt < latest - agedMs) }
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
