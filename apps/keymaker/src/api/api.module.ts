import { type DynamicModule, Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { LookupModule } from '../lookup/lookup.module.ts'
import { CheckController } from './check.controller.ts'
import { ErrorFilter } from './error.filter.ts'
import { HealthController } from './health.controller.ts'
import { LookupController } from './lookup.controller.ts'
import { SERVICE_TOKEN } from './service-token.guard.ts'
import { TuplesController } from './tuples.controller.ts'

@Module({})
export class ApiModule {
  static register(serviceToken: string): DynamicModule {
    return {
      module: ApiModule,
      imports: [LookupModule],
      controllers: [HealthController, CheckController, TuplesController, LookupController],
      providers: [
        { provide: SERVICE_TOKEN, useValue: serviceToken },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    }
  }
}
