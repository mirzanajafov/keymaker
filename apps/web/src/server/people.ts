export const people = ['alice', 'bob', 'charlie', 'dana'] as const

export type Person = (typeof people)[number]

export const isPerson = (value: unknown): value is Person => people.some((person) => person === value)

export const personNames: Record<Person, string> = { alice: 'Alice', bob: 'Bob', charlie: 'Charlie', dana: 'Dana' }
