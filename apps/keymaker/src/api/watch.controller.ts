import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common'
import { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import type { Change, Revision } from '../store/tuples.ts'
import { formatTuple } from '../store/tuples.ts'
import { Watch } from '../watch/watch.ts'
import { parseWatch } from './requests.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

@Controller('v1')
@UseGuards(ServiceTokenGuard)
export class WatchController {
  constructor(
    @Inject(Snapshots) private readonly snapshots: Snapshots,
    @Inject(Watch) private readonly watch: Watch,
  ) {}

  @Get('watch')
  async changes(@Query() query: unknown): Promise<{ changes: { revision: string; op: Change['op']; tuple: string }[]; next: string }> {
    const { after, waitMs } = parseWatch(query)
    const { changes, through } = await this.watch.changesAfter(await this.snapshots.committed(after), waitMs)
    const zookie = (revision: Revision) => encodeZookie({ epoch: this.snapshots.epoch, revision })
    return { changes: changes.map(({ revision, op, tuple }) => ({ revision: zookie(revision), op, tuple: formatTuple(tuple) })), next: zookie(through) }
  }
}
