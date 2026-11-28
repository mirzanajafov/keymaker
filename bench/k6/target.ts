import type { Target } from './client.ts'
import { setting } from './measured.ts'
import { keymaker } from './service.ts'
import { spiceDbGrpc, spiceDbHttp } from './spicedb.ts'

const targets = new Map<string, () => Target>([
  ['keymaker', keymaker],
  ['spicedb-grpc', spiceDbGrpc],
  ['spicedb-http', spiceDbHttp],
])

export function targetFromSettings(): Target {
  const asked = setting('TARGET')
  const target = targets.get(asked)
  if (target === undefined) throw new Error(`TARGET must be one of ${[...targets.keys()].join(', ')}, got "${asked}"`)
  return target()
}
