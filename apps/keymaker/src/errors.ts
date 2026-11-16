export type ErrorCode = 'invalid_argument' | 'already_exists' | 'precondition_failed' | 'revision_from_future' | 'depth_exceeded' | 'deadline_exceeded'

export class KeymakerError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'KeymakerError'
  }
}
