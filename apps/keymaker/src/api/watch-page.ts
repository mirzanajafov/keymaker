import type { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import { type Change, formatTuple, type Revision } from '../store/tuples.ts'
import type { Watch } from '../watch/watch.ts'
import { parseWatch } from './requests.ts'

export interface WatchPage {
  changes: { revision: string; op: Change['op']; tuple: string }[]
  next: string
}

export async function watchPage(query: unknown, snapshots: Snapshots, watch: Watch): Promise<{ page: WatchPage; woken: boolean }> {
  const { after, waitMs } = parseWatch(query)
  const { changes, through, woken } = await watch.changesAfter(await snapshots.committed(after), waitMs)
  const zookie = (revision: Revision) => encodeZookie({ epoch: snapshots.epoch, revision })
  return {
    page: { changes: changes.map(({ revision, op, tuple }) => ({ revision: zookie(revision), op, tuple: formatTuple(tuple) })), next: zookie(through) },
    woken,
  }
}
