import { type DynamicModule, Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { LookupModule } from '../lookup/lookup.module.ts'
import { EventLoopMonitor } from '../stats/event-loop-monitor.ts'
import { WatchModule } from '../watch/watch.module.ts'
import { CheckController } from './check.controller.ts'
import { ErrorFilter } from './error.filter.ts'
import { HealthController } from './health.controller.ts'
import { LookupController } from './lookup.controller.ts'
import { WatchController } from './watch.controller.ts'
import { SERVICE_TOKEN } from './service-token.guard.ts'
import { StatsController } from './stats.controller.ts'
import { TuplesController } from './tuples.controller.ts'

@Module({})
export class ApiModule {
  static register(serviceToken: string): DynamicModule {
    return {
      module: ApiModule,
      imports: [LookupModule, WatchModule],
      controllers: [HealthController, CheckController, TuplesController, LookupController, WatchController, StatsController],
      providers: [{ provide: SERVICE_TOKEN, useValue: serviceToken }, EventLoopMonitor, { provide: APP_FILTER, useClass: ErrorFilter }],
    }
  }
}
