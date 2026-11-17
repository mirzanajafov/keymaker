import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import { type ExpandNode, Expander } from '../lookup/expander.ts'
import { Lookup } from '../lookup/lookup.ts'
import { lookupCursor, parseExpand, parseLookup } from './requests.ts'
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
  async lookupResources(@Body() body: unknown): Promise<{ resourceIds: string[]; lookedUpAt: string; cursor: string | null }> {
    const { question, consistency, after, limit } = parseLookup(body)
    const held = await this.snapshots.hold(consistency)
    const found = await this.lookup.page(question, held.revision, after, limit).finally(held.release)
    const resourceIds = found.slice(0, limit)
    const lookedUpAt = encodeZookie({ epoch: this.snapshots.epoch, revision: held.revision })
    const last = resourceIds.at(-1)
    return { resourceIds, lookedUpAt, cursor: found.length > limit && last !== undefined ? lookupCursor(lookedUpAt, last, question) : null }
  }
}
