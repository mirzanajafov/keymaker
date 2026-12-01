import type { ExpandNode } from './keymaker.ts'

export interface PersonsAccess {
  person: string
  granted: string[]
  banned: string[]
}

export interface Access {
  people: PersonsAccess[]
  notes: string[]
}

interface Hop {
  object: string
  relation: string
}

const phrases: Record<string, (name: string) => string> = {
  member: (name) => `a member of ${name}`,
  viewer: (name) => `a viewer of ${name}`,
  editor: (name) => `an editor of ${name}`,
  owner: (name) => `the owner of ${name}`,
  banned: (name) => `banned from ${name}`,
}

function shortNameOf(object: string, sandbox: string): string {
  const id = object.slice(object.indexOf(':') + 1)
  return id.startsWith(`${sandbox}/`) ? id.slice(sandbox.length + 1) : id
}

function reasonOf(hops: readonly Hop[], sandbox: string): string {
  return hops
    .map(({ object, relation }, place) => {
      const name = shortNameOf(object, sandbox)
      if (place === 0 && object.startsWith('group:') && hops.length > 1) return `through ${name}`
      return phrases[relation]?.(name) ?? `${relation} of ${name}`
    })
    .join(', ')
}

export function accessOf(tree: ExpandNode, sandbox: string): Access {
  const people = new Map<string, { granted: Set<string>; banned: Set<string> }>()
  const notes = new Set<string>()
  const walk = (node: ExpandNode, above: readonly Hop[], banned: boolean): void => {
    switch (node.kind) {
      case 'union':
      case 'intersection':
        for (const child of node.children) walk(child, above, banned)
        return
      case 'exclusion':
        walk(node.base, above, banned)
        walk(node.subtracted, above, !banned)
        return
      case 'permission':
        walk(node.rewrite, above, banned)
        return
      case 'arrow':
        for (const target of node.through) walk(target, above, banned)
        if (node.truncated) notes.add(`the ${node.tupleset} of some objects went unread, at Expand's cap`)
        return
      case 'relation': {
        const hops = [{ object: node.object, relation: node.relation }, ...above]
        for (const subject of node.subjects.filter((each) => each.startsWith('user:'))) {
          const person = shortNameOf(subject, sandbox)
          const found = people.get(person) ?? { granted: new Set<string>(), banned: new Set<string>() }
          people.set(person, found)
          const reasons = banned ? found.banned : found.granted
          reasons.add(reasonOf(hops, sandbox))
        }
        for (const userset of node.usersets) walk(userset, hops, banned)
        if (node.truncated) notes.add(`some of ${shortNameOf(node.object, sandbox)}'s ${node.relation} went unread, at Expand's cap`)
        return
      }
      case 'cycle':
        notes.add(`${shortNameOf(node.object, sandbox)}'s ${node.relation} leads back to itself, so the walk cut it there`)
        return
      case 'truncated':
        notes.add(`the tree stops at ${shortNameOf(node.object, sandbox)}'s ${node.relation}, at Expand's cap`)
    }
  }
  walk(tree, [], false)
  return {
    people: [...people]
      .map(([person, { granted, banned }]) => ({ person, granted: [...granted], banned: [...banned] }))
      .sort((one, other) => one.person.localeCompare(other.person)),
    notes: [...notes],
  }
}
