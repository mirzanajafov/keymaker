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

const lifecycleHooks = new Set<PropertyKey>(['onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown'])

function withoutLifecycleHooks<T extends object>(instance: T): T {
  return new Proxy(instance, { get: (target, key): unknown => (lifecycleHooks.has(key) ? undefined : Reflect.get(target, key)) })
}

@Module({})
class ServedSystem {
  static register({ database, store, reads, snapshots, consumer, checker, schema, planted }: ServedParts, serviceToken: string): DynamicModule {
    const providers = [
      { provide: Database, useValue: withoutLifecycleHooks(database) },
      { provide: TupleStore, useValue: withoutLifecycleHooks(store) },
      { provide: CheckReads, useValue: withoutLifecycleHooks(reads) },
      { provide: Snapshots, useValue: withoutLifecycleHooks(snapshots) },
      { provide: IndexConsumer, useValue: withoutLifecycleHooks(consumer) },
      { provide: Checker, useValue: withoutLifecycleHooks(checker) },
      { provide: SCHEMA, useValue: schema },
      { provide: PLANTED, useValue: planted },
    ]
    return {
      module: ServedSystem,
      global: true,
      imports: [ApiModule.register(serviceToken)],
      providers,
      exports: providers.map(({ provide }) => provide),
    }
  }
}

export class Served {
  private constructor(
    private readonly app: NestFastifyApplication,
    readonly url: string,
  ) {}

  static async start(parts: ServedParts, serviceToken: string): Promise<Served> {
    const app = await NestFactory.create<NestFastifyApplication>(ServedSystem.register(parts, serviceToken), new FastifyAdapter(), {
      abortOnError: false,
      logger: ['error', 'warn'],
    })
    try {
      await app.listen(0, '127.0.0.1')
    } catch (error) {
      await app.close()
      throw error
    }
    return new Served(app, await app.getUrl())
  }

  get lookupStats(): LookupStats {
    return this.app.get(Lookup, { strict: false }).stats
  }

  async close(): Promise<void> {
    await this.app.close()
  }
}
