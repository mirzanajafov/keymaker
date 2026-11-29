import { type DynamicModule, Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { ApiModule } from '@keymaker/service/api/api.module'
import { SCHEMA } from '@keymaker/service/check/check.module'
import { Checker } from '@keymaker/service/check/checker'
import { Snapshots } from '@keymaker/service/check/snapshots'
import { IndexConsumer } from '@keymaker/service/groups/index-consumer'
import { Lookup, type LookupStats } from '@keymaker/service/lookup/lookup'
import { PLANTED, type Planted } from '@keymaker/service/planted/planted'
import type { Schema } from '@keymaker/service/schema/schema'
import { CheckReads } from '@keymaker/service/store/check-reads'
import { Database } from '@keymaker/service/store/database'
import { TupleStore } from '@keymaker/service/store/tuple-store'

export interface ServedParts {
  database: Database
  store: TupleStore
  reads: CheckReads
  snapshots: Snapshots
  consumer: IndexConsumer
  checker: Checker
  schema: Schema
  planted: Planted
}

@Module({})
class ServedSystem {
  static of({ database, store, reads, snapshots, consumer, checker, schema, planted }: ServedParts): DynamicModule {
    const providers = [
      { provide: Database, useValue: database },
      { provide: TupleStore, useValue: store },
      { provide: CheckReads, useValue: reads },
      { provide: Snapshots, useValue: snapshots },
      { provide: IndexConsumer, useValue: consumer },
      { provide: Checker, useValue: checker },
      { provide: SCHEMA, useValue: schema },
      { provide: PLANTED, useValue: planted },
    ]
    return { module: ServedSystem, global: true, providers, exports: providers.map(({ provide }) => provide) }
  }
}

@Module({})
class ServedApp {}

export class Served {
  private constructor(
    private readonly app: NestFastifyApplication,
    readonly url: string,
  ) {}

  static async start(parts: ServedParts, serviceToken: string): Promise<Served> {
    const app = await NestFactory.create<NestFastifyApplication>(
      { module: ServedApp, imports: [ServedSystem.of(parts), ApiModule.register(serviceToken)] },
      new FastifyAdapter(),
      { abortOnError: false, logger: ['error', 'warn'] },
    )
    await app.listen(0, '127.0.0.1')
    return new Served(app, await app.getUrl())
  }

  get lookupStats(): LookupStats {
    return this.app.get(Lookup, { strict: false }).stats
  }

  async close(): Promise<void> {
    await this.app.close()
  }
}
