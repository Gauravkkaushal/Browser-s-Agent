import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCE = fs.readFileSync(path.resolve(__dirname, '../../public/agent-content.js'), 'utf8')
const block = SOURCE.slice(SOURCE.indexOf('const UI_VOCABULARY'), SOURCE.indexOf('// Words the operator used'))

/** Load looksLikeUiChrome against a fake page at `host` with optional meta tags. */
function onPage(host: string, meta: Record<string, string> = {}) {
  const document = { querySelector: (sel: string) => (meta[sel] ? { getAttribute: () => meta[sel] } : null) }
  return new Function('location', 'document', `${block}; return looksLikeUiChrome`)(
    { hostname: host },
    document,
  ) as (match: string) => boolean
}

describe('the site name counts as interface, read from the page itself', () => {
  it('treats host labels as interface words', () => {
    const ui = onPage('web.whatsapp.com')
    expect(ui('WhatsApp Business')).toBe(true)
    expect(ui('Priya Sharma')).toBe(false)
  })

  it('reads the application-name meta tag', () => {
    const ui = onPage('mail.example.com', { 'meta[name="application-name"]': 'Gmail' })
    expect(ui('Gmail Team')).toBe(true)
    expect(ui('Rahul Verma')).toBe(false)
  })

  it('ignores generic host parts like www and com', () => {
    const ui = onPage('www.example.com')
    expect(ui('Com Www')).toBe(false)
  })
})
