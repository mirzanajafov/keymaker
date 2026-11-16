import { KeymakerError } from '../errors.ts'
import type { Revision } from '../store/tuples.ts'

export interface Zookie {
  epoch: number
  revision: Revision
}

const version = 1
const length = 13

export function encodeZookie({ epoch, revision }: Zookie): string {
  const bytes = Buffer.alloc(length)
  bytes.writeUInt8(version, 0)
  bytes.writeUInt32BE(epoch, 1)
  bytes.writeBigUInt64BE(revision, 5)
  return bytes.toString('base64url')
}

export function decodeZookie(text: string): Zookie {
  const bytes = Buffer.from(text, 'base64url')
  if (bytes.length !== length || bytes.readUInt8(0) !== version || bytes.toString('base64url') !== text) {
    throw new KeymakerError('invalid_argument', `'${text}' is not a zookie`)
  }
  return { epoch: bytes.readUInt32BE(1), revision: bytes.readBigUInt64BE(5) }
}
