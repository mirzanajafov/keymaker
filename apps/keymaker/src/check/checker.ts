import { KeymakerError } from '../errors.ts'
import type { Member, Rewrite, Schema } from '../schema/schema.ts'
import type { CheckReads, HeldSubject } from '../store/check-reads.ts'
import type { Revision, SubjectRef } from '../store/tuples.ts'
import { Gate } from './gate.ts'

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
  cut: string[]
  children: TraceNode[]
  ms: number
}

export interface CheckAnswer {
  allowed: boolean
  trace: TraceNode | undefined
}

type Need = 'any' | 'all'

interface Walk {
  subject: SubjectRef
  snapshot: Revision
  gate: Gate
  deadline: AbortSignal
}

interface Frame {
  ancestors: ReadonlySet<string>
  chain: readonly string[]
  depth: number
  signal: AbortSignal
}

export const checkDeadlineMs = 5000
const maxDepth = 64
const readsInFlight = 8

function nodeKey(type: string, id: string, relation: string): string {
  return `${type}:${id}#${relation}`
}

function fanOut(here: Frame, type: string, objectId: string, signal: AbortSignal): Frame {
  return {
    ancestors: new Set([...here.ancestors, ...here.chain.map((relation) => nodeKey(type, objectId, relation))]),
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

async function settle<T>(items: readonly T[], need: Need, signal: AbortSignal, work: (item: T, signal: AbortSignal) => Promise<boolean>): Promise<T[]> {
  const siblings = new AbortController()
  const branchSignal = AbortSignal.any([signal, siblings.signal])
  const found: T[] = []
  const firstFound = Promise.withResolvers<undefined>()
  const branches = Promise.all(
    items.map(async (item) => {
      if (!(await work(item, branchSignal))) return
      found.push(item)
      if (need === 'any') firstFound.resolve(undefined)
    }),
  )
  void branches.catch(() => undefined)
  try {
    await Promise.race([branches, firstFound.promise])
    return found
  } finally {
    siblings.abort()
  }
}

export class Checker {
  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    private readonly deadlineMs = checkDeadlineMs,
  ) {}

  async check(question: CheckQuestion, snapshot: Revision, { trace = false } = {}): Promise<CheckAnswer> {
    const { objectType, objectId, permission, subject } = question
    if (!this.schema.types.get(objectType)?.members.has(permission)) {
      throw new KeymakerError('invalid_argument', `type '${objectType}' has no relation or permission '${permission}'`)
    }
    const deadline = AbortSignal.timeout(this.deadlineMs)
    const walk = { subject, snapshot, gate: new Gate(readsInFlight), deadline }
    const traced: TraceNode[] | undefined = trace ? [] : undefined
    const root = { ancestors: new Set<string>(), chain: [], depth: 0, signal: deadline }
    const allowed = await this.evaluate(walk, objectType, permission, [objectId], root, 'any', traced)
    return { allowed: allowed.has(objectId), trace: traced?.[0] }
  }

  private async evaluate(
    walk: Walk,
    type: string,
    relation: string,
    ids: readonly string[],
    frame: Frame,
    need: Need,
    trace: TraceNode[] | undefined,
  ): Promise<Set<string>> {
    this.checkpoint(walk, frame.signal)
    if (frame.depth > maxDepth) throw new KeymakerError('depth_exceeded', `the check went deeper than ${String(maxDepth)} steps`)
    const started = performance.now()
    const node: TraceNode | undefined = trace && { type, relation, objectIds: ids.toSorted(), allowed: [], direct: [], cut: [], children: [], ms: 0 }
    if (node) trace?.push(node)
    const cut = new Set(ids.filter((id) => frame.ancestors.has(nodeKey(type, id, relation))))
    const open = ids.filter((id) => !cut.has(id))
    const here = { ...frame, chain: [...frame.chain, relation] }
    const member = this.member(type, relation)
    let allowed = new Set<string>()
    if (open.length > 0) {
      allowed =
        member.kind === 'relation'
          ? await this.relation(walk, type, relation, open, here, need, node)
          : await this.rewrite(walk, type, member.rewrite, open, here, need, node?.children)
    }
    if (node) {
      node.cut = [...cut].sort()
      node.allowed = [...allowed].sort()
      node.children.sort(traceOrder)
      node.ms = performance.now() - started
    }
    return allowed
  }

  private async relation(
    walk: Walk,
    type: string,
    relation: string,
    ids: string[],
    here: Frame,
    need: Need,
    node: TraceNode | undefined,
  ): Promise<Set<string>> {
    const allowed = new Set(await this.read(walk, here.signal, () => this.reads.holding(type, ids, relation, walk.subject, walk.snapshot)))
    if (node) node.direct = [...allowed].sort()
    const rest = ids.filter((id) => !allowed.has(id))
    if (rest.length === 0 || (need === 'any' && allowed.size > 0)) return allowed
    const usersets = await this.read(walk, here.signal, () => this.reads.subjects(type, rest, relation, walk.snapshot, 'usersets'))
    for (const objectId of await this.fanOutTo(walk, type, usersets, here, need, node?.children)) allowed.add(objectId)
    return allowed
  }

  private async rewrite(
    walk: Walk,
    type: string,
    rewrite: Rewrite,
    ids: readonly string[],
    here: Frame,
    need: Need,
    trace: TraceNode[] | undefined,
  ): Promise<Set<string>> {
    switch (rewrite.kind) {
      case 'computed':
        return this.evaluate(walk, type, rewrite.name, ids, { ...here, depth: here.depth + 1 }, need, trace)
      case 'arrow': {
        const pointers = await this.read(walk, here.signal, () => this.reads.subjects(type, ids, rewrite.tupleset, walk.snapshot, 'objects'))
        const targets = pointers.map(({ objectId, subject }) => ({ objectId, subject: { ...subject, relation: rewrite.target } }))
        return new Set(await this.fanOutTo(walk, type, targets, here, need, trace))
      }
      case 'union': {
        const allowed = new Set<string>()
        for (const child of rewrite.children) {
          const rest = ids.filter((id) => !allowed.has(id))
          if (rest.length === 0 || (need === 'any' && allowed.size > 0)) break
          for (const id of await this.rewrite(walk, type, child, rest, here, need, trace)) allowed.add(id)
        }
        return allowed
      }
      case 'intersection': {
        let remaining = new Set(ids)
        for (const [index, child] of rewrite.children.entries()) {
          if (remaining.size === 0) break
          const last = index === rewrite.children.length - 1
          remaining = await this.rewrite(walk, type, child, [...remaining], here, last ? need : 'all', trace)
        }
        return remaining
      }
      case 'exclusion': {
        const base = await this.rewrite(walk, type, rewrite.base, ids, here, 'all', trace)
        if (base.size === 0) return base
        const subtracted = await this.rewrite(walk, type, rewrite.subtracted, [...base], here, 'all', trace)
        return new Set([...base].filter((id) => !subtracted.has(id)))
      }
    }
  }

  private async fanOutTo(walk: Walk, type: string, held: readonly HeldSubject[], here: Frame, need: Need, trace: TraceNode[] | undefined): Promise<string[]> {
    const byParent = [...Map.groupBy(held, ({ objectId }) => objectId)]
    const reached = await settle(byParent, need, here.signal, ([objectId, subjects], signal) =>
      this.anyAllowed(
        walk,
        subjects.map(({ subject }) => subject),
        fanOut(here, type, objectId, signal),
        trace,
      ),
    )
    return reached.map(([objectId]) => objectId)
  }

  private async anyAllowed(walk: Walk, targets: readonly SubjectRef[], frame: Frame, trace: TraceNode[] | undefined): Promise<boolean> {
    const groups = new Map<string, { type: string; relation: string; ids: string[] }>()
    for (const { type, id, relation } of targets) {
      const group = groups.get(`${type}#${relation}`)
      if (group) group.ids.push(id)
      else groups.set(`${type}#${relation}`, { type, relation, ids: [id] })
    }
    for (const { type, relation, ids } of groups.values()) {
      if ((await this.evaluate(walk, type, relation, ids, frame, 'any', trace)).size > 0) return true
    }
    return false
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
