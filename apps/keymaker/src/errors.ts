export type ErrorCode =
  | 'invalid_argument'
  | 'schema_violation'
  | 'revision_from_future'
  | 'revision_expired'
  | 'unauthenticated'
  | 'not_found'
  | 'already_exists'
  | 'precondition_failed'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'depth_exceeded'
  | 'too_many_candidates'
  | 'internal'
  | 'unavailable'
  | 'deadline_exceeded'

export class KeymakerError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'KeymakerError'
  }
}
