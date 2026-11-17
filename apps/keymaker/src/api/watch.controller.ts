import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common'
import { Snapshots } from '../check/snapshots.ts'
import { Watch } from '../watch/watch.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'
import { type WatchPage, watchPage } from './watch-page.ts'

@Controller('v1')
@UseGuards(ServiceTokenGuard)
export class WatchController {
  constructor(
    @Inject(Snapshots) private readonly snapshots: Snapshots,
    @Inject(Watch) private readonly watch: Watch,
  ) {}

  @Get('watch')
  async changes(@Query() query: unknown): Promise<WatchPage> {
    return (await watchPage(query, this.snapshots, this.watch)).page
  }
}
