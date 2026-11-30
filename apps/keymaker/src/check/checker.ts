import type { GroupMode } from '../config.ts'
import { KeymakerError } from '../errors.ts'
import type { GroupIndex, IndexCoverage } from '../groups/group-index.ts'
import type { Planted } from '../planted/planted.ts'
import { memberOf, refuseUnknownMember } from '../schema/members.ts'
import type { Rewrite, Schema } from '../schema/schema.ts'
import { Histogram } from '../stats/histogram.ts'
import type { CheckReads, HeldSubject } from '../store/check-reads.ts'
import { formatSubject, type Revision, type SubjectRef } from '../store/tuples.ts'
import { withDeadline } from './deadline.ts'
import { Gate } from './gate.ts'
import { type Flight, InFlight } from './in-flight.ts'
import { Lru } from './lru.ts'

export interface CheckQuestion {
  objectType: string
  objectId: string
  permission: string
  subject: SubjectRef
}

export interface TraceNode {
  type: string
  relation: string
  objectIds: string[]
  allowed: string[]
  direct: string[]
  cached: string[]
  joined: string[]
  readCached: string[]
  readJoined: string[]
  index: IndexCoverage | undefined
  cte: boolean
  cut: string[]
  children: TraceNode[]
  ms: number
}

export interface CheckAnswer {
  allowed: boolean
  trace: TraceNode | undefined
}

export interface CacheStats {
  answerHits: number
  readHits: number
  inexactRefused: number
  joinedAnswers: number
  joinsRefused: number
  inexactJoinsRedone: number
  joinedReads: number
  indexAnswers: number
  walksPastIndex: number
  walksBelowIndex: number
  cteAnswers: number
}

type Need = 'any' | 'all'

interface Walk {
  check: number
  subject: SubjectRef
  subjectKey: string
  answerPrefix: string
  flightPrefix: string
  readPrefix: string
  reusesAnswers: boolean
  snapshot: Revision
  gate: Gate
  deadline: AbortSignal
  closures: Map<string, Promise<ReadonlySet<string>>>
}

interface Frame {
  ancestors: ReadonlyMap<string, number>
  chain: readonly { relation: string; depth: number }[]
  depth: number
  signal: AbortSignal
}

interface Outcome {
  allowed: Set<string>
  denied: Map<string, number>
}

interface Branch {
  found: boolean
  low: number
}

interface Open {
  id: string
  answerKey: string
  flightKey: string
}

interface Unread {
  id: string
  key: string
}

interface Shared {
  allowed: boolean
  exact: boolean
}

export interface CacheOccupancy {
  answerEntries: number
  sharedReadEntries: number
  sharedReadSubjects: number
  sharedReadWeight: number
  answerEvictions: number
  sharedReadEvictions: number
}

export interface CacheCapacities {
  answers: number
  sharedReads: number
}

interface CheckerOptions {
  deadlineMs?: number
  caches?: boolean
  dedup?: boolean
  groupMode?: GroupMode
  capacities?: CacheCapacities
}

export const checkDeadlineMs = 5000
export const maxDepth = 64
const queriesPerCheck = 8
export const cacheCapacities: CacheCapacities = { answers: 100_000, sharedReads: 200_000 }
const longestCachedList = 1000

export function nodeKey(type: string, id: string, relation: string): string {
  return `${type}:${id}#${relation}`
}

export const revisionPrefix = (snapshot: Revision) => `${String(snapshot)}|`

export const questionKey = (prefix: string, asked: string, subject: string) => `${prefix}${asked}@${subject}`

export const readKey = (prefix: string, type: string, id: string, relation: string, kind: 'usersets' | 'objects') =>
  `${prefix}${nodeKey(type, id, relation)}|${kind}`

function fanOut(here: Frame, type: string, objectId: string, signal: AbortSignal): Frame {
  return {
    ancestors: new Map([...here.ancestors, ...here.chain.map(({ relation, depth }) => [nodeKey(type, objectId, relation), depth] as const)]),
    chain: [],
    depth: here.depth + 1,
    signal,
  }
}

function rootOf(walk: Walk): Frame {
  return { ancestors: new Map(), chain: [], depth: 0, signal: walk.deadline }
}

function merge(into: Outcome, from: Outcome): void {
  for (const id of from.allowed) into.allowed.add(id)
  for (const [id, low] of from.denied) into.denied.set(id, low)
}

function traceOrder(a: TraceNode, b: TraceNode): number {
  const key = (node: TraceNode) => [node.type, node.relation, node.objectIds.join(','), node.allowed.join(','), node.cut.join(',')].join('|')
  const [left, right] = [key(a), key(b)]
  return left < right ? -1 : left > right ? 1 : 0
}

async function settle<T>(
  items: readonly T[],
  need: Need,
  signal: AbortSignal,
  work: (item: T, signal: AbortSignal) => Promise<Branch>,
): Promise<Map<T, Branch>> {
  const siblings = new AbortController()
  const branchSignal = AbortSignal.any([signal, siblings.signal])
  const settled = new Map<T, Branch>()
  const firstFound = Promise.withResolvers<undefined>()
  const branches = Promise.all(
    items.map(async (item) => {
      const branch = await work(item, branchSignal)
      settled.set(item, branch)
      if (branch.found && need === 'any') firstFound.resolve(undefined)
    }),
  )
  void branches.catch(() => undefined)
  try {
    await Promise.race([branches, firstFound.promise])
    return settled
  } finally {
    siblings.abort()
  }
}

export class Checker {
  readonly stats: CacheStats = {
    answerHits: 0,
    readHits: 0,
    inexactRefused: 0,
    joinedAnswers: 0,
    joinsRefused: 0,
    inexactJoinsRedone: 0,
    joinedReads: 0,
    indexAnswers: 0,
    walksPastIndex: 0,
    walksBelowIndex: 0,
    cteAnswers: 0,
  }
  readonly evaluation = new Histogram()
  private readonly answers: Lru<boolean>
  private readonly sharedReads: Lru<HeldSubject[]>
  private readonly answerKeysWithoutRevision: boolean
  private readonly readKeysWithoutRevision: boolean
  private readonly cachesInexactAnswers: boolean
  private readonly flightsWithoutRevision: boolean
  private readonly waitsForAnyCheck: boolean
  private readonly usesInexactShares: boolean
  private readonly servesStaleIndex: boolean
  private readonly answersInFlight = new InFlight<Shared>()
  private readonly readsInFlight = new InFlight<HeldSubject[]>()
  private readonly deadlineMs: number
  private readonly caches: boolean
  private readonly dedup: boolean
  private readonly cteRelations: ReadonlySet<string>
  private readonly index: GroupIndex | undefined
  private checks = 0

  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    private readonly planted: Planted,
    groups: GroupIndex,
    { deadlineMs = checkDeadlineMs, caches = true, dedup = true, groupMode = 'index', capacities = cacheCapacities }: CheckerOptions = {},
  ) {
    this.answers = new Lru<boolean>(capacities.answers)
    this.sharedReads = new Lru<HeldSubject[]>(
      capacities.sharedReads,
      (held) => Math.max(1, held.length),
      (held) => held.length,
    )
    this.deadlineMs = deadlineMs
    this.caches = caches
    this.dedup = dedup
    this.cteRelations = new Set(groupMode === 'cte' ? schema.groupLike.map(({ type, relation }) => `${type}#${relation}`) : [])
    this.index = groupMode === 'index' ? groups : undefined
    this.answerKeysWithoutRevision = planted.bugs.has('cache-no-revision')
    this.readKeysWithoutRevision = planted.bugs.has('read-cache-no-revision')
    this.cachesInexactAnswers = planted.bugs.has('cut-cached')
    this.flightsWithoutRevision = planted.bugs.has('dedup-across-revisions')
    this.waitsForAnyCheck = planted.bugs.has('dedup-any-check')
    this.usesInexactShares = planted.bugs.has('cut-shared')
    this.servesStaleIndex = planted.bugs.has('stale-index')
  }

  occupancy(): CacheOccupancy {
    return {
      answerEntries: this.answers.count,
      sharedReadEntries: this.sharedReads.count,
      sharedReadSubjects: this.sharedReads.items,
      sharedReadWeight: this.sharedReads.weight,
      answerEvictions: this.answers.evictions,
      sharedReadEvictions: this.sharedReads.evictions,
    }
  }

  async check(question: CheckQuestion, snapshot: Revision, { trace = false } = {}): Promise<CheckAnswer> {
    const { objectType, objectId, permission, subject } = question
    return withDeadline(this.deadlineMs, async (deadline) => {
      const walk = this.startWalk(objectType, permission, subject, snapshot, { reusesAnswers: !trace, deadline })
      const traced: TraceNode[] | undefined = trace ? [] : undefined
      const started = performance.now()
      const { allowed } = await this.evaluate(walk, objectType, permission, [objectId], rootOf(walk), 'any', traced)
      this.evaluation.record(performance.now() - started)
      return { allowed: allowed.has(objectId), trace: traced?.[0] }
    })
  }

  async allowedAmong(
    objectType: string,
    objectIds: readonly string[],
    permission: string,
    subject: SubjectRef,
    snapshot: Revision,
    deadline: AbortSignal,
  ): Promise<Set<string>> {
    const walk = this.startWalk(objectType, permission, subject, snapshot, { reusesAnswers: true, deadline })
    const { allowed } = await this.evaluate(walk, objectType, permission, objectIds, rootOf(walk), 'all', undefined)
    return allowed
  }

  private startWalk(
    objectType: string,
    permission: string,
    subject: SubjectRef,
    snapshot: Revision,
    { reusesAnswers, deadline }: { reusesAnswers: boolean; deadline: AbortSignal },
  ): Walk {
    refuseUnknownMember(this.schema, objectType, permission)
    this.checks += 1
    const revision = revisionPrefix(snapshot)
    return {
      check: this.checks,
      subject,
      subjectKey: formatSubject(subject),
      answerPrefix: this.answerKeysWithoutRevision ? '|' : revision,
      flightPrefix: this.flightsWithoutRevision ? '|' : revision,
      readPrefix: this.readKeysWithoutRevision ? '|' : revision,
      reusesAnswers,
      snapshot,
      gate: new Gate(queriesPerCheck),
      deadline,
      closures: new Map(),
    }
  }

  private async evaluate(
    walk: Walk,
    type: string,
    relation: string,
    ids: readonly string[],
    frame: Frame,
    need: Need,
    trace: TraceNode[] | undefined,
  ): Promise<Outcome> {
    this.checkpoint(walk, frame.signal)
    if (frame.depth > maxDepth) throw new KeymakerError('depth_exceeded', `the check went deeper than ${String(maxDepth)} steps`)
    const started = performance.now()
    const node: TraceNode | undefined = trace && {
      type,
      relation,
      objectIds: ids.toSorted(),
      allowed: [],
      direct: [],
      cached: [],
      joined: [],
      readCached: [],
      readJoined: [],
      index: undefined,
      cte: false,
      cut: [],
      children: [],
      ms: 0,
    }
    if (node) trace?.push(node)
    const outcome: Outcome = { allowed: new Set(), denied: new Map() }
    const open: Open[] = []
    for (const id of ids) {
      const asked = nodeKey(type, id, relation)
      const onPath = frame.ancestors.get(asked)
      const answerKey = questionKey(walk.answerPrefix, asked, walk.subjectKey)
      const cached = onPath === undefined && walk.reusesAnswers ? this.answers.get(answerKey) : undefined
      if (onPath !== undefined) {
        outcome.denied.set(id, onPath)
        node?.cut.push(id)
      } else if (cached === undefined) {
        open.push({ id, answerKey, flightKey: questionKey(walk.flightPrefix, asked, walk.subjectKey) })
      } else {
        this.stats.answerHits += 1
        node?.cached.push(id)
        if (cached) outcome.allowed.add(id)
        else outcome.denied.set(id, Infinity)
      }
    }
    if (open.length > 0 && !(need === 'any' && outcome.allowed.size > 0)) {
      const joinable: [Open, Flight<Shared>][] = []
      const mine: Open[] = []
      for (const asked of open) {
        const flight = this.dedup && walk.reusesAnswers ? this.answersInFlight.get(asked.flightKey) : undefined
        if (flight && (flight.owner < walk.check || this.waitsForAnyCheck)) {
          joinable.push([asked, flight])
        } else {
          if (flight) this.stats.joinsRefused += 1
          mine.push(asked)
        }
      }
      this.stats.joinedAnswers += joinable.length
      merge(
        outcome,
        joinable.length === 0
          ? await this.computeShared(walk, type, relation, mine, frame, need, node)
          : await this.computeAndJoin(walk, type, relation, mine, joinable, frame, need, node),
      )
    }
    if (node) {
      node.cut.sort()
      node.cached.sort()
      node.joined.sort()
      node.readCached.sort()
      node.readJoined.sort()
      node.allowed = [...outcome.allowed].sort()
      node.children.sort(traceOrder)
      node.ms = performance.now() - started
    }
    return outcome
  }

  private async computeShared(
    walk: Walk,
    type: string,
    relation: string,
    open: readonly Open[],
    frame: Frame,
    need: Need,
    node: TraceNode | undefined,
  ): Promise<Outcome> {
    if (open.length === 0) return { allowed: new Set(), denied: new Map() }
    const ids = open.map(({ id }) => id)
    if (!this.caches) return this.compute(walk, type, relation, ids, frame, need, node)
    const computeAndFill = async (share: (key: string, value: Shared) => void) => {
      if (this.planted.pause) await this.planted.pause('between-miss-and-fill', `${type}#${relation}:${ids.join(',')}`)
      const computed = await this.compute(walk, type, relation, ids, frame, need, node)
      for (const { id, answerKey, flightKey } of open) {
        const low = computed.denied.get(id)
        if (computed.allowed.has(id)) {
          this.answers.set(answerKey, true)
          share(flightKey, { allowed: true, exact: true })
        } else if (low !== undefined) {
          const exact = low >= frame.depth
          if (exact || this.cachesInexactAnswers) this.answers.set(answerKey, false)
          else this.stats.inexactRefused += 1
          share(flightKey, { allowed: false, exact })
        }
      }
      return computed
    }
    if (!this.dedup) return computeAndFill(() => undefined)
    return this.answersInFlight.run(
      open.map(({ flightKey }) => flightKey),
      walk.check,
      computeAndFill,
    )
  }

  private async compute(walk: Walk, type: string, relation: string, ids: string[], frame: Frame, need: Need, node: TraceNode | undefined): Promise<Outcome> {
    const here = { ...frame, chain: [...frame.chain, { relation, depth: frame.depth }] }
    const member = memberOf(this.schema, type, relation)
    return member.kind === 'relation'
      ? this.relation(walk, type, relation, ids, here, need, node)
      : this.rewrite(walk, type, member.rewrite, ids, here, need, node)
  }

  private async computeAndJoin(
    walk: Walk,
    type: string,
    relation: string,
    mine: readonly Open[],
    joinable: readonly [Open, Flight<Shared>][],
    frame: Frame,
    need: Need,
    node: TraceNode | undefined,
  ): Promise<Outcome> {
    const outcome: Outcome = { allowed: new Set(), denied: new Map() }
    const enough = Promise.withResolvers<undefined>()
    const done = new AbortController()
    const here = { ...frame, signal: AbortSignal.any([frame.signal, done.signal]) }
    const add = (from: Outcome) => {
      merge(outcome, from)
      if (need === 'any' && outcome.allowed.size > 0) enough.resolve(undefined)
    }
    const work = Promise.all([
      this.computeShared(walk, type, relation, mine, here, need, node).then(add),
      ...joinable.map(async ([asked, flight]) => {
        add(await this.join(walk, type, relation, asked, flight, here, need, node))
      }),
    ])
    void work.catch(() => undefined)
    try {
      await Promise.race([work, enough.promise])
      return outcome
    } finally {
      done.abort()
    }
  }

  private async join(
    walk: Walk,
    type: string,
    relation: string,
    asked: Open,
    flight: Flight<Shared>,
    frame: Frame,
    need: Need,
    node: TraceNode | undefined,
  ): Promise<Outcome> {
    const answer = await this.waitFor(walk, frame.signal, flight.done)
    if (answer && (answer.exact || this.usesInexactShares)) {
      node?.joined.push(asked.id)
      return answer.allowed ? { allowed: new Set([asked.id]), denied: new Map() } : { allowed: new Set(), denied: new Map([[asked.id, Infinity]]) }
    }
    if (answer) this.stats.inexactJoinsRedone += 1
    return this.computeShared(walk, type, relation, [asked], frame, need, node)
  }

  private async waitFor<T>(walk: Walk, signal: AbortSignal, work: Promise<T>): Promise<T> {
    this.checkpoint(walk, signal)
    const stopped = Promise.withResolvers<never>()
    const stop = () => {
      try {
        this.checkpoint(walk, signal)
      } catch (error) {
        stopped.reject(error)
      }
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await Promise.race([work, stopped.promise])
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  private async relation(walk: Walk, type: string, relation: string, ids: string[], here: Frame, need: Need, node: TraceNode | undefined): Promise<Outcome> {
    if (this.cteRelations.has(`${type}#${relation}`)) {
      const containing = await this.waitFor(walk, here.signal, this.closure(walk, type, relation))
      this.stats.cteAnswers += ids.length
      if (node) node.cte = true
      const allowed = new Set(ids.filter((id) => containing.has(id)))
      return { allowed, denied: new Map(ids.filter((id) => !allowed.has(id)).map((id) => [id, Infinity])) }
    }
    const indexed = this.index?.relation(type, relation)
    if (this.index && indexed) {
      const coverage = this.index.coverage(walk.snapshot)
      if (node) node.index = coverage
      if (coverage === 'covered' || (coverage === 'behind' && this.servesStaleIndex)) {
        this.stats.indexAnswers += ids.length
        const allowed = indexed.containing(ids, walk.subject, walk.snapshot)
        return { allowed, denied: new Map(ids.filter((id) => !allowed.has(id)).map((id) => [id, Infinity])) }
      }
      if (coverage === 'pruned') this.stats.walksBelowIndex += ids.length
      else this.stats.walksPastIndex += ids.length
    }
    const direct = new Set(await this.read(walk, here.signal, () => this.reads.holding(type, ids, relation, walk.subject, walk.snapshot)))
    if (node) node.direct = [...direct].sort()
    const rest = ids.filter((id) => !direct.has(id))
    if (rest.length === 0 || (need === 'any' && direct.size > 0)) return { allowed: direct, denied: new Map() }
    const usersets = await this.sharedRead(walk, here.signal, type, rest, relation, 'usersets', node)
    const fanned = await this.fanOutTo(walk, type, rest, usersets, here, need, node?.children)
    return { allowed: new Set([...direct, ...fanned.allowed]), denied: fanned.denied }
  }

  private async rewrite(
    walk: Walk,
    type: string,
    rewrite: Rewrite,
    ids: readonly string[],
    here: Frame,
    need: Need,
    node: TraceNode | undefined,
  ): Promise<Outcome> {
    switch (rewrite.kind) {
      case 'computed':
        return this.evaluate(walk, type, rewrite.name, ids, { ...here, depth: here.depth + 1 }, need, node?.children)
      case 'arrow': {
        const pointers = await this.sharedRead(walk, here.signal, type, ids, rewrite.tupleset, 'objects', node)
        const targets = pointers.map(({ objectId, subject }) => ({ objectId, subject: { ...subject, relation: rewrite.target } }))
        return this.fanOutTo(walk, type, ids, targets, here, need, node?.children)
      }
      case 'union': {
        const allowed = new Set<string>()
        const lows = new Map<string, number>()
        const undecided = new Set<string>()
        for (const child of rewrite.children) {
          const rest = ids.filter((id) => !allowed.has(id))
          if (rest.length === 0) break
          if (need === 'any' && allowed.size > 0) return { allowed, denied: new Map() }
          const outcome = await this.rewrite(walk, type, child, rest, here, need, node)
          for (const id of rest) {
            const low = outcome.denied.get(id)
            if (outcome.allowed.has(id)) allowed.add(id)
            else if (low === undefined) undecided.add(id)
            else lows.set(id, Math.min(lows.get(id) ?? Infinity, low))
          }
        }
        return { allowed, denied: new Map([...lows].filter(([id]) => !allowed.has(id) && !undecided.has(id))) }
      }
      case 'intersection': {
        let remaining: readonly string[] = ids
        const denied = new Map<string, number>()
        for (const [index, child] of rewrite.children.entries()) {
          if (remaining.length === 0) break
          const last = index === rewrite.children.length - 1
          const outcome = await this.rewrite(walk, type, child, remaining, here, last ? need : 'all', node)
          for (const [id, low] of outcome.denied) denied.set(id, low)
          remaining = remaining.filter((id) => outcome.allowed.has(id))
        }
        return { allowed: new Set(remaining), denied }
      }
      case 'exclusion': {
        const base = await this.rewrite(walk, type, rewrite.base, ids, here, 'all', node)
        const denied = new Map(base.denied)
        if (base.allowed.size === 0) return { allowed: base.allowed, denied }
        const subtracted = await this.rewrite(walk, type, rewrite.subtracted, [...base.allowed], here, 'all', node)
        for (const id of subtracted.allowed) denied.set(id, Infinity)
        return { allowed: new Set([...base.allowed].filter((id) => !subtracted.allowed.has(id))), denied }
      }
    }
  }

  private async fanOutTo(
    walk: Walk,
    type: string,
    parents: readonly string[],
    held: readonly HeldSubject[],
    here: Frame,
    need: Need,
    trace: TraceNode[] | undefined,
  ): Promise<Outcome> {
    const byParent = Map.groupBy(held, ({ objectId }) => objectId)
    const outcome: Outcome = { allowed: new Set(), denied: new Map() }
    for (const parent of parents) if (!byParent.has(parent)) outcome.denied.set(parent, Infinity)
    const settled = await settle([...byParent], need, here.signal, ([objectId, subjects], signal) =>
      this.anyAllowed(
        walk,
        subjects.map(({ subject }) => subject),
        fanOut(here, type, objectId, signal),
        trace,
      ),
    )
    for (const [[objectId], { found, low }] of settled) {
      if (found) outcome.allowed.add(objectId)
      else outcome.denied.set(objectId, low)
    }
    return outcome
  }

  private async anyAllowed(walk: Walk, targets: readonly SubjectRef[], frame: Frame, trace: TraceNode[] | undefined): Promise<Branch> {
    const groups = new Map<string, { type: string; relation: string; ids: string[] }>()
    for (const { type, id, relation } of targets) {
      const group = groups.get(`${type}#${relation}`)
      if (group) group.ids.push(id)
      else groups.set(`${type}#${relation}`, { type, relation, ids: [id] })
    }
    let low = Infinity
    for (const { type, relation, ids } of groups.values()) {
      const outcome = await this.evaluate(walk, type, relation, ids, frame, 'any', trace)
      if (outcome.allowed.size > 0) return { found: true, low: Infinity }
      for (const deniedLow of outcome.denied.values()) low = Math.min(low, deniedLow)
    }
    return { found: false, low }
  }

  private async sharedRead(
    walk: Walk,
    signal: AbortSignal,
    type: string,
    ids: readonly string[],
    relation: string,
    kind: 'usersets' | 'objects',
    node: TraceNode | undefined,
  ): Promise<HeldSubject[]> {
    if (!this.caches) return this.read(walk, signal, () => this.reads.subjects(type, ids, relation, walk.snapshot, kind))
    const found: HeldSubject[] = []
    const joining: [Unread, Flight<HeldSubject[]>][] = []
    const missing: Unread[] = []
    for (const id of ids) {
      const key = readKey(walk.readPrefix, type, id, relation, kind)
      const cached = this.sharedReads.get(key)
      const flight = cached === undefined && this.dedup ? this.readsInFlight.get(key) : undefined
      if (cached !== undefined) {
        this.stats.readHits += 1
        node?.readCached.push(id)
        found.push(...cached)
      } else if (flight) {
        this.stats.joinedReads += 1
        node?.readJoined.push(id)
        joining.push([{ id, key }, flight])
      } else {
        missing.push({ id, key })
      }
    }
    const lists = await Promise.all([
      this.readAndShare(walk, signal, type, missing, relation, kind),
      ...joining.map(
        async ([unread, flight]) => (await this.waitFor(walk, signal, flight.done)) ?? this.readAndShare(walk, signal, type, [unread], relation, kind),
      ),
    ])
    return [...found, ...lists.flat()]
  }

  private async readAndShare(
    walk: Walk,
    signal: AbortSignal,
    type: string,
    unread: readonly Unread[],
    relation: string,
    kind: 'usersets' | 'objects',
  ): Promise<HeldSubject[]> {
    if (unread.length === 0) return []
    const ids = unread.map(({ id }) => id)
    const readAndFill = async (share: (key: string, value: HeldSubject[]) => void) => {
      const rows = await this.read(walk, signal, () => this.reads.subjects(type, ids, relation, walk.snapshot, kind))
      const byObject = Map.groupBy(rows, ({ objectId }) => objectId)
      for (const { id, key } of unread) {
        const held = byObject.get(id) ?? []
        if (held.length <= longestCachedList) this.sharedReads.set(key, held)
        share(key, held)
      }
      return rows
    }
    if (!this.dedup) return readAndFill(() => undefined)
    return this.readsInFlight.run(
      unread.map(({ key }) => key),
      walk.check,
      readAndFill,
    )
  }

  private closure(walk: Walk, type: string, relation: string): Promise<ReadonlySet<string>> {
    const key = `${type}#${relation}`
    const known = walk.closures.get(key)
    if (known) return known
    const read = this.read(walk, walk.deadline, () => this.reads.containing(type, relation, walk.subject, walk.snapshot)).then((ids) => new Set(ids))
    read.catch(() => undefined)
    walk.closures.set(key, read)
    return read
  }

  private async read<T>(walk: Walk, signal: AbortSignal, query: () => Promise<T>): Promise<T> {
    const running = walk.gate.run(() => {
      this.checkpoint(walk, signal)
      return query()
    })
    running.catch(() => undefined)
    return this.waitFor(walk, walk.deadline, running)
  }

  private checkpoint(walk: Walk, signal: AbortSignal): void {
    if (walk.deadline.aborted) throw new KeymakerError('deadline_exceeded', `the check ran past its ${String(this.deadlineMs)} ms deadline`)
    signal.throwIfAborted()
  }
}
