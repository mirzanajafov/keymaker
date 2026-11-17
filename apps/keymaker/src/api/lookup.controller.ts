import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import { type ExpandNode, Expander } from '../lookup/expander.ts'
import { Lookup } from '../lookup/lookup.ts'
import { type LookupPage, lookupPage } from './lookup-page.ts'
import { parseExpand } from './requests.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

@Controller('v1')
@UseGuards(ServiceTokenGuard)
export class LookupController {
  constructor(
    @Inject(Snapshots) private readonly snapshots: Snapshots,
    @Inject(Expander) private readonly expander: Expander,
    @Inject(Lookup) private readonly lookup: Lookup,
  ) {}

  @Post('expand')
  @HttpCode(200)
  async expand(@Body() body: unknown): Promise<{ tree: ExpandNode; truncated: boolean; expandedAt: string }> {
    const { objectType, objectId, permission, consistency } = parseExpand(body)
    const held = await this.snapshots.hold(consistency)
    const { tree, truncated } = await this.expander.expand(objectType, objectId, permission, held.revision).finally(held.release)
    return { tree, truncated, expandedAt: encodeZookie({ epoch: this.snapshots.epoch, revision: held.revision }) }
  }

  @Post('lookup-resources')
  @HttpCode(200)
  async lookupResources(@Body() body: unknown): Promise<LookupPage> {
    return lookupPage(body, this.snapshots, this.lookup)
  }
}
