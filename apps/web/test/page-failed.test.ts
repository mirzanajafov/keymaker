import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PageFailed } from '../src/app/page-failed.tsx'

describe('the page for a load that failed', () => {
  it('says keymaker or the database may not be answering, and offers a retry and the way to the front page', () => {
    const markup = renderToStaticMarkup(createElement(PageFailed, { retry: () => undefined }))

    expect(markup).toContain('Keymaker or the database may not be answering.')
    expect(markup).toContain('<button type="button">Try again</button>')
    expect([...markup.matchAll(/href="([^"]+)"/g)].map((match) => match[1])).toEqual(['/'])
  })
})
