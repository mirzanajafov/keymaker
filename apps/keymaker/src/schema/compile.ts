import { parse } from './parser.ts'
import { type Position, type SchemaProblem, SchemaError, where } from './schema-error.ts'
import type { Definition, Member, ObjectType, Relation, Rewrite, Schema, Subject } from './schema.ts'

type Reference = Extract<Rewrite, { kind: 'computed' | 'arrow' }>

interface Dependency {
  to: string
  at: Position
  computed: boolean
  subtracted: boolean
}

type DependencyGraph = Map<string, Dependency[]>

export function compileSchema(source: string): Schema {
  const types = collectTypes(parse(source))
  const graph = resolveReferences(types)
  throwIfAny([...permissionCycles(types, graph), ...cyclesThroughExclusion(graph)])
  return { types, groupLike: groupLikeRelations(types) }
}

function throwIfAny(problems: SchemaProblem[]): void {
  if (problems.length === 0) return
  throw new SchemaError(problems.toSorted((a, b) => a.at.line - b.at.line || a.at.column - b.at.column))
}

function key(type: string, member: string): string {
  return `${type}#${member}`
}

function collectTypes(definitions: readonly Definition[]): Map<string, ObjectType> {
  const problems: SchemaProblem[] = []
  const types = new Map<string, ObjectType>()
  const definedAt = new Map<string, Position>()
  for (const definition of definitions) {
    const earlier = definedAt.get(definition.name)
    if (earlier) {
      problems.push({ at: definition.at, message: `type '${definition.name}' is already defined at ${where(earlier)}` })
      continue
    }
    definedAt.set(definition.name, definition.at)
    const members = new Map<string, Member>()
    for (const member of definition.members) {
      const earlierMember = members.get(member.name)
      if (earlierMember) {
        problems.push({ at: member.at, message: `'${member.name}' is already defined in type '${definition.name}' at ${where(earlierMember.at)}` })
        continue
      }
      members.set(member.name, member)
    }
    types.set(definition.name, { name: definition.name, members })
  }
  throwIfAny(problems)
  return types
}

function* references(rewrite: Rewrite, subtracted = false): Generator<{ reference: Reference; subtracted: boolean }> {
  switch (rewrite.kind) {
    case 'computed':
    case 'arrow':
      yield { reference: rewrite, subtracted }
      return
    case 'union':
    case 'intersection':
      for (const child of rewrite.children) yield* references(child, subtracted)
      return
    case 'exclusion':
      yield* references(rewrite.base, subtracted)
      yield* references(rewrite.subtracted, true)
  }
}

function resolveReferences(types: ReadonlyMap<string, ObjectType>): DependencyGraph {
  const problems: SchemaProblem[] = []
  const graph: DependencyGraph = new Map()
  const unknownMember = (at: Position, type: string, member: string) => {
    problems.push({ at, message: `type '${type}' has no relation or permission '${member}'` })
  }

  function relationDependencies(type: ObjectType, relation: Relation): Dependency[] {
    const dependencies: Dependency[] = []
    const listed = new Set<string>()
    for (const subject of relation.subjects) {
      const shown = subject.relation === undefined ? subject.type : key(subject.type, subject.relation)
      if (listed.has(shown)) problems.push({ at: subject.at, message: `'${shown}' is listed twice in relation '${key(type.name, relation.name)}'` })
      listed.add(shown)
      const subjectType = types.get(subject.type)
      if (!subjectType) {
        problems.push({ at: subject.at, message: `unknown type '${subject.type}'` })
      } else if (subject.relation !== undefined) {
        if (subjectType.members.has(subject.relation)) dependencies.push({ to: shown, at: subject.at, computed: false, subtracted: false })
        else unknownMember(subject.at, subject.type, subject.relation)
      }
    }
    return dependencies
  }

  function arrowDependencies(type: ObjectType, arrow: Extract<Reference, { kind: 'arrow' }>, subtracted: boolean): Dependency[] {
    const tupleset = type.members.get(arrow.tupleset)
    if (!tupleset) {
      unknownMember(arrow.at, type.name, arrow.tupleset)
      return []
    }
    if (tupleset.kind === 'permission') {
      problems.push({ at: arrow.at, message: `the left side of an arrow must be a relation, and '${arrow.tupleset}' is a permission` })
      return []
    }
    const dependencies: Dependency[] = [{ to: key(type.name, arrow.tupleset), at: arrow.at, computed: false, subtracted }]
    for (const subject of tupleset.subjects) {
      if (subject.relation !== undefined) {
        problems.push({
          at: arrow.at,
          message: `the left side of an arrow must allow only plain types, and '${key(type.name, arrow.tupleset)}' allows '${key(subject.type, subject.relation)}'`,
        })
        continue
      }
      const subjectType = types.get(subject.type)
      if (!subjectType) continue
      if (subjectType.members.has(arrow.target)) {
        dependencies.push({ to: key(subject.type, arrow.target), at: arrow.targetAt, computed: false, subtracted })
      } else {
        problems.push({
          at: arrow.targetAt,
          message: `type '${subject.type}' has no relation or permission '${arrow.target}', which ${arrow.tupleset}->${arrow.target} needs because '${key(type.name, arrow.tupleset)}' allows '${subject.type}'`,
        })
      }
    }
    return dependencies
  }

  for (const type of types.values()) {
    for (const member of type.members.values()) {
      if (member.kind === 'relation') {
        graph.set(key(type.name, member.name), relationDependencies(type, member))
        continue
      }
      const dependencies: Dependency[] = []
      for (const { reference, subtracted } of references(member.rewrite)) {
        if (reference.kind === 'arrow') {
          dependencies.push(...arrowDependencies(type, reference, subtracted))
        } else if (type.members.has(reference.name)) {
          dependencies.push({ to: key(type.name, reference.name), at: reference.at, computed: true, subtracted })
        } else {
          unknownMember(reference.at, type.name, reference.name)
        }
      }
      graph.set(key(type.name, member.name), dependencies)
    }
  }
  throwIfAny(problems)
  return graph
}

function pathBetween(graph: DependencyGraph, start: string, goal: string, follows: (dependency: Dependency) => boolean): string[] | undefined {
  const cameFrom = new Map<string, string | undefined>([[start, undefined]])
  const queue = [start]
  for (const node of queue) {
    if (node === goal) {
      const path: string[] = []
      for (let step: string | undefined = node; step !== undefined; step = cameFrom.get(step)) path.unshift(step)
      return path
    }
    for (const dependency of graph.get(node) ?? []) {
      if (!follows(dependency) || cameFrom.has(dependency.to)) continue
      cameFrom.set(dependency.to, node)
      queue.push(dependency.to)
    }
  }
  return undefined
}

function permissionCycles(types: ReadonlyMap<string, ObjectType>, graph: DependencyGraph): SchemaProblem[] {
  const problems: SchemaProblem[] = []
  const inReportedCycle = new Set<string>()
  for (const type of types.values()) {
    for (const member of type.members.values()) {
      const node = key(type.name, member.name)
      if (inReportedCycle.has(node)) continue
      for (const dependency of graph.get(node) ?? []) {
        if (!dependency.computed) continue
        const path = pathBetween(graph, dependency.to, node, (next) => next.computed)
        if (!path) continue
        const cycle = [node, ...path]
        for (const step of cycle) inReportedCycle.add(step)
        problems.push({ at: member.at, message: `permissions refer to each other in a cycle: ${cycle.join(' -> ')}` })
        break
      }
    }
  }
  return problems
}

function cyclesThroughExclusion(graph: DependencyGraph): SchemaProblem[] {
  const problems: SchemaProblem[] = []
  for (const [node, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (!dependency.subtracted) continue
      const path = pathBetween(graph, dependency.to, node, () => true)
      if (path) problems.push({ at: dependency.at, message: `a cycle runs through the right side of '-': ${[node, ...path].join(' -> ')}` })
    }
  }
  return problems
}

function groupLikeRelations(types: ReadonlyMap<string, ObjectType>): Set<string> {
  const groupLike = new Set<string>()
  const isLeaf = (name: string) => types.get(name)?.members.size === 0
  for (const type of types.values()) {
    for (const member of type.members.values()) {
      if (member.kind !== 'relation') continue
      const isSelf = ({ type: subjectType, relation }: Subject) => subjectType === type.name && relation === member.name
      const onlyLeavesAndSelf = member.subjects.every((subject) => isSelf(subject) || (subject.relation === undefined && isLeaf(subject.type)))
      if (onlyLeavesAndSelf && member.subjects.some(isSelf)) groupLike.add(key(type.name, member.name))
    }
  }
  return groupLike
}
