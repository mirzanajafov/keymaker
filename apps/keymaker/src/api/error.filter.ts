import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common'
import { type ErrorCode, KeymakerError } from '../errors.ts'

const statusOf: Record<ErrorCode, number> = {
  invalid_argument: 400,
  schema_violation: 400,
  revision_from_future: 400,
  unauthenticated: 401,
  already_exists: 409,
  precondition_failed: 412,
  depth_exceeded: 422,
  deadline_exceeded: 504,
}

interface Reply {
  status(code: number): { send(body: { code: string; message: string }): void }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorFilter.name)

  catch(error: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<Reply>()
    if (error instanceof KeymakerError) {
      reply.status(statusOf[error.code]).send({ code: error.code, message: error.message })
    } else if (error instanceof HttpException) {
      const status = error.getStatus()
      reply.status(status).send({ code: status === 404 ? 'not_found' : 'invalid_argument', message: error.message })
    } else {
      this.logger.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
      reply.status(500).send({ code: 'internal', message: 'internal error' })
    }
  }
}
