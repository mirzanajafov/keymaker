import type { Consistency, HeldSnapshot, Snapshots } from '../../src/check/snapshots.ts'

export async function aSnapshot(snapshots: Snapshots, consistency: Consistency): Promise<Pick<HeldSnapshot, 'revision' | 'chosenBy'>> {
  const { revision, chosenBy, release } = await snapshots.hold(consistency)
  release()
  return { revision, chosenBy }
}
