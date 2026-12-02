import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PageNotFound } from '../src/app/page-not-found.tsx'
import type { Sandbox } from '../src/server/sandboxes.ts'

const sandbox: Sandbox = { id: 'k7f2q9', actingAs: 'bob', createdAt: new Date(), lastRequestAt: new Date(), writtenAt: 'AQAAAAEAAAAAAAABkg' }

const linksInMain = (markup: string): (string | undefined)[] => [...markup.slice(markup.indexOf('<main>')).matchAll(/href="([^"]+)"/g)].map((match) => match[1])

describe('the page for an address the app does not have', () => {
  it('keeps the bar for a visitor with a sandbox and leads back to Shared with me', () => {
    const markup = renderToStaticMarkup(createElement(PageNotFound, { sandbox }))

    expect(markup).toContain('<header class="bar">')
    expect(linksInMain(markup)).toEqual(['/shared'])
  })

  it('leads a visitor without a sandbox back to the front page, with no bar', () => {
    const markup = renderToStaticMarkup(createElement(PageNotFound, { sandbox: undefined }))

    expect(markup).not.toContain('<header')
    expect(linksInMain(markup)).toEqual(['/'])
  })
})
