import type { Barred } from '../server/documents.ts'

export const keymakerUnavailable = 'Keymaker is not answering right now. Try again in a moment.'

export const documentNotices: Record<Barred | 'keymaker-unavailable', string> = {
  unknown: 'This document is no longer in your sandbox, perhaps after a reset in another tab.',
  refused: 'The person you act as can no longer edit this document.',
  busy: 'Another change to this document is still running. Try again in a moment.',
  'keymaker-unavailable': keymakerUnavailable,
}
