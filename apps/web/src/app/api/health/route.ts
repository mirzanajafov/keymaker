import { visitorAddress } from '../../../server/visitor-address.ts'

export const dynamic = 'force-dynamic'

export function GET(request: Request): Response {
  return Response.json({ ok: true, visitorAddress: visitorAddress(request.headers) ?? null }, { headers: { 'Cache-Control': 'no-store' } })
}
