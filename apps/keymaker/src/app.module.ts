import { type DynamicModule, Module } from '@nestjs/common'
import { ApiModule } from './api/api.module.ts'
import { CheckModule } from './check/check.module.ts'
import { checkDeadlineMs } from './check/checker.ts'
import type { Config } from './config.ts'
import { GcModule } from './gc/gc.module.ts'
import { StoreModule } from './store/store.module.ts'

@Module({})
export class AppModule {
  static register(config: Config): DynamicModule {
    return {
      module: AppModule,
      imports: [
        StoreModule.register(config.databaseUrl, checkDeadlineMs, config.databasePoolSize),
        CheckModule.register(config),
        GcModule.register(config),
        ApiModule.register(config.serviceToken),
      ],
    }
  }
}
