import { describe, expect, it } from 'vitest'
import { visitorHeader } from '../gate/visitor-header.ts'
import { GET } from '../src/app/api/health/route.ts'

describe('/api/health', () => {
  it("answers with the gate's visitor header and nothing else, so the 127.0.0.1 Next adds as X-Forwarded-For never counts", async () => {
    const named = GET(new Request('http://127.0.0.1:3162/api/health', { headers: { [visitorHeader]: '203.0.113.9' } }))
    const unnamed = GET(new Request('http://127.0.0.1:3162/api/health', { headers: { 'x-forwarded-for': '127.0.0.1' } }))

    expect(await named.json()).toEqual({ ok: true, visitorAddress: '203.0.113.9' })
    expect(await unnamed.json()).toEqual({ ok: true, visitorAddress: null })
  })

  it('answers uncached and sets no cookie', () => {
    const response = GET(new Request('http://127.0.0.1:3162/api/health'))

    expect([response.headers.get('cache-control'), response.headers.get('set-cookie')]).toEqual(['no-store', null])
  })
})
