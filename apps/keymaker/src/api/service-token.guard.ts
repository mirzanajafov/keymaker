import { createHash, timingSafeEqual } from 'node:crypto'
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common'
import { KeymakerError } from '../errors.ts'

export const SERVICE_TOKEN = Symbol('ServiceToken')

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest()
}

@Injectable()
export class ServiceTokenGuard implements CanActivate {
  private readonly expected: Buffer

  constructor(@Inject(SERVICE_TOKEN) serviceToken: string) {
    this.expected = digest(serviceToken)
  }

  canActivate(context: ExecutionContext): boolean {
    const { authorization } = context.switchToHttp().getRequest<{ headers: { authorization?: string } }>().headers
    const presented = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
    if (!timingSafeEqual(digest(presented), this.expected)) throw new KeymakerError('unauthenticated', 'a valid service token is required')
    return true
  }
}
