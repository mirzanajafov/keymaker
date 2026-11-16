import { onTestFinished } from 'vitest'
import { nothingPlanted, type Planted } from '../../src/planted/planted.ts'
import { Database } from '../../src/store/database.ts'
import { migrate } from '../../src/store/migrations.ts'
import { TupleStore } from '../../src/store/tuple-store.ts'
import { formatTuple, type Tuple, type Update } from '../../src/store/tuples.ts'
import { anEmptyDatabase } from './databases.ts'

const tupleText = /^([^:#@]+):([^:#@]+)#([^:#@]+)@([^:#@]+):([^:#@]+)(?:#([^:#@]+))?$/

export function tuple(text: string): Tuple {
  const match = tupleText.exec(text)
  if (!match) throw new Error(`not a tuple: ${text}`)
  const [, objectType = '', objectId = '', relation = '', subjectType = '', subjectId = '', subjectRelation = ''] = match
  return { objectType, objectId, relation, subjectType, subjectId, subjectRelation }
}

export const create = (text: string): Update => ({ op: 'create', tuple: tuple(text) })
export const touch = (text: string): Update => ({ op: 'touch', tuple: tuple(text) })
export const remove = (text: string): Update => ({ op: 'delete', tuple: tuple(text) })

export const shown = (tuples: readonly Tuple[]): string[] => tuples.map(formatTuple)

export async function aMigratedDatabase(): Promise<string> {
  const url = await anEmptyDatabase()
  await migrate(url)
  return url
}

export async function aStore(url: string, planted: Planted = nothingPlanted): Promise<TupleStore> {
  const database = new Database(url)
  onTestFinished(() => database.close())
  const store = new TupleStore(database, planted)
  await store.prepare()
  return store
}
