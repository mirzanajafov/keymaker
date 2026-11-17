import { Module } from '@nestjs/common'
import { TupleStore } from '../store/tuple-store.ts'
import { Watch } from './watch.ts'

@Module({
  providers: [{ provide: Watch, useFactory: (store: TupleStore) => Watch.start(store), inject: [TupleStore] }],
  exports: [Watch],
})
export class WatchModule {}
