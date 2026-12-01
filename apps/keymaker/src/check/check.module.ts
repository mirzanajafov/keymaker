import { readFile } from 'node:fs/promises'
import { type DynamicModule, Module } from '@nestjs/common'
import type { Config } from '../config.ts'
import { indexedRelations } from '../groups/group-index.ts'
import { IndexConsumer } from '../groups/index-consumer.ts'
import { PLANTED, type Planted } from '../planted/planted.ts'
import { compileSchema } from '../schema/compile.ts'
import { shapeProblem } from '../schema/conformance.ts'
import { SchemaError, where } from '../schema/schema-error.ts'
import type { Schema } from '../schema/schema.ts'
import { CheckReads } from '../store/check-reads.ts'
import { TupleStore } from '../store/tuple-store.ts'
import { Checker } from './checker.ts'
import { Snapshots } from './snapshots.ts'

export const SCHEMA = Symbol('Schema')

async function compileFile(file: string): Promise<Schema> {
  const source = await readFile(file, 'utf8')
  try {
    return compileSchema(source)
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error
    throw new Error(error.problems.map(({ at, message }) => `${file}:${where(at)}: ${message}`).join('\n'), { cause: error })
  }
}

async function loadSchema(file: string, store: TupleStore): Promise<Schema> {
  const schema = await compileFile(file)
  const problems = (await store.storedShapes()).flatMap((shape) => shapeProblem(schema, shape) ?? [])
  if (problems.length > 0) throw new Error([`stored tuples that ${file} doesn't allow:`, ...problems].join('\n'))
  return schema
}

@Module({})
export class CheckModule {
  static register({
    schemaFile,
    quantumMs,
    indexFullReadTimeoutMs,
    checkCaches,
    checkDedup,
    cacheCapacities,
    groupMode,
  }: Pick<Config, 'schemaFile' | 'quantumMs' | 'indexFullReadTimeoutMs' | 'checkCaches' | 'checkDedup' | 'cacheCapacities' | 'groupMode'>): DynamicModule {
    return {
      module: CheckModule,
      global: true,
      providers: [
        { provide: SCHEMA, useFactory: (store: TupleStore) => loadSchema(schemaFile, store), inject: [TupleStore] },
        { provide: Snapshots, useFactory: (store: TupleStore, planted: Planted) => Snapshots.load(store, quantumMs, planted), inject: [TupleStore, PLANTED] },
        {
          provide: IndexConsumer,
          useFactory: (store: TupleStore, schema: Schema, planted: Planted) =>
            IndexConsumer.start(store, indexedRelations(schema, groupMode), planted, { fullReadTimeoutMs: indexFullReadTimeoutMs }),
          inject: [TupleStore, SCHEMA, PLANTED],
        },
        {
          provide: Checker,
          useFactory: (schema: Schema, reads: CheckReads, planted: Planted, consumer: IndexConsumer) =>
            new Checker(schema, reads, planted, consumer.index, { caches: checkCaches, dedup: checkDedup, groupMode, capacities: cacheCapacities }),
          inject: [SCHEMA, CheckReads, PLANTED, IndexConsumer],
        },
      ],
      exports: [SCHEMA, Snapshots, IndexConsumer, Checker],
    }
  }
}
