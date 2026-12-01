import { describe, expect, it } from 'vitest'
import { visitorHeader } from '../gate/admission.ts'
import { GET } from '../src/app/api/health/route.ts'
import { visitorAddress } from '../src/server/visitor-address.ts'

describe("the visitor's address", () => {
  it("is the gate's header and nothing else, so the 127.0.0.1 Next adds as X-Forwarded-For never counts", () => {
    expect(visitorAddress(new Headers({ [visitorHeader]: '203.0.113.9' }))).toBe('203.0.113.9')
    expect(visitorAddress(new Headers({ 'x-forwarded-for': '127.0.0.1' }))).toBeUndefined()
    expect(visitorAddress(new Headers())).toBeUndefined()
  })

  it('is what /api/health answers with, uncached', async () => {
    const named = GET(new Request('http://127.0.0.1:3162/api/health', { headers: { [visitorHeader]: '203.0.113.9' } }))
    const unnamed = GET(new Request('http://127.0.0.1:3162/api/health', { headers: { 'x-forwarded-for': '127.0.0.1' } }))

    expect(await named.json()).toEqual({ ok: true, visitorAddress: '203.0.113.9' })
    expect(await unnamed.json()).toEqual({ ok: true, visitorAddress: null })
    expect([named.headers.get('cache-control'), named.headers.get('set-cookie')]).toEqual(['no-store', null])
  })
})
