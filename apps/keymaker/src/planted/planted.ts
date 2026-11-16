export type PlantedBug = 'sequence-revision'

export type DelayPoint = 'write-after-revision'

export interface Planted {
  bugs: ReadonlySet<PlantedBug>
  pause(point: DelayPoint): Promise<void>
}

export const nothingPlanted: Planted = { bugs: new Set(), pause: () => Promise.resolve() }

export const PLANTED = Symbol('Planted')
