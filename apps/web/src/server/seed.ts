import type { ObjectFilter } from './keymaker.ts'
import { idIn, referenceIn, tupleIn } from './names.ts'
import type { Person } from './people.ts'

export const raceDocument = 'race'

type Grants = readonly (readonly [relation: string, subject: string])[]

type SeedObject =
  { type: 'group' | 'folder'; name: string; grants: Grants } | { type: 'document'; name: string; grants: Grants; title: string; author: Person; body: string }

export interface SeedDocument {
  name: string
  title: string
  folder: string | null
  author: Person
  body: string
}

const company: readonly SeedObject[] = [
  {
    type: 'group',
    name: 'eng',
    grants: [
      ['member', 'group:eng-backend#member'],
      ['member', 'user:charlie'],
    ],
  },
  { type: 'group', name: 'eng-backend', grants: [['member', 'user:bob']] },
  { type: 'group', name: 'contractors', grants: [['member', 'user:dana']] },
  {
    type: 'folder',
    name: 'plans',
    grants: [
      ['owner', 'user:alice'],
      ['viewer', 'group:eng#member'],
      ['viewer', 'group:contractors#member'],
    ],
  },
  { type: 'folder', name: 'plans-2027', grants: [['parent', 'folder:plans']] },
  {
    type: 'document',
    name: 'roadmap',
    grants: [['folder', 'folder:plans-2027']],
    title: 'Roadmap',
    author: 'alice',
    body: 'Sharing ships in March, groups in April and the race in May. Everyone who can read the plans folder can read this, contractors included.',
  },
  {
    type: 'document',
    name: 'budget',
    grants: [
      ['folder', 'folder:plans'],
      ['editor', 'user:charlie'],
      ['banned', 'group:contractors#member'],
    ],
    title: 'Budget',
    author: 'charlie',
    body: 'Two more engineers in 2027. Contractors are banned from this document, so the plans folder lets them see everything but this.',
  },
  {
    type: 'document',
    name: 'notes',
    grants: [
      ['owner', 'user:dana'],
      ['viewer', 'user:bob'],
    ],
    title: 'Notes',
    author: 'dana',
    body: "Dana's own notes, in no folder. Bob can read them as a viewer, and nobody else can.",
  },
  {
    type: 'document',
    name: raceDocument,
    grants: [
      ['owner', 'user:alice'],
      ['viewer', 'user:bob'],
    ],
    title: 'Race',
    author: 'alice',
    body: "The race's own document, in no folder. Each play removes Bob, saves a secret version here and opens it as Bob, with its zookie and without.",
  },
]

export function seedObjects(sandbox: string): ObjectFilter[] {
  return company.map(({ type, name }) => ({ objectType: type, objectId: idIn(sandbox, name) }))
}

export function seedTuples(sandbox: string): string[] {
  return company.flatMap(({ type, name, grants }) => grants.map(([relation, subject]) => tupleIn(sandbox, type, name, relation, referenceIn(sandbox, subject))))
}

export function seedDocuments(): SeedDocument[] {
  return company.flatMap((object) => {
    if (object.type !== 'document') return []
    const folder = object.grants.find(([relation]) => relation === 'folder')?.[1]
    return [{ name: object.name, title: object.title, folder: folder?.slice('folder:'.length) ?? null, author: object.author, body: object.body }]
  })
}
