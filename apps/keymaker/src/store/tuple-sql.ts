export const alive = 'deleted_rev = 9223372036854775807'

export function visibleAt(snapshotParam: string): string {
  return `created_rev <= ${snapshotParam} AND deleted_rev > ${snapshotParam}`
}
