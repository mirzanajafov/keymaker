import { isIP } from 'node:net'

export function visitorAddress(headers: Headers): string | undefined {
  const entry = headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return entry !== undefined && isIP(entry) !== 0 ? entry : undefined
}
