import { checkDeadlineMs, maxDepth } from '../check/checker.ts'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import type { Member, Rewrite, Schema } from '../schema/schema.ts'
import type { CheckReads, HeldSubject } from '../store/check-reads.ts'
import type { Revision } from '../store/tuples.ts'

export type ExpandNode =
  | { kind: 'union' | 'intersection'; children: ExpandNode[] }
  | { kind: 'exclusion'; base: ExpandNode; subtracted: ExpandNode }
  | { kind: 'relation'; object: string; relation: string; subjects: string[]; usersets: ExpandNode[] }
  | { kind: 'permission'; object: string; permission: string; rewrite: ExpandNode }
  | { kind: 'arrow'; tupleset: string; target: string; through: ExpandNode[] }
  | { kind: 'cycle' | 'truncated'; object: string; relation: string }

export interface Expansion {
  tree: ExpandNode
  truncated: boolean
}

export const maxExpandNodes = 1000

interface Run {
  snapshot: Revision
  deadline: AbortSignal
  nodes: number
  truncated: boolean
  shared: Map<string, ExpandNode>
}

function bySubject(a: HeldSubject, b: HeldSubject): number {
  const atom = ({ subject }: HeldSubject) => `${subject.type}:${subject.id}#${subject.relation}`
  const [left, right] = [atom(a), atom(b)]
  return left < right ? -1 : left > right ? 1 : 0
}

export class Expander {
  private readonly reusesCuts: boolean

  constructor(
    private readonly schema: Schema,
    private readonly reads: CheckReads,
    planted: Planted,
    private readonly deadlineMs = checkDeadlineMs,
  ) {
    this.reusesCuts = planted.bugs.has('expand-reuses-cut')
  }

  async expand(objectType: string, objectId: string, permission: string, snapshot: Revision): Promise<Expansion> {
    if (!this.schema.types.get(objectType)?.members.has(permission)) {
      throw new KeymakerError('invalid_argument', `type '${objectType}' has no relation or permission '${permission}'`)
    }
    const run: Run = { snapshot, deadline: AbortSignal.timeout(this.deadlineMs), nodes: 0, truncated: false, shared: new Map() }
    const tree = await this.member(run, objectType, objectId, permission, new Set())
    return { tree, truncated: run.truncated }
  }

  private async member(run: Run, type: string, id: string, name: string, path: ReadonlySet<string>): Promise<ExpandNode> {
    const object = `${type}:${id}`
    const key = `${object}#${name}`
    if (path.has(key)) return { kind: 'cycle', object, relation: name }
    const shared = run.shared.get(key)
    if (shared) return shared
    if (path.size > maxDepth) throw new KeymakerError('depth_exceeded', `the expansion went deeper than ${String(maxDepth)} steps`)
    if (run.deadline.aborted) throw new KeymakerError('deadline_exceeded', `the expansion ran past its ${String(this.deadlineMs)} ms deadline`)
    if (run.nodes >= maxExpandNodes) {
      run.truncated = true
      return { kind: 'truncated', object, relation: name }
    }
    run.nodes += 1
    const inside = new Set([...path, key])
    const member = this.memberOf(type, name)
    const node: ExpandNode =
      member.kind === 'relation'
        ? await this.relation(run, type, id, name, inside)
        : { kind: 'permission', object, permission: name, rewrite: await this.rewrite(run, type, id, member.rewrite, inside) }
    if (this.reusesCuts) run.shared.set(key, node)
    return node
  }

  private async relation(run: Run, type: string, id: string, relation: string, inside: ReadonlySet<string>): Promise<ExpandNode> {
    const [plain, usersets] = await Promise.all([
      this.reads.subjects(type, [id], relation, run.snapshot, 'objects'),
      this.reads.subjects(type, [id], relation, run.snapshot, 'usersets'),
    ])
    const expanded: ExpandNode[] = []
    for (const { subject } of usersets.toSorted(bySubject)) expanded.push(await this.member(run, subject.type, subject.id, subject.relation, inside))
    const subjects = plain.map(({ subject }) => `${subject.type}:${subject.id}`).sort()
    return { kind: 'relation', object: `${type}:${id}`, relation, subjects, usersets: expanded }
  }

  private async rewrite(run: Run, type: string, id: string, rewrite: Rewrite, inside: ReadonlySet<string>): Promise<ExpandNode> {
    switch (rewrite.kind) {
      case 'computed':
        return this.member(run, type, id, rewrite.name, inside)
      case 'arrow': {
        const pointed = await this.reads.subjects(type, [id], rewrite.tupleset, run.snapshot, 'objects')
        const through: ExpandNode[] = []
        for (const { subject } of pointed.toSorted(bySubject)) through.push(await this.member(run, subject.type, subject.id, rewrite.target, inside))
        return { kind: 'arrow', tupleset: rewrite.tupleset, target: rewrite.target, through }
      }
      case 'union':
      case 'intersection': {
        const children: ExpandNode[] = []
        for (const child of rewrite.children) children.push(await this.rewrite(run, type, id, child, inside))
        return { kind: rewrite.kind, children }
      }
      case 'exclusion':
        return {
          kind: 'exclusion',
          base: await this.rewrite(run, type, id, rewrite.base, inside),
          subtracted: await this.rewrite(run, type, id, rewrite.subtracted, inside),
        }
    }
  }

  private memberOf(type: string, name: string): Member {
    const member = this.schema.types.get(type)?.members.get(name)
    if (!member) throw new Error(`the schema has no ${type}#${name}, which a stored tuple reaches`)
    return member
  }
}
