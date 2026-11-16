export interface Flight<T> {
  owner: number
  done: Promise<T | undefined>
}

export class InFlight<T> {
  private readonly flights = new Map<string, Flight<T>>()

  get(key: string): Flight<T> | undefined {
    return this.flights.get(key)
  }

  async run<R>(keys: readonly string[], owner: number, work: (share: (key: string, value: T) => void) => Promise<R>): Promise<R> {
    const shares = new Map(
      keys.map((key) => {
        const shared = Promise.withResolvers<T | undefined>()
        this.flights.set(key, { owner, done: shared.promise })
        return [key, shared] as const
      }),
    )
    try {
      return await work((key, value) => shares.get(key)?.resolve(value))
    } finally {
      for (const [key, shared] of shares) {
        shared.resolve(undefined)
        if (this.flights.get(key)?.done === shared.promise) this.flights.delete(key)
      }
    }
  }
}
