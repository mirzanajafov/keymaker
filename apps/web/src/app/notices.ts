import type { Barred, Saved } from '../server/documents.ts'
import type { GroupChange } from '../server/groups.ts'
import type { WriteRefusal } from '../server/limits.ts'
import type { Played } from '../server/race.ts'
import type { SharingChange } from '../server/sharing.ts'

export type SaveNotice = 'invalid' | Exclude<Saved, 'saved'> | 'keymaker-unavailable' | WriteRefusal

export interface SaveRefusal {
  notice: SaveNotice
  body: string
}

export type SharingNotice = Exclude<SharingChange, 'changed'> | 'keymaker-unavailable' | WriteRefusal

export type GroupNotice = Exclude<GroupChange, 'changed'> | 'keymaker-unavailable' | WriteRefusal

export type RaceNotice = Exclude<Saved, 'saved'> | 'keymaker-unavailable' | 'too-many-plays'

export type RaceState = { played: Played } | { notice: RaceNotice }

export const keymakerUnavailable = 'Keymaker is not answering right now. Try again in a moment.'

export const versionsFull = 'This document has 20 versions, the most it can hold.'

export const writeNotices: Record<WriteRefusal, string> = {
  'too-many-writes': 'This session has made 60 changes in the last minute. Wait a moment and try again.',
  'too-many-writes-here': 'This address has made 600 changes in the last hour. Try again later.',
}

export const documentNotices: Record<Barred | 'keymaker-unavailable', string> = {
  unknown: 'This document is no longer in your sandbox, perhaps after a reset in another tab.',
  refused: 'The person you act as can no longer edit this document.',
  busy: 'Another change to this document is still running. Try again in a moment.',
  'keymaker-unavailable': keymakerUnavailable,
}
