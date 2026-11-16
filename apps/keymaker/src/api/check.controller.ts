import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { Checker, type TraceNode } from '../check/checker.ts'
import { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import { parseCheck } from './requests.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

@Controller('v1')
@UseGuards(ServiceTokenGuard)
export class CheckController {
  constructor(
    @Inject(Snapshots) private readonly snapshots: Snapshots,
    @Inject(Checker) private readonly checker: Checker,
  ) {}

  @Post('check')
  @HttpCode(200)
  async check(@Body() body: unknown): Promise<{ allowed: boolean; checkedAt: string; trace?: TraceNode }> {
    const { question, consistency, trace } = parseCheck(body)
    const held = await this.snapshots.hold(consistency)
    try {
      const answer = await this.checker.check(question, held.revision, { trace })
      const checkedAt = encodeZookie({ epoch: this.snapshots.epoch, revision: held.revision })
      return answer.trace ? { allowed: answer.allowed, checkedAt, trace: answer.trace } : { allowed: answer.allowed, checkedAt }
    } finally {
      held.release()
    }
  }
}
