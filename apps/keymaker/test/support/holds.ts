import type { DelayPoint } from '../../src/planted/planted.ts'

export interface Hold {
  pause: (point: DelayPoint, detail: string) => Promise<boolean>
  reached: Promise<undefined>
  arm: () => void
  release: () => void
}

export function aHold(point: DelayPoint, detail?: string): Hold {
  let armed = false
  const reached = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  return {
    pause: async (at, atDetail) => {
      if (!armed || at !== point || (detail !== undefined && atDetail !== detail)) return false
      armed = false
      reached.resolve(undefined)
      await released.promise
      return true
    },
    reached: reached.promise,
    arm: () => {
      armed = true
    },
    release: () => {
      released.resolve(undefined)
    },
  }
}
