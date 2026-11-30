import { checkDeadlineMs, maxDepth } from '../check/checker.ts'
import { withDeadline } from '../check/deadline.ts'
import { KeymakerError } from '../errors.ts'
import type { Planted } from '../planted/planted.ts'
import { memberOf, refuseUnknownMember } from '../schema/members.ts'
import type { Rewrite, Schema } from '../schema/schema.ts'
import type { CheckReads } from '../store/check-reads.ts'
import { formatSubject, type Revision, type SubjectRef } from '../store/tuples.ts'

export type ExpandNode =
  | { kind: 'union' | 'intersection'; children: ExpandNode[] }
  | { kind: 'exclusion'; base: ExpandNode; subtracted: ExpandNode }
  | { kind: 'relation'; object: string; relation: string; subjects: string[]; usersets: ExpandNode[]; truncated?: true }
  | { kind: 'permission'; object: string; permission: string; rewrite: ExpandNode }
  | { kind: 'arrow'; tupleset: string; target: string; through: ExpandNode[]; truncated?: true }
  | { kind: 'cycle' | 'truncated'; object: string; relation: string }

export interface Expansion {
  tree: ExpandNode
  truncated: boolean
}

export const maxExpandNodes = 1000

interface Read {
  subjects: SubjectRef[]
  complete: boolean
}

interface Run {
  snapshot: Revision
  deadline: AbortSignal
  left: number
  truncated: boolean
  shared: Map<string, ExpandNode>
  reads: Map<string, Promise<Read>>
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
    refuseUnknownMember(this.schema, objectType, permission)
    return withDeadline(this.deadlineMs, async (deadline) => {
      const run: Run = { snapshot, deadline, left: maxExpandNodes, truncated: false, shared: new Map(), reads: new Map() }
      const tree = await this.member(run, objectType, objectId, permission, new Set())
      return { tree, truncated: run.truncated }
    })
  }

  private async member(run: Run, type: string, id: string, name: string, path: ReadonlySet<string>): Promise<ExpandNode> {
    const object = `${type}:${id}`
    const key = `${object}#${name}`
    const exhausted = run.left <= 0
    run.left -= 1
    if (exhausted) {
      run.truncated = true
      return { kind: 'truncated', object, relation: name }
    }
    if (path.has(key)) return { kind: 'cycle', object, relation: name }
    const shared = run.shared.get(key)
    if (shared) return shared
    if (path.size > maxDepth) throw new KeymakerError('depth_exceeded', `the expansion went deeper than ${String(maxDepth)} steps`)
    if (run.deadline.aborted) throw new KeymakerError('deadline_exceeded', `the expansion ran past its ${String(this.deadlineMs)} ms deadline`)
    const inside = new Set([...path, key])
    const member = memberOf(this.schema, type, name)
    const node: ExpandNode =
      member.kind === 'relation'
        ? await this.relation(run, type, id, name, inside)
        : { kind: 'permission', object, permission: name, rewrite: await this.rewrite(run, type, id, member.rewrite, inside) }
    if (this.reusesCuts) run.shared.set(key, node)
    return node
  }

  private async relation(run: Run, type: string, id: string, relation: string, inside: ReadonlySet<string>): Promise<ExpandNode> {
    const subjects: string[] = []
    const usersets: ExpandNode[] = []
    const cut = await this.within(run, await this.subjectsOf(run, type, id, relation), async (subject) => {
      if (subject.relation !== '') {
        usersets.push(await this.member(run, subject.type, subject.id, subject.relation, inside))
        return
      }
      run.left -= 1
      subjects.push(formatSubject(subject))
    })
    const node = { kind: 'relation' as const, object: `${type}:${id}`, relation, subjects, usersets }
    return cut ? { ...node, truncated: true } : node
  }

  private async rewrite(run: Run, type: string, id: string, rewrite: Rewrite, inside: ReadonlySet<string>): Promise<ExpandNode> {
    switch (rewrite.kind) {
      case 'computed':
        return this.member(run, type, id, rewrite.name, inside)
      case 'arrow': {
        const read = await this.subjectsOf(run, type, id, rewrite.tupleset)
        const through: ExpandNode[] = []
        const pointed = { ...read, subjects: read.subjects.filter(({ relation }) => relation === '') }
        const cut = await this.within(run, pointed, async (subject) => {
          through.push(await this.member(run, subject.type, subject.id, rewrite.target, inside))
        })
        const node = { kind: 'arrow' as const, tupleset: rewrite.tupleset, target: rewrite.target, through }
        return cut ? { ...node, truncated: true } : node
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

  private async within(run: Run, { subjects, complete }: Read, add: (subject: SubjectRef) => Promise<void>): Promise<boolean> {
    for (const subject of subjects) {
      if (run.left <= 0) {
        run.truncated = true
        return true
      }
      await add(subject)
    }
    if (!complete) run.truncated = true
    return !complete
  }

  private async subjectsOf(run: Run, type: string, id: string, relation: string): Promise<Read> {
    const key = `${type}:${id}#${relation}`
    const cached = run.reads.get(key)
    if (cached) return cached
    if (run.left < 0) return { subjects: [], complete: false }
    const limit = run.left + 1
    const read = this.reads.subjectsOf(type, id, relation, run.snapshot, limit).then((subjects) => ({ subjects, complete: subjects.length < limit }))
    run.reads.set(key, read)
    return read
  }
}
