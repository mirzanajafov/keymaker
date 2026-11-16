import { type DynamicModule, Module } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { CheckController } from './check.controller.ts'
import { ErrorFilter } from './error.filter.ts'
import { HealthController } from './health.controller.ts'
import { SERVICE_TOKEN } from './service-token.guard.ts'
import { TuplesController } from './tuples.controller.ts'

@Module({})
export class ApiModule {
  static register(serviceToken: string): DynamicModule {
    return {
      module: ApiModule,
      controllers: [HealthController, CheckController, TuplesController],
      providers: [
        { provide: SERVICE_TOKEN, useValue: serviceToken },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    }
  }
}
