import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TupleText } from '../src/app/tuple-text.tsx'

const shown = (text: string): string => renderToStaticMarkup(createElement(TupleText, { text }))

describe('a tuple as the pages show it', () => {
  it('may break after each colon, hash and at sign, and nowhere inside a name', () => {
    expect(shown('document:budget#banned@group:contractors#member')).toBe(
      '<code>document:<wbr/>budget#<wbr/>banned@<wbr/>group:<wbr/>contractors#<wbr/>member</code>',
    )
    expect(shown('group:{contractors, eng}#member')).toBe('<code>group:<wbr/>{contractors, eng}#<wbr/>member</code>')
  })
})
