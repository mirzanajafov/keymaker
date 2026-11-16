import { KeymakerError } from '../errors.ts'
import type { Member, Rewrite, Schema } from '../schema/schema.ts'
import type { CheckReads } from '../store/check-reads.ts'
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

interface Walk {
  subject: SubjectRef
  snapshot: Revision
  gate: Gate
  signal: AbortSignal
}

interface Frame {
  ancestors: ReadonlySet<string>
  chain: readonly string[]
  depth: number
}

const maxDepth = 64
const readsInFlight = 8

function nodeKey(type: string, id: string, relation: string): string {
  return `${type}:${id}#${relation}`
}

function fanOut(here: Frame, type: string, objectId: string): Frame {
  return {
    ancestors: new Set([...here.ancestors, ...here.chain.map((relation) => nodeKey(type, objectId, relation))]),
    chain: [],
    depth: here.depth + 1,
  }
}

export class Checker {
  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    private readonly deadlineMs = 5000,
  ) {}

  async check(question: CheckQuestion, snapshot: Revision, { trace = false } = {}): Promise<CheckAnswer> {
    const { objectType, objectId, permission, subject } = question
    if (!this.schema.types.get(objectType)?.members.has(permission)) {
      throw new KeymakerError('invalid_argument', `type '${objectType}' has no relation or permission '${permission}'`)
    }
    const walk = { subject, snapshot, gate: new Gate(readsInFlight), signal: AbortSignal.timeout(this.deadlineMs) }
    const traced: TraceNode[] | undefined = trace ? [] : undefined
    const allowed = await this.evaluate(walk, objectType, permission, [objectId], { ancestors: new Set(), chain: [], depth: 0 }, traced)
    return { allowed: allowed.has(objectId), trace: traced?.[0] }
  }

  private async evaluate(
    walk: Walk,
    type: string,
    relation: string,
    ids: readonly string[],
    frame: Frame,
    trace: TraceNode[] | undefined,
  ): Promise<Set<string>> {
    this.refuseIfLate(walk)
    if (frame.depth > maxDepth) throw new KeymakerError('depth_exceeded', `the check went deeper than ${String(maxDepth)} steps`)
    const started = performance.now()
    const node: TraceNode | undefined = trace && { type, relation, objectIds: [...ids], allowed: [], direct: [], cut: [], children: [], ms: 0 }
    if (node) trace?.push(node)
    const cut = new Set(ids.filter((id) => frame.ancestors.has(nodeKey(type, id, relation))))
    const open = ids.filter((id) => !cut.has(id))
    const here = { ancestors: frame.ancestors, chain: [...frame.chain, relation], depth: frame.depth }
    const member = this.member(type, relation)
    let allowed = new Set<string>()
    if (open.length > 0) {
      allowed =
        member.kind === 'relation'
          ? await this.relation(walk, type, relation, open, here, node)
          : await this.rewrite(walk, type, member.rewrite, open, here, node?.children)
    }
    if (node) {
      node.cut = [...cut]
      node.allowed = [...allowed]
      node.ms = performance.now() - started
    }
    return allowed
  }

  private async relation(walk: Walk, type: string, relation: string, ids: string[], here: Frame, node: TraceNode | undefined): Promise<Set<string>> {
    const allowed = new Set(await this.read(walk, () => this.reads.holding(type, ids, relation, walk.subject, walk.snapshot)))
    if (node) node.direct = [...allowed]
    const rest = ids.filter((id) => !allowed.has(id))
    if (rest.length === 0) return allowed
    const usersets = await this.read(walk, () => this.reads.usersets(type, rest, relation, walk.snapshot))
    const reached = await Promise.all(
      [...Map.groupBy(usersets, ({ objectId }) => objectId)].map(async ([objectId, sets]) => {
        const found = await this.anyAllowed(
          walk,
          sets.map(({ subject }) => subject),
          fanOut(here, type, objectId),
          node?.children,
        )
        return found ? objectId : undefined
      }),
    )
    for (const objectId of reached) if (objectId !== undefined) allowed.add(objectId)
    return allowed
  }

  private async rewrite(walk: Walk, type: string, rewrite: Rewrite, ids: readonly string[], here: Frame, trace: TraceNode[] | undefined): Promise<Set<string>> {
    switch (rewrite.kind) {
      case 'computed':
        return this.evaluate(walk, type, rewrite.name, ids, { ...here, depth: here.depth + 1 }, trace)
      case 'arrow':
        return this.arrow(walk, type, rewrite.tupleset, rewrite.target, ids, here, trace)
      case 'union': {
        const allowed = new Set<string>()
        for (const child of rewrite.children) {
          const rest = ids.filter((id) => !allowed.has(id))
          if (rest.length === 0) break
          for (const id of await this.rewrite(walk, type, child, rest, here, trace)) allowed.add(id)
        }
        return allowed
      }
      case 'intersection': {
        let remaining = new Set(ids)
        for (const child of rewrite.children) {
          if (remaining.size === 0) break
          remaining = await this.rewrite(walk, type, child, [...remaining], here, trace)
        }
        return remaining
      }
      case 'exclusion': {
        const base = await this.rewrite(walk, type, rewrite.base, ids, here, trace)
        if (base.size === 0) return base
        const subtracted = await this.rewrite(walk, type, rewrite.subtracted, [...base], here, trace)
        return new Set([...base].filter((id) => !subtracted.has(id)))
      }
    }
  }

  private async arrow(
    walk: Walk,
    type: string,
    tupleset: string,
    target: string,
    ids: readonly string[],
    here: Frame,
    trace: TraceNode[] | undefined,
  ): Promise<Set<string>> {
    const pointers = await this.read(walk, () => this.reads.pointers(type, ids, tupleset, walk.snapshot))
    const reached = await Promise.all(
      [...Map.groupBy(pointers, ({ objectId }) => objectId)].map(async ([objectId, targets]) => {
        const found = await this.anyAllowed(
          walk,
          targets.map(({ type: targetType, id }) => ({ type: targetType, id, relation: target })),
          fanOut(here, type, objectId),
          trace,
        )
        return found ? objectId : undefined
      }),
    )
    return new Set(reached.filter((objectId) => objectId !== undefined))
  }

  private async anyAllowed(walk: Walk, targets: readonly SubjectRef[], frame: Frame, trace: TraceNode[] | undefined): Promise<boolean> {
    const groups = new Map<string, { type: string; relation: string; ids: string[] }>()
    for (const { type, id, relation } of targets) {
      const group = groups.get(`${type}#${relation}`)
      if (group) group.ids.push(id)
      else groups.set(`${type}#${relation}`, { type, relation, ids: [id] })
    }
    for (const { type, relation, ids } of groups.values()) {
      if ((await this.evaluate(walk, type, relation, ids, frame, trace)).size > 0) return true
    }
    return false
  }

  private async read<T>(walk: Walk, query: () => Promise<T>): Promise<T> {
    return walk.gate.run(() => {
      this.refuseIfLate(walk)
      return query()
    })
  }

  private refuseIfLate(walk: Walk): void {
    if (walk.signal.aborted) throw new KeymakerError('deadline_exceeded', `the check ran past its ${String(this.deadlineMs)} ms deadline`)
  }

  private member(type: string, relation: string): Member {
    const member = this.schema.types.get(type)?.members.get(relation)
    if (!member) throw new Error(`the schema has no ${type}#${relation}, which a stored tuple reaches`)
    return member
  }
}
