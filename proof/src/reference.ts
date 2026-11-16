import type { Rewrite, Schema } from '@keymaker/service/schema/schema'

export interface StoredTuple {
  objectType: string
  objectId: string
  relation: string
  subjectType: string
  subjectId: string
  subjectRelation: string
}

export interface Subject {
  type: string
  id: string
  relation: string
}

interface Dependency {
  on: string
  subtracted: boolean
}

function atom(type: string, id: string, relation: string): string {
  return relation === '' ? `${type}:${id}` : `${type}:${id}#${relation}`
}

function dependencies(schema: Schema, type: string, member: string): Dependency[] {
  const found = schema.types.get(type)?.members.get(member)
  if (!found) return []
  if (found.kind === 'relation') {
    return found.subjects.flatMap((subject) => (subject.relation === undefined ? [] : [{ on: `${subject.type}#${subject.relation}`, subtracted: false }]))
  }
  const walk = (rewrite: Rewrite, subtracted: boolean): Dependency[] => {
    switch (rewrite.kind) {
      case 'computed':
        return [{ on: `${type}#${rewrite.name}`, subtracted }]
      case 'arrow': {
        const tupleset = schema.types.get(type)?.members.get(rewrite.tupleset)
        const targets = tupleset?.kind === 'relation' ? tupleset.subjects.map((subject) => `${subject.type}#${rewrite.target}`) : []
        return [{ on: `${type}#${rewrite.tupleset}`, subtracted }, ...targets.map((on) => ({ on, subtracted }))]
      }
      case 'union':
      case 'intersection':
        return rewrite.children.flatMap((child) => walk(child, subtracted))
      case 'exclusion':
        return [...walk(rewrite.base, subtracted), ...walk(rewrite.subtracted, true)]
    }
  }
  return walk(found.rewrite, false)
}

function strata(schema: Schema): Map<string, number> {
  const graph = [...schema.types.values()].flatMap((type) =>
    [...type.members.keys()].map((member) => ({ node: `${type.name}#${member}`, deps: dependencies(schema, type.name, member) })),
  )
  const stratum = new Map(graph.map(({ node }) => [node, 0]))
  let changed = true
  while (changed) {
    changed = false
    for (const { node, deps } of graph) {
      const needed = Math.max(0, ...deps.map(({ on, subtracted }) => (stratum.get(on) ?? 0) + (subtracted ? 1 : 0)))
      if (needed > (stratum.get(node) ?? 0)) {
        stratum.set(node, needed)
        changed = true
      }
    }
  }
  return stratum
}

export class ReferenceModel {
  constructor(private readonly members: ReadonlyMap<string, ReadonlySet<string>>) {}

  allows(objectType: string, objectId: string, relation: string, subject: Subject): boolean {
    return this.members.get(atom(objectType, objectId, relation))?.has(atom(subject.type, subject.id, subject.relation)) ?? false
  }
}

export function evaluate(schema: Schema, tuples: readonly StoredTuple[]): ReferenceModel {
  const objects = new Map<string, Set<string>>()
  const stored = new Map<string, StoredTuple[]>()
  const addObject = (type: string, id: string) => {
    const ids = objects.get(type)
    if (ids) ids.add(id)
    else objects.set(type, new Set([id]))
  }
  for (const tuple of tuples) {
    addObject(tuple.objectType, tuple.objectId)
    addObject(tuple.subjectType, tuple.subjectId)
    const key = atom(tuple.objectType, tuple.objectId, tuple.relation)
    const here = stored.get(key)
    if (here) here.push(tuple)
    else stored.set(key, [tuple])
  }

  const members = new Map<string, Set<string>>()
  const membersOf = (type: string, id: string, relation: string): ReadonlySet<string> => members.get(atom(type, id, relation)) ?? new Set()

  const rewriteMembers = (type: string, id: string, rewrite: Rewrite): Set<string> => {
    switch (rewrite.kind) {
      case 'computed':
        return new Set(membersOf(type, id, rewrite.name))
      case 'arrow': {
        const reached = new Set<string>()
        for (const tuple of stored.get(atom(type, id, rewrite.tupleset)) ?? []) {
          if (tuple.subjectRelation === '') for (const member of membersOf(tuple.subjectType, tuple.subjectId, rewrite.target)) reached.add(member)
        }
        return reached
      }
      case 'union':
        return new Set(rewrite.children.flatMap((child) => [...rewriteMembers(type, id, child)]))
      case 'intersection': {
        const [first, ...rest] = rewrite.children.map((child) => rewriteMembers(type, id, child))
        return new Set([...(first ?? [])].filter((member) => rest.every((set) => set.has(member))))
      }
      case 'exclusion': {
        const subtracted = rewriteMembers(type, id, rewrite.subtracted)
        return new Set([...rewriteMembers(type, id, rewrite.base)].filter((member) => !subtracted.has(member)))
      }
    }
  }

  const compute = (type: string, id: string, member: string): Set<string> => {
    const found = schema.types.get(type)?.members.get(member)
    if (found?.kind === 'permission') return rewriteMembers(type, id, found.rewrite)
    const reached = new Set<string>()
    for (const tuple of stored.get(atom(type, id, member)) ?? []) {
      reached.add(atom(tuple.subjectType, tuple.subjectId, tuple.subjectRelation))
      if (tuple.subjectRelation !== '') for (const inner of membersOf(tuple.subjectType, tuple.subjectId, tuple.subjectRelation)) reached.add(inner)
    }
    return reached
  }

  const stratumOf = strata(schema)
  const nodes = [...schema.types.values()].flatMap((type) =>
    [...type.members.keys()].flatMap((member) => [...(objects.get(type.name) ?? [])].map((id) => ({ type: type.name, id, member }))),
  )
  for (const stratum of [...new Set(stratumOf.values())].sort((a, b) => a - b)) {
    const here = nodes.filter(({ type, member }) => stratumOf.get(`${type}#${member}`) === stratum)
    let grew = true
    while (grew) {
      grew = false
      for (const { type, id, member } of here) {
        const next = compute(type, id, member)
        if (next.size > membersOf(type, id, member).size) {
          members.set(atom(type, id, member), next)
          grew = true
        }
      }
    }
  }
  return new ReferenceModel(members)
}
