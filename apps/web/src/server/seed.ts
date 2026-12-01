import type { ObjectFilter } from './keymaker.ts'

export const people = ['alice', 'bob', 'charlie', 'dana'] as const

export type Person = (typeof people)[number]

export const isPerson = (value: unknown): value is Person => people.some((person) => person === value)

export function seedTuples(sandbox: string): string[] {
  const id = (name: string) => `${sandbox}/${name}`
  return [
    `group:${id('eng')}#member@group:${id('eng-backend')}#member`,
    `group:${id('eng-backend')}#member@user:${id('bob')}`,
    `group:${id('eng')}#member@user:${id('charlie')}`,
    `group:${id('contractors')}#member@user:${id('dana')}`,
    `folder:${id('plans')}#owner@user:${id('alice')}`,
    `folder:${id('plans')}#viewer@group:${id('eng')}#member`,
    `folder:${id('plans')}#viewer@group:${id('contractors')}#member`,
    `folder:${id('plans-2027')}#parent@folder:${id('plans')}`,
    `document:${id('roadmap')}#folder@folder:${id('plans-2027')}`,
    `document:${id('budget')}#folder@folder:${id('plans')}`,
    `document:${id('budget')}#editor@user:${id('charlie')}`,
    `document:${id('budget')}#banned@group:${id('contractors')}#member`,
    `document:${id('notes')}#owner@user:${id('dana')}`,
    `document:${id('notes')}#viewer@user:${id('bob')}`,
  ]
}

export function sandboxObjects(sandbox: string): ObjectFilter[] {
  const objects = new Set(seedTuples(sandbox).map((tuple) => tuple.slice(0, tuple.indexOf('#'))))
  return [...objects].map((object) => {
    const colon = object.indexOf(':')
    return { objectType: object.slice(0, colon), objectId: object.slice(colon + 1) }
  })
}
