import type { ObjectFilter } from './keymaker.ts'

export const people = ['alice', 'bob', 'charlie', 'dana'] as const

export type Person = (typeof people)[number]

export const isPerson = (value: unknown): value is Person => people.some((person) => person === value)

interface SeedObject {
  type: 'group' | 'folder' | 'document'
  name: string
  grants: readonly (readonly [relation: string, subject: string])[]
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
  { type: 'document', name: 'roadmap', grants: [['folder', 'folder:plans-2027']] },
  {
    type: 'document',
    name: 'budget',
    grants: [
      ['folder', 'folder:plans'],
      ['editor', 'user:charlie'],
      ['banned', 'group:contractors#member'],
    ],
  },
  {
    type: 'document',
    name: 'notes',
    grants: [
      ['owner', 'user:dana'],
      ['viewer', 'user:bob'],
    ],
  },
]

export function seedObjects(sandbox: string): ObjectFilter[] {
  return company.map(({ type, name }) => ({ objectType: type, objectId: `${sandbox}/${name}` }))
}

export function seedTuples(sandbox: string): string[] {
  const inSandbox = (reference: string) => reference.replace(':', `:${sandbox}/`)
  return company.flatMap(({ type, name, grants }) => grants.map(([relation, subject]) => `${type}:${sandbox}/${name}#${relation}@${inSandbox(subject)}`))
}
