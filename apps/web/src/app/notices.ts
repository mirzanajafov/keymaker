import { mostGroups, mostNestings, mostVersions } from '../server/caps.ts'
import type { Barred, Saved } from '../server/documents.ts'
import type { GroupChange } from '../server/groups.ts'
import { addressPlayRate, addressWriteRate, pageLoadRate, sessionPlayRate, sessionWriteRate } from '../server/rates.ts'
import type { SharingChange } from '../server/sharing.ts'

export type SandboxNotice = 'busy' | 'too-many-opens' | 'keymaker-unavailable'

export type WriteRefusal = 'too-many-writes' | 'too-many-writes-here'

export type SaveNotice = 'invalid' | Exclude<Saved, 'saved'> | 'keymaker-unavailable' | WriteRefusal

export interface SaveRefusal {
  notice: SaveNotice
  body: string
}

export type SharingNotice = Exclude<SharingChange, 'changed'> | 'keymaker-unavailable' | WriteRefusal

export type GroupNotice = Exclude<GroupChange, 'changed'> | 'keymaker-unavailable' | WriteRefusal

export interface GroupRefusal {
  notice: GroupNotice
  name: string
}

export type RaceNotice = Barred | 'keymaker-unavailable' | 'too-many-plays' | 'too-many-plays-here'

export const keymakerUnavailable = 'Keymaker is not answering right now. Try again in a moment.'

export const versionsFull = `This document has ${String(mostVersions)} versions, the most it can hold.`

export const groupsFull = `This sandbox has ${String(mostGroups)} groups, the most it can hold.`

export const nestingsFull = `This sandbox has ${String(mostNestings)} nestings of a group inside another, the most it can hold. Remove one first.`

export const tooManyPageLoads = `This session has loaded ${String(pageLoadRate.limit)} pages that ask keymaker in the last minute. Wait a moment and reload.`

export const writeNotices: Record<WriteRefusal, string> = {
  'too-many-writes': `This session has made ${String(sessionWriteRate.limit)} changes in the last minute. Wait a moment and try again.`,
  'too-many-writes-here': `This address has made ${String(addressWriteRate.limit)} changes in the last hour. Try again later.`,
}

export const playNotices: Record<'too-many-plays' | 'too-many-plays-here', string> = {
  'too-many-plays': `This session has played the race ${String(sessionPlayRate.limit)} times in the last minute. Wait a moment and play again.`,
  'too-many-plays-here': `This address has played the race ${String(addressPlayRate.limit)} times in the last hour. Try again later.`,
}

export const documentNotices: Record<Barred | 'keymaker-unavailable', string> = {
  unknown: 'This document is no longer in your sandbox, perhaps after a reset in another tab.',
  refused: 'The person you act as can no longer edit this document.',
  busy: 'Another change to this document is still running. Try again in a moment.',
  'keymaker-unavailable': keymakerUnavailable,
}
