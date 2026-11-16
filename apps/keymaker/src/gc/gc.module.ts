import { type DynamicModule, Module } from '@nestjs/common'
import { Snapshots } from '../check/snapshots.ts'
import { IndexConsumer } from '../groups/index-consumer.ts'
import { PLANTED, type Planted } from '../planted/planted.ts'
import { TupleStore } from '../store/tuple-store.ts'
import { Sweeper } from './sweeper.ts'

@Module({})
export class GcModule {
  static register({ gcWindowMs, gcSweepMs }: { gcWindowMs: number; gcSweepMs: number }): DynamicModule {
    return {
      module: GcModule,
      providers: [
        {
          provide: Sweeper,
          useFactory: (store: TupleStore, snapshots: Snapshots, consumer: IndexConsumer, planted: Planted) =>
            Sweeper.start(store, snapshots, consumer.index, planted, { windowMs: gcWindowMs, everyMs: gcSweepMs }),
          inject: [TupleStore, Snapshots, IndexConsumer, PLANTED],
        },
      ],
    }
  }
}
