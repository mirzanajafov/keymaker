export type PlantedBug = 'sequence-revision' | 'quantize-ignores-zookie' | 'cache-no-revision' | 'read-cache-no-revision' | 'cut-cached'

export type DelayPoint = 'write-after-revision'

export interface Planted {
  bugs: ReadonlySet<PlantedBug>
  pause(point: DelayPoint): Promise<void>
}

export const nothingPlanted: Planted = { bugs: new Set(), pause: () => Promise.resolve() }

export const PLANTED = Symbol('Planted')
