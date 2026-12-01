import { RateLimit } from './rate-limit.ts'
import { addressPlayRate, addressWriteRate, openRate, pageLoadRate, sessionPlayRate, sessionWriteRate } from './rates.ts'

export class SessionAndAddressLimit {
  constructor(
    private readonly perSession: RateLimit,
    private readonly perAddress: RateLimit,
  ) {}

  take(session: string, address: string): 'session' | 'address' | undefined {
    const takenAt = this.perSession.take(session)
    if (takenAt === undefined) return 'session'
    if (this.perAddress.take(address) !== undefined) return undefined
    this.perSession.giveBack(session, takenAt)
    return 'address'
  }
}

export const opens = new RateLimit(openRate)
export const writes = new SessionAndAddressLimit(new RateLimit(sessionWriteRate), new RateLimit(addressWriteRate))
export const plays = new SessionAndAddressLimit(new RateLimit(sessionPlayRate), new RateLimit(addressPlayRate))
export const pageLoads = new RateLimit(pageLoadRate)
