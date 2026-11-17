import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common'
import { type ErrorCode, KeymakerError } from '../errors.ts'

const statusOf: Record<ErrorCode, number> = {
  invalid_argument: 400,
  schema_violation: 400,
  revision_from_future: 400,
  unauthenticated: 401,
  not_found: 404,
  already_exists: 409,
  revision_expired: 410,
  precondition_failed: 412,
  payload_too_large: 413,
  unsupported_media_type: 415,
  depth_exceeded: 422,
  too_many_candidates: 422,
  internal: 500,
  unavailable: 503,
  deadline_exceeded: 504,
}

const codeOfHttpStatus = new Map<number, ErrorCode>([
  [400, 'invalid_argument'],
  [401, 'unauthenticated'],
  [404, 'not_found'],
  [413, 'payload_too_large'],
  [415, 'unsupported_media_type'],
])

interface Reply {
  status(code: number): { send(body: { code: ErrorCode; message: string }): void }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorFilter.name)

  catch(error: unknown, host: ArgumentsHost): void {
    const { code, message } = this.designed(error)
    host.switchToHttp().getResponse<Reply>().status(statusOf[code]).send({ code, message })
  }

  private designed(error: unknown): { code: ErrorCode; message: string } {
    if (error instanceof KeymakerError) return { code: error.code, message: error.message }
    const code = error instanceof HttpException ? codeOfHttpStatus.get(error.getStatus()) : undefined
    if (error instanceof HttpException && code !== undefined) return { code, message: error.message }
    this.logger.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
    return { code: 'internal', message: 'internal error' }
  }
}
