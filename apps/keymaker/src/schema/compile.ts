import { parse } from './parser.ts'
import { type Position, type SchemaProblem, SchemaError, where } from './schema-error.ts'
import type { Definition, Member, ObjectType, Relation, RelationRef, Rewrite, Schema, Subject } from './schema.ts'

type Reference = Extract<Rewrite, { kind: 'computed' | 'arrow' }>

interface Dependency {
  to: string
  at: Position
  computed: boolean
  subtracted: boolean
}

type DependencyGraph = Map<string, Dependency[]>

interface Visit {
  index: number
  lowlink: number
}

const listFormat = new Intl.ListFormat('en', { type: 'conjunction' })
const isComputed = (dependency: Dependency) => dependency.computed

export function compileSchema(source: string): Schema {
  const types = collectTypes(parse(source))
  const graph = resolveReferences(types)
  const permissionComponents = stronglyConnected(graph, isComputed)
  throwIfAny([...permissionCycles(types, graph, permissionComponents), ...cyclesThroughExclusion(graph, permissionComponents)])
  return { types, groupLike: groupLikeRelations(types) }
}

function throwIfAny(problems: SchemaProblem[]): void {
  if (problems.length === 0) return
  throw new SchemaError(problems.toSorted((a, b) => a.at.line - b.at.line || a.at.column - b.at.column))
}

function key(type: string, member: string): string {
  return `${type}#${member}`
}

function subjectKey({ type, relation }: Subject): string {
  return relation === undefined ? type : key(type, relation)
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
      const shown = subjectKey(subject)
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
    const distinctSubjects = new Map(tupleset.subjects.map((subject) => [subjectKey(subject), subject]))
    for (const subject of distinctSubjects.values()) {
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

function stronglyConnected(graph: DependencyGraph, follows: (dependency: Dependency) => boolean): Map<string, string> {
  const visits = new Map<string, Visit>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const componentOf = new Map<string, string>()
  function visit(node: string): Visit {
    const state = { index: visits.size, lowlink: visits.size }
    visits.set(node, state)
    stack.push(node)
    onStack.add(node)
    for (const dependency of graph.get(node) ?? []) {
      if (!follows(dependency)) continue
      const next = visits.get(dependency.to)
      if (!next) state.lowlink = Math.min(state.lowlink, visit(dependency.to).lowlink)
      else if (onStack.has(dependency.to)) state.lowlink = Math.min(state.lowlink, next.index)
    }
    if (state.lowlink === state.index) {
      for (const member of stack.splice(stack.lastIndexOf(node))) {
        onStack.delete(member)
        componentOf.set(member, node)
      }
    }
    return state
  }
  for (const node of graph.keys()) if (!visits.has(node)) visit(node)
  return componentOf
}

function permissionCycles(types: ReadonlyMap<string, ObjectType>, graph: DependencyGraph, componentOf: Map<string, string>): SchemaProblem[] {
  const components = new Map<string, { first: string; at: Position; nodes: string[] }>()
  for (const type of types.values()) {
    for (const member of type.members.values()) {
      const node = key(type.name, member.name)
      const root = componentOf.get(node) ?? node
      const component = components.get(root)
      if (component) component.nodes.push(node)
      else components.set(root, { first: node, at: member.at, nodes: [node] })
    }
  }
  const problems: SchemaProblem[] = []
  for (const [root, { first, at, nodes }] of components) {
    const inside = (graph.get(first) ?? []).filter((dependency) => dependency.computed && componentOf.get(dependency.to) === root)
    if (nodes.length === 1) {
      if (inside.length > 0) problems.push({ at, message: `permission ${first} refers to itself` })
      continue
    }
    const step = inside.find((dependency) => dependency.to !== first)
    const path = step && pathBetween(graph, step.to, first, isComputed)
    if (path) problems.push({ at, message: `permissions ${listFormat.format(nodes)} refer to each other in a cycle: ${[first, ...path].join(' -> ')}` })
  }
  return problems
}

function cyclesThroughExclusion(graph: DependencyGraph, permissionComponentOf: Map<string, string>): SchemaProblem[] {
  const componentOf = stronglyConnected(graph, () => true)
  const problems: SchemaProblem[] = []
  for (const [node, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (!dependency.subtracted || componentOf.get(dependency.to) !== componentOf.get(node)) continue
      if (dependency.computed && permissionComponentOf.get(dependency.to) === permissionComponentOf.get(node)) continue
      const path = pathBetween(graph, dependency.to, node, () => true)
      if (path) problems.push({ at: dependency.at, message: `a cycle runs through the right side of '-': ${[node, ...path].join(' -> ')}` })
    }
  }
  return problems
}

function groupLikeRelations(types: ReadonlyMap<string, ObjectType>): RelationRef[] {
  const groupLike: RelationRef[] = []
  const isLeaf = (name: string) => types.get(name)?.members.size === 0
  for (const type of types.values()) {
    for (const member of type.members.values()) {
      if (member.kind !== 'relation') continue
      const isSelf = ({ type: subjectType, relation }: Subject) => subjectType === type.name && relation === member.name
      const onlyLeavesAndSelf = member.subjects.every((subject) => isSelf(subject) || (subject.relation === undefined && isLeaf(subject.type)))
      if (onlyLeavesAndSelf && member.subjects.some(isSelf)) groupLike.push({ type: type.name, relation: member.name })
    }
  }
  return groupLike
}
