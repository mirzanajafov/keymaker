import type { GroupMode } from '../config.ts'
import type { Planted } from '../planted/planted.ts'
import type { RelationRef, Schema } from '../schema/schema.ts'
import { Histogram } from '../stats/histogram.ts'
import type { IndexEntries } from '../stats/service-stats.ts'
import type { Change, Revision, SubjectRef, Tuple } from '../store/tuples.ts'

export type IndexCoverage = 'covered' | 'behind' | 'pruned'

export function indexedRelations({ groupLike }: Pick<Schema, 'groupLike'>, groupMode: GroupMode): readonly RelationRef[] {
  return groupMode === 'index' ? groupLike : []
}

const nothing: ReadonlySet<string> = new Set()

interface Version {
  from: Revision
  to: Revision
  members: ReadonlySet<string>
}

class VersionedSets {
  private readonly current = new Map<string, { from: Revision; members: ReadonlySet<string> }>()
  private readonly history = new Map<string, Version[]>()
  private currentEntries = 0
  private historyEntries = 0

  get entries(): { current: number; history: number } {
    return { current: this.currentEntries, history: this.historyEntries }
  }

  at(key: string, snapshot: Revision): ReadonlySet<string> {
    const now = this.current.get(key)
    if (now && now.from <= snapshot) return now.members
    return this.history.get(key)?.findLast(({ from, to }) => from <= snapshot && snapshot < to)?.members ?? nothing
  }

  latest(key: string): ReadonlySet<string> {
    return this.current.get(key)?.members ?? nothing
  }

  set(key: string, members: ReadonlySet<string>, revision: Revision): void {
    const now = this.current.get(key)
    if (now && now.from < revision) {
      const versions = this.history.get(key) ?? []
      versions.push({ from: now.from, to: revision, members: now.members })
      this.history.set(key, versions)
      this.historyEntries += now.members.size
    }
    this.currentEntries += members.size - (now?.members.size ?? 0)
    if (members.size === 0) this.current.delete(key)
    else this.current.set(key, { from: revision, members })
  }

  prune(below: Revision): void {
    for (const [key, versions] of this.history) {
      const kept = versions.filter(({ to }) => to > below)
      this.historyEntries -= sizeOf(versions) - sizeOf(kept)
      if (kept.length === 0) this.history.delete(key)
      else this.history.set(key, kept)
    }
  }
}

function sizeOf(versions: readonly Version[]): number {
  return versions.reduce((total, { members }) => total + members.size, 0)
}

export interface IndexedRelation {
  containing(groups: readonly string[], subject: SubjectRef, snapshot: Revision): Set<string>
}

class NestedGroups implements IndexedRelation {
  private readonly memberOf = new VersionedSets()
  private readonly descendants = new VersionedSets()
  private readonly children = new Map<string, Set<string>>()
  private readonly parents = new Map<string, Set<string>>()

  constructor(
    private readonly type: string,
    private readonly relation: string,
    private readonly deleteShortcut: boolean,
  ) {}

  build(tuples: readonly Tuple[], at: Revision): void {
    const groupsOf = new Map<string, Set<string>>()
    for (const { objectId, subjectType, subjectId, subjectRelation } of tuples) {
      if (subjectRelation === '') {
        link(groupsOf, memberKey(subjectType, subjectId), objectId)
      } else {
        link(this.children, objectId, subjectId)
        link(this.parents, subjectId, objectId)
      }
    }
    for (const [member, groups] of groupsOf) this.memberOf.set(member, groups, at)
    for (const group of this.children.keys()) this.descendants.set(group, this.reachableFrom(group), at)
  }

  containing(groups: readonly string[], subject: SubjectRef, snapshot: Revision): Set<string> {
    if (subject.relation !== '') {
      if (subject.type !== this.type || subject.relation !== this.relation) return new Set()
      return new Set(groups.filter((group) => this.descendants.at(group, snapshot).has(subject.id)))
    }
    const direct = this.memberOf.at(memberKey(subject.type, subject.id), snapshot)
    return new Set(groups.filter((group) => this.holds(group, direct, snapshot)))
  }

  private holds(group: string, direct: ReadonlySet<string>, snapshot: Revision): boolean {
    if (direct.has(group)) return true
    const inside = this.descendants.at(group, snapshot)
    const [smaller, larger] = direct.size <= inside.size ? [direct, inside] : [inside, direct]
    for (const member of smaller) if (larger.has(member)) return true
    return false
  }

  addMember(group: string, member: string, revision: Revision): void {
    this.memberOf.set(member, new Set([...this.memberOf.latest(member), group]), revision)
  }

  removeMember(group: string, member: string, revision: Revision): void {
    this.memberOf.set(member, without(this.memberOf.latest(member), group), revision)
  }

  nest(outer: string, inner: string, revision: Revision): void {
    link(this.children, outer, inner)
    link(this.parents, inner, outer)
    const gained = [inner, ...this.descendants.latest(inner)]
    for (const ancestor of this.ancestorsOf(outer)) this.descendants.set(ancestor, new Set([...this.descendants.latest(ancestor), ...gained]), revision)
  }

  unnest(outer: string, inner: string, revision: Revision): void {
    unlink(this.children, outer, inner)
    unlink(this.parents, inner, outer)
    for (const ancestor of this.ancestorsOf(outer)) {
      const members = this.deleteShortcut ? without(this.descendants.latest(ancestor), inner) : this.reachableFrom(ancestor)
      this.descendants.set(ancestor, members, revision)
    }
  }

  prune(below: Revision): void {
    this.memberOf.prune(below)
    this.descendants.prune(below)
  }

  entries(): IndexEntries {
    const memberships = this.memberOf.entries
    const descendants = this.descendants.entries
    return { memberships: memberships.current, descendantPairs: descendants.current, history: memberships.history + descendants.history }
  }

  private ancestorsOf(group: string): Set<string> {
    return breadthFirst(group, this.parents, true)
  }

  private reachableFrom(group: string): Set<string> {
    return breadthFirst(group, this.children, false)
  }
}

function relationKey(type: string, relation: string): string {
  return `${type}#${relation}`
}

function memberKey(type: string, id: string): string {
  return `${type}:${id}`
}

function without(members: ReadonlySet<string>, removed: string): Set<string> {
  const left = new Set(members)
  left.delete(removed)
  return left
}

function link(edges: Map<string, Set<string>>, from: string, to: string): void {
  const targets = edges.get(from)
  if (targets) targets.add(to)
  else edges.set(from, new Set([to]))
}

function unlink(edges: Map<string, Set<string>>, from: string, to: string): void {
  const targets = edges.get(from)
  targets?.delete(to)
  if (targets?.size === 0) edges.delete(from)
}

function breadthFirst(start: string, edges: ReadonlyMap<string, ReadonlySet<string>>, includeStart: boolean): Set<string> {
  const seen = new Set<string>(includeStart ? [start] : [])
  const queue = [start]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const neighbour of edges.get(next) ?? nothing) {
      if (seen.has(neighbour)) continue
      seen.add(neighbour)
      queue.push(neighbour)
    }
  }
  return seen
}

export class GroupIndex {
  readonly applyTimes = { member: new Histogram(), nest: new Histogram(), unnest: new Histogram() }
  private readonly relations = new Map<string, NestedGroups>()
  private oldest = 0n
  private appliedThrough = 0n
  private lastBuildMs = 0
  private readonly deleteShortcut: boolean

  constructor(
    private readonly groupLike: readonly RelationRef[],
    tuples: readonly Tuple[],
    at: Revision,
    planted: Planted,
  ) {
    this.deleteShortcut = planted.bugs.has('index-delete-shortcut')
    this.rebuild(tuples, at)
  }

  rebuild(tuples: readonly Tuple[], at: Revision): void {
    const started = performance.now()
    this.relations.clear()
    for (const { type, relation } of this.groupLike) this.relations.set(relationKey(type, relation), new NestedGroups(type, relation, this.deleteShortcut))
    for (const [key, held] of Map.groupBy(tuples, ({ objectType, relation }) => relationKey(objectType, relation))) this.relations.get(key)?.build(held, at)
    this.oldest = at
    this.appliedThrough = at
    this.lastBuildMs = performance.now() - started
  }

  get applied(): Revision {
    return this.appliedThrough
  }

  get builtInMs(): number {
    return this.lastBuildMs
  }

  entries(): IndexEntries {
    const total = { memberships: 0, descendantPairs: 0, history: 0 }
    for (const nested of this.relations.values()) {
      const { memberships, descendantPairs, history } = nested.entries()
      total.memberships += memberships
      total.descendantPairs += descendantPairs
      total.history += history
    }
    return total
  }

  relation(type: string, relation: string): IndexedRelation | undefined {
    return this.relations.get(relationKey(type, relation))
  }

  coverage(snapshot: Revision): IndexCoverage {
    if (snapshot < this.oldest) return 'pruned'
    return snapshot <= this.appliedThrough ? 'covered' : 'behind'
  }

  apply(changes: readonly Change[], through: Revision): void {
    for (const { op, tuple, revision } of changes) this.change(op, tuple, revision)
    this.appliedThrough = through
  }

  prune(below: Revision): void {
    if (below <= this.oldest) return
    for (const nested of this.relations.values()) nested.prune(below)
    this.oldest = below
  }

  private change(op: Change['op'], { objectType, objectId, relation, subjectType, subjectId, subjectRelation }: Tuple, revision: Revision): void {
    const nested = this.relations.get(relationKey(objectType, relation))
    if (!nested) return
    const started = performance.now()
    if (subjectRelation === '') {
      if (op === 'create') nested.addMember(objectId, memberKey(subjectType, subjectId), revision)
      else nested.removeMember(objectId, memberKey(subjectType, subjectId), revision)
      this.applyTimes.member.record(performance.now() - started)
    } else if (op === 'create') {
      nested.nest(objectId, subjectId, revision)
      this.applyTimes.nest.record(performance.now() - started)
    } else {
      nested.unnest(objectId, subjectId, revision)
      this.applyTimes.unnest.record(performance.now() - started)
    }
  }
}
