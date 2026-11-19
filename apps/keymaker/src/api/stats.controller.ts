import { Controller, Get, HttpCode, Inject, UseGuards } from '@nestjs/common'
import { Checker } from '../check/checker.ts'
import { IndexConsumer } from '../groups/index-consumer.ts'
import { EventLoopMonitor } from '../stats/event-loop-monitor.ts'
import type { ServiceStats } from '../stats/service-stats.ts'
import { CheckReads } from '../store/check-reads.ts'
import { Database } from '../store/database.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

@Controller('internal')
@UseGuards(ServiceTokenGuard)
export class StatsController {
  constructor(
    @Inject(Checker) private readonly checker: Checker,
    @Inject(CheckReads) private readonly reads: CheckReads,
    @Inject(Database) private readonly database: Database,
    @Inject(IndexConsumer) private readonly consumer: IndexConsumer,
    @Inject(EventLoopMonitor) private readonly eventLoop: EventLoopMonitor,
  ) {}

  @Get('empty')
  @HttpCode(204)
  empty(): void {
    return undefined
  }

  @Get('stats')
  stats(): ServiceStats {
    const { user, system } = process.cpuUsage()
    return {
      checks: { evaluation: this.checker.evaluation.snapshot(), cache: { ...this.checker.stats } },
      database: { checkQueries: this.reads.queries, poolWait: this.database.poolWait.snapshot() },
      groupIndex: this.consumer.stats(),
      eventLoopDelay: this.eventLoop.delay.snapshot(),
      cpuMicros: user + system,
    }
  }
}
