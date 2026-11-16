import { Logger } from '@nestjs/common'
import pg from 'pg'

const listenAgainAfterMs = 1000
const connectTimeoutMs = 5000

export class Listener {
  private readonly logger = new Logger(Listener.name)
  private client: pg.Client | undefined
  private connecting: Promise<void> = Promise.resolve()
  private stopped = false
  private retry: NodeJS.Timeout | undefined

  private constructor(
    private readonly url: string,
    private readonly channel: string,
    private readonly onNotify: () => void,
  ) {}

  static async start(url: string, channel: string, onNotify: () => void): Promise<Listener> {
    const listener = new Listener(url, channel, onNotify)
    await listener.connect()
    return listener
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.retry)
    await this.connecting
    await this.client?.end()
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.url, keepAlive: true, connectionTimeoutMillis: connectTimeoutMs })
    client.on('notification', () => {
      this.onNotify()
    })
    client.on('error', (error) => {
      this.logger.error(`the connection listening on ${this.channel} failed: ${error.message}`)
    })
    client.on('end', () => {
      if (this.client === client && !this.stopped) this.listenAgainLater()
    })
    try {
      await client.connect()
      await client.query(`LISTEN ${pg.escapeIdentifier(this.channel)}`)
    } catch (error) {
      await client.end()
      throw error
    }
    if (this.stopped) await client.end()
    else this.client = client
  }

  private listenAgainLater(failedBefore = false): void {
    this.client = undefined
    this.retry = setTimeout(() => {
      this.connecting = this.connect().then(
        () => {
          if (this.stopped) return
          this.logger.log(`listening on ${this.channel} again`)
          this.onNotify()
        },
        (error: unknown) => {
          if (this.stopped) return
          if (!failedBefore)
            this.logger.error(`could not listen on ${this.channel} again, and keeps trying: ${error instanceof Error ? error.message : String(error)}`)
          this.listenAgainLater(true)
        },
      )
    }, listenAgainAfterMs)
  }
}
