import { type DynamicModule, Module } from '@nestjs/common'
import { nothingPlanted, PLANTED, type Planted } from '../planted/planted.ts'
import { CheckReads } from './check-reads.ts'
import { Database } from './database.ts'
import { TupleStore } from './tuple-store.ts'

@Module({})
export class StoreModule {
  static register(databaseUrl: string, statementTimeoutMs: number, poolSize: number): DynamicModule {
    return {
      module: StoreModule,
      global: true,
      providers: [
        { provide: Database, useFactory: () => new Database(databaseUrl, statementTimeoutMs, poolSize) },
        { provide: PLANTED, useValue: nothingPlanted },
        { provide: TupleStore, useFactory: (database: Database, planted: Planted) => new TupleStore(database, planted), inject: [Database, PLANTED] },
        { provide: CheckReads, useFactory: (database: Database) => new CheckReads(database), inject: [Database] },
      ],
      exports: [Database, PLANTED, TupleStore, CheckReads],
    }
  }
}
