import type { Snapshots } from '../check/snapshots.ts'
import { encodeZookie } from '../check/zookie.ts'
import type { Lookup } from '../lookup/lookup.ts'
import { lookupCursor, parseLookup } from './requests.ts'

export interface LookupPage {
  resourceIds: string[]
  lookedUpAt: string
  cursor: string | null
}

export async function lookupPage(body: unknown, snapshots: Snapshots, lookup: Lookup): Promise<LookupPage> {
  const { question, consistency, after, limit } = parseLookup(body)
  const held = await snapshots.hold(consistency)
  const found = await lookup.page(question, held.revision, after, limit).finally(held.release)
  const resourceIds = found.slice(0, limit)
  const lookedUpAt = encodeZookie({ epoch: snapshots.epoch, revision: held.revision })
  const last = resourceIds.at(-1)
  return { resourceIds, lookedUpAt, cursor: found.length > limit && last !== undefined ? lookupCursor(lookedUpAt, last, question) : null }
}
