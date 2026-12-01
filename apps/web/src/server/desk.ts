import { KeymakerUnavailable } from './keymaker.ts'
import type { OpenLimit } from './open-limit.ts'
import { HandOverFailed, type Sandboxes, SandboxesBusy } from './sandboxes.ts'

export type Notice = 'busy' | 'too-many-opens' | 'keymaker-unavailable'

export type Handed = { token: string } | { notice: Notice }

export class SandboxDesk {
  constructor(
    private readonly sandboxes: Pick<Sandboxes, 'open' | 'reset'>,
    private readonly limit: OpenLimit,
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

function noticeFor(error: unknown): Notice | undefined {
  if (error instanceof SandboxesBusy) return 'busy'
  if (error instanceof KeymakerUnavailable) return 'keymaker-unavailable'
  return undefined
}
