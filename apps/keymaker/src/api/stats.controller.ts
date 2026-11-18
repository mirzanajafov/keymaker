import { Controller, Get, Inject, UseGuards } from '@nestjs/common'
import { Checker } from '../check/checker.ts'
import { EventLoopMonitor } from '../stats/event-loop-monitor.ts'
import type { HistogramSnapshot } from '../stats/histogram.ts'
import { Database } from '../store/database.ts'
import { ServiceTokenGuard } from './service-token.guard.ts'

export interface ServiceStats {
  checks: { evaluation: HistogramSnapshot; cache: Record<string, number> }
  database: { queries: number; poolWait: HistogramSnapshot }
  eventLoopDelay: HistogramSnapshot
}

@Controller('internal')
@UseGuards(ServiceTokenGuard)
export class StatsController {
  constructor(
    @Inject(Checker) private readonly checker: Checker,
    @Inject(Database) private readonly database: Database,
    @Inject(EventLoopMonitor) private readonly eventLoop: EventLoopMonitor,
  ) {}

  @Get('stats')
  stats(): ServiceStats {
    return {
      checks: { evaluation: this.checker.evaluation.snapshot(), cache: { ...this.checker.stats } },
      database: { queries: this.database.queries, poolWait: this.database.poolWait.snapshot() },
      eventLoopDelay: this.eventLoop.delay.snapshot(),
    }
  }
}
