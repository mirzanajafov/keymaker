import { decodeZookie } from '@keymaker/zookie'
import type pg from 'pg'

export async function noteWrite(pool: pg.Pool, sandbox: string, writtenAt: string): Promise<void> {
  const { epoch, revision } = decodeZookie(writtenAt)
  await pool.query(
    `UPDATE demo.sandboxes SET written_at = $2, written_epoch = $3, written_revision = $4
      WHERE id = $1 AND (written_epoch IS NULL OR (written_epoch, written_revision) < ($3, $4))`,
    [sandbox, writtenAt, epoch, String(revision)],
  )
}

export function fresher(one: string, other: string): string {
  const [first, second] = [decodeZookie(one), decodeZookie(other)]
  const ahead = first.epoch === second.epoch ? first.revision >= second.revision : first.epoch > second.epoch
  return ahead ? one : other
}
