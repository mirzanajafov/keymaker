import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { SCHEMA } from '../check/check.module.ts'
import { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import { refuseOutsideSchema } from '../schema/conformance.ts'
import type { Schema } from '../schema/schema.ts'
import { TupleStore } from '../store/tuple-store.ts'
import { formatTuple } from '../store/tuples.ts'
import { encodeCursor, parseRead, parseWrite } from './requests.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

@Controller('v1')
@UseGuards(ServiceTokenGuard)
export class TuplesController {
  constructor(
    @Inject(TupleStore) private readonly store: TupleStore,
    @Inject(Snapshots) private readonly snapshots: Snapshots,
    @Inject(SCHEMA) private readonly schema: Schema,
  ) {}

  @Post('write')
  @HttpCode(200)
  async write(@Body() body: unknown): Promise<{ writtenAt: string }> {
    const { updates, preconditions } = parseWrite(body)
    for (const { tuple } of updates) refuseOutsideSchema(this.schema, tuple, () => formatTuple(tuple))
    const revision = await this.store.write(updates, preconditions)
    this.snapshots.noteCommitted(revision)
    return { writtenAt: encodeZookie({ epoch: this.snapshots.epoch, revision }) }
  }

  @Post('read')
  @HttpCode(200)
  async read(@Body() body: unknown): Promise<{ tuples: string[]; readAt: string; cursor: string | null }> {
    const { filter, consistency, after, limit } = parseRead(body)
    const held = await this.snapshots.hold(consistency)
    const found = await this.store.read(filter, held.revision, { after, limit: limit + 1 }).finally(held.release)
    const page = found.slice(0, limit).map(formatTuple)
    const readAt = encodeZookie({ epoch: this.snapshots.epoch, revision: held.revision })
    const last = page.at(-1)
    return { tuples: page, readAt, cursor: found.length > limit && last !== undefined ? encodeCursor(readAt, last, filter) : null }
  }
}
