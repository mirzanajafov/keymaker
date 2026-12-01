import { KeymakerUnavailable } from '../server/keymaker.ts'
import type { RateLimit } from '../server/rate-limit.ts'
import { HandOverFailed, type Sandboxes, SandboxesBusy } from '../server/sandboxes.ts'
import type { SandboxNotice } from './notices.ts'

export type Handed = { token: string } | { notice: SandboxNotice }

export class SandboxDesk {
  constructor(
    private readonly sandboxes: Pick<Sandboxes, 'open' | 'reset'>,
    private readonly limit: RateLimit,
  ) {}

  open(address: string): Promise<Handed> {
    return this.charged(address, () => this.sandboxes.open())
  }

  reset(address: string, token: string | undefined): Promise<Handed> {
    return this.charged(address, async () => {
      if (token !== undefined && (await this.sandboxes.reset(token))) return token
      return this.sandboxes.open()
    })
  }

  private async charged(address: string, hand: () => Promise<string>): Promise<Handed> {
    const takenAt = this.limit.take(address)
    if (takenAt === undefined) return { notice: 'too-many-opens' }
    try {
      return { token: await hand() }
    } catch (error) {
      const added = error instanceof HandOverFailed
      if (!added) this.limit.giveBack(address, takenAt)
      const notice = noticeFor(added ? error.cause : error)
      if (notice === undefined) throw error
      return { notice }
    }
  }
}

function noticeFor(error: unknown): SandboxNotice | undefined {
  if (error instanceof SandboxesBusy) return 'busy'
  if (error instanceof KeymakerUnavailable) return 'keymaker-unavailable'
  return undefined
}
