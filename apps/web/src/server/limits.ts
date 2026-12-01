import { type Rate, RateLimit } from './rate-limit.ts'

const minute = 60_000
const hour = 60 * minute

export const openRate: Rate = { limit: 10, windowMs: hour }
export const sessionWriteRate: Rate = { limit: 60, windowMs: minute }
export const addressWriteRate: Rate = { limit: 600, windowMs: hour }

export type WriteRefusal = 'too-many-writes' | 'too-many-writes-here'

export class WriteLimit {
  constructor(
    private readonly perSession: RateLimit,
    private readonly perAddress: RateLimit,
  ) {}

  take(session: string, address: string): WriteRefusal | undefined {
    const takenAt = this.perSession.take(session)
    if (takenAt === undefined) return 'too-many-writes'
    if (this.perAddress.take(address) !== undefined) return undefined
    this.perSession.giveBack(session, takenAt)
    return 'too-many-writes-here'
  }
}

export const opens = new RateLimit(openRate)
export const writes = new WriteLimit(new RateLimit(sessionWriteRate), new RateLimit(addressWriteRate))
export const plays = new RateLimit({ limit: 10, windowMs: minute })
export const pageLoads = new RateLimit({ limit: 120, windowMs: minute })
