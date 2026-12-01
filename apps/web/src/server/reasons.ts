import type { ExpandNode } from './keymaker.ts'
import { shortNameOf } from './names.ts'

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

function reasonOf(hops: readonly Hop[], sandbox: string): string {
  return hops
    .map(({ object, relation }, place) => {
      const name = shortNameOf(sandbox, object)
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
        for (const child of node.children) walk(child, above, banned)
        return
      case 'intersection':
        throw new Error("an intersection grants only those on every branch, which reasons per path can't say, and the demo's schema has none")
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
          const person = shortNameOf(sandbox, subject)
          const found = people.get(person) ?? { granted: new Set<string>(), banned: new Set<string>() }
          people.set(person, found)
          const reasons = banned ? found.banned : found.granted
          reasons.add(reasonOf(hops, sandbox))
        }
        for (const userset of node.usersets) walk(userset, hops, banned)
        if (node.truncated) notes.add(`some of ${shortNameOf(sandbox, node.object)}'s ${node.relation} went unread, at Expand's cap`)
        return
      }
      case 'cycle':
        notes.add(`${shortNameOf(sandbox, node.object)}'s ${node.relation} leads back to itself, so the walk cut it there`)
        return
      case 'truncated':
        notes.add(`the tree stops at ${shortNameOf(sandbox, node.object)}'s ${node.relation}, at Expand's cap`)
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
