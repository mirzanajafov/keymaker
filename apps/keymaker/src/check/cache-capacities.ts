export interface CacheCapacities {
  answers: number
  sharedReads: number
}

export const defaultCacheCapacities: CacheCapacities = { answers: 100_000, sharedReads: 200_000 }
