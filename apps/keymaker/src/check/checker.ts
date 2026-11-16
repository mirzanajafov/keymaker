import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { Member, Rewrite, Schema } from '../schema/schema.ts'
import type { CheckReads, HeldSubject } from '../store/check-reads.ts'
import type { Revision, SubjectRef } from '../store/tuples.ts'
import { Gate } from './gate.ts'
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
  readCached: string[]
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
}

type Need = 'any' | 'all'

interface Walk {
  subject: SubjectRef
  subjectKey: string
  answerPrefix: string
  readPrefix: string
  readsAnswers: boolean
  snapshot: Revision
  gate: Gate
  deadline: AbortSignal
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

export const checkDeadlineMs = 5000
const maxDepth = 64
const readsInFlight = 8
const cachedAnswers = 100_000
const cachedSubjects = 200_000
const longestCachedList = 1000

function nodeKey(type: string, id: string, relation: string): string {
  return `${type}:${id}#${relation}`
}

function fanOut(here: Frame, type: string, objectId: string, signal: AbortSignal): Frame {
  return {
    ancestors: new Map([...here.ancestors, ...here.chain.map(({ relation, depth }) => [nodeKey(type, objectId, relation), depth] as const)]),
    chain: [],
    depth: here.depth + 1,
    signal,
  }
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
  readonly stats: CacheStats = { answerHits: 0, readHits: 0, inexactRefused: 0 }
  private readonly answers = new Lru<boolean>(cachedAnswers)
  private readonly sharedReads = new Lru<HeldSubject[]>(cachedSubjects, (held) => Math.max(1, held.length))
  private readonly answerKeysWithoutRevision: boolean
  private readonly readKeysWithoutRevision: boolean
  private readonly cachesInexactAnswers: boolean

  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    planted: Planted,
    private readonly deadlineMs = checkDeadlineMs,
  ) {
    this.answerKeysWithoutRevision = planted.bugs.has('cache-no-revision')
    this.readKeysWithoutRevision = planted.bugs.has('read-cache-no-revision')
    this.cachesInexactAnswers = planted.bugs.has('cut-cached')
  }

  async check(question: CheckQuestion, snapshot: Revision, { trace = false } = {}): Promise<CheckAnswer> {
    const { objectType, objectId, permission, subject } = question
    if (!this.schema.types.get(objectType)?.members.has(permission)) {
      throw new KeymakerError('invalid_argument', `type '${objectType}' has no relation or permission '${permission}'`)
    }
    const deadline = AbortSignal.timeout(this.deadlineMs)
    const subjectKey = subject.relation === '' ? `${subject.type}:${subject.id}` : nodeKey(subject.type, subject.id, subject.relation)
    const walk = {
      subject,
      subjectKey,
      answerPrefix: this.answerKeysWithoutRevision ? '|' : `${String(snapshot)}|`,
      readPrefix: this.readKeysWithoutRevision ? '|' : `${String(snapshot)}|`,
      readsAnswers: !trace,
      snapshot,
      gate: new Gate(readsInFlight),
      deadline,
    }
    const traced: TraceNode[] | undefined = trace ? [] : undefined
    const root = { ancestors: new Map<string, number>(), chain: [], depth: 0, signal: deadline }
    const { allowed } = await this.evaluate(walk, objectType, permission, [objectId], root, 'any', traced)
    return { allowed: allowed.has(objectId), trace: traced?.[0] }
  }

  private answerKey(walk: Walk, type: string, id: string, relation: string): string {
    return `${walk.answerPrefix}${nodeKey(type, id, relation)}@${walk.subjectKey}`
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
      readCached: [],
      cut: [],
      children: [],
      ms: 0,
    }
    if (node) trace?.push(node)
    const outcome: Outcome = { allowed: new Set(), denied: new Map() }
    const open: string[] = []
    const keys = new Map<string, string>()
    for (const id of ids) {
      const onPath = frame.ancestors.get(nodeKey(type, id, relation))
      const key = this.answerKey(walk, type, id, relation)
      const cached = onPath === undefined && walk.readsAnswers ? this.answers.get(key) : undefined
      if (onPath !== undefined) {
        outcome.denied.set(id, onPath)
        node?.cut.push(id)
      } else if (cached === undefined) {
        open.push(id)
        keys.set(id, key)
      } else {
        this.stats.answerHits += 1
        node?.cached.push(id)
        if (cached) outcome.allowed.add(id)
        else outcome.denied.set(id, Infinity)
      }
    }
    if (open.length > 0 && !(need === 'any' && outcome.allowed.size > 0)) {
      const here = { ...frame, chain: [...frame.chain, { relation, depth: frame.depth }] }
      const member = this.member(type, relation)
      const computed =
        member.kind === 'relation'
          ? await this.relation(walk, type, relation, open, here, need, node)
          : await this.rewrite(walk, type, member.rewrite, open, here, need, node)
      for (const id of computed.allowed) {
        outcome.allowed.add(id)
        this.answers.set(keys.get(id) ?? this.answerKey(walk, type, id, relation), true)
      }
      for (const [id, low] of computed.denied) {
        outcome.denied.set(id, low)
        if (low >= frame.depth || this.cachesInexactAnswers) this.answers.set(keys.get(id) ?? this.answerKey(walk, type, id, relation), false)
        else this.stats.inexactRefused += 1
      }
    }
    if (node) {
      node.cut.sort()
      node.cached.sort()
      node.readCached.sort()
      node.allowed = [...outcome.allowed].sort()
      node.children.sort(traceOrder)
      node.ms = performance.now() - started
    }
    return outcome
  }

  private async relation(walk: Walk, type: string, relation: string, ids: string[], here: Frame, need: Need, node: TraceNode | undefined): Promise<Outcome> {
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
    const key = (id: string) => `${walk.readPrefix}${nodeKey(type, id, relation)}|${kind}`
    const found: HeldSubject[] = []
    const missing: string[] = []
    for (const id of ids) {
      const cached = this.sharedReads.get(key(id))
      if (cached === undefined) {
        missing.push(id)
        continue
      }
      this.stats.readHits += 1
      node?.readCached.push(id)
      found.push(...cached)
    }
    if (missing.length === 0) return found
    const rows = await this.read(walk, signal, () => this.reads.subjects(type, missing, relation, walk.snapshot, kind))
    const byObject = Map.groupBy(rows, ({ objectId }) => objectId)
    for (const id of missing) {
      const held = byObject.get(id) ?? []
      if (held.length <= longestCachedList) this.sharedReads.set(key(id), held)
    }
    return [...found, ...rows]
  }

  private async read<T>(walk: Walk, signal: AbortSignal, query: () => Promise<T>): Promise<T> {
    return walk.gate.run(() => {
      this.checkpoint(walk, signal)
      return query()
    })
  }

  private checkpoint(walk: Walk, signal: AbortSignal): void {
    if (walk.deadline.aborted) throw new KeymakerError('deadline_exceeded', `the check ran past its ${String(this.deadlineMs)} ms deadline`)
    signal.throwIfAborted()
  }

  private member(type: string, relation: string): Member {
    const member = this.schema.types.get(type)?.members.get(relation)
    if (!member) throw new Error(`the schema has no ${type}#${relation}, which a stored tuple reaches`)
    return member
  }
}
