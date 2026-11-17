import { Module } from '@nestjs/common'
import { SCHEMA } from '../check/check.module.ts'
import { Checker } from '../check/checker.ts'
import { PLANTED, type Planted } from '../planted/planted.ts'
import type { Schema } from '../schema/schema.ts'
import { CheckReads } from '../store/check-reads.ts'
import { Expander } from './expander.ts'
import { Lookup } from './lookup.ts'

@Module({
  providers: [
    {
      provide: Expander,
      useFactory: (schema: Schema, reads: CheckReads, planted: Planted) => new Expander(schema, reads, planted),
      inject: [SCHEMA, CheckReads, PLANTED],
    },
    {
      provide: Lookup,
      useFactory: (schema: Schema, reads: CheckReads, checker: Checker, planted: Planted) => new Lookup(schema, reads, checker, planted),
      inject: [SCHEMA, CheckReads, Checker, PLANTED],
    },
  ],
  exports: [Expander, Lookup],
})
export class LookupModule {}
