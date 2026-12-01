import { visitorHeader } from '../../../../gate/visitor-header.ts'

export const dynamic = 'force-dynamic'

export function GET(request: Request): Response {
  return Response.json({ ok: true, visitorAddress: request.headers.get(visitorHeader) }, { headers: { 'Cache-Control': 'no-store' } })
}
