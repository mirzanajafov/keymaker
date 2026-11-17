export type PlantedBug =
  | 'sequence-revision'
  | 'quantize-ignores-zookie'
  | 'cache-no-revision'
  | 'read-cache-no-revision'
  | 'cut-cached'
  | 'dedup-across-revisions'
  | 'dedup-any-check'
  | 'cut-shared'
  | 'stale-index'
  | 'index-delete-shortcut'
  | 'gc-early'
  | 'gc-past-index'
  | 'expand-reuses-cut'
  | 'lookup-unchecked'
  | 'lookup-skips-usersets'
  | 'watch-head-read-late'

export type DelayPoint =
  | 'write-after-revision'
  | 'between-snapshot-and-evaluation'
  | 'between-miss-and-fill'
  | 'before-index-apply'
  | 'before-change-read'
  | 'between-change-rows-and-head'

export interface Planted {
  bugs: ReadonlySet<PlantedBug>
  pause?: (point: DelayPoint, detail: string) => Promise<void>
}

export const nothingPlanted: Planted = { bugs: new Set() }

export const PLANTED = Symbol('Planted')
