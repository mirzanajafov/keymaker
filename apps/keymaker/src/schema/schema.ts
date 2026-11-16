import type { Position } from './schema-error.ts'

export const namePattern = /^[a-z][a-z0-9_]{1,62}[a-z0-9]$/

export interface Subject {
  type: string
  relation: string | undefined
  at: Position
}

export interface Relation {
  kind: 'relation'
  name: string
  subjects: readonly Subject[]
  at: Position
}

export type Rewrite =
  | { kind: 'computed'; name: string; at: Position }
  | { kind: 'arrow'; tupleset: string; target: string; at: Position; targetAt: Position }
  | { kind: 'union' | 'intersection'; children: readonly Rewrite[] }
  | { kind: 'exclusion'; base: Rewrite; subtracted: Rewrite }

export interface Permission {
  kind: 'permission'
  name: string
  rewrite: Rewrite
  at: Position
}

export type Member = Relation | Permission

export interface Definition {
  name: string
  members: readonly Member[]
  at: Position
}

export interface ObjectType {
  name: string
  members: ReadonlyMap<string, Member>
}

export interface RelationRef {
  type: string
  relation: string
}

export interface Schema {
  types: ReadonlyMap<string, ObjectType>
  groupLike: readonly RelationRef[]
}
