import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/** Regressions in what may leave the page, run against the shipped source. */
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '../../public', f), 'utf8')
const content = read('agent-content.js')
const bg = read('agent-background.js')

const slice = (src: string, from: string, to: string) => {
  const start = src.indexOf(from)
  const end = src.indexOf(to, start)
  if (start < 0 || end < 0) throw new Error(`could not find ${from}`)
  return src.slice(start, end)
}

describe('addresses leaving the page', () => {
  const safeUrl = new Function('surrogate',
    `${slice(content, 'const URL_EMAIL', 'function surrogate(')}; return safeUrl`)(() => '[X]') as (u: string) => string

  it('drops who a mailto: or tel: link points at', () => {
    expect(safeUrl('mailto:rahul@example.com')).toBe('mailto:[REDACTED]')
    expect(safeUrl('tel:+919876543210')).toBe('tel:[REDACTED]')
  })

  it('hides an email in a query string, plain or encoded, and keeps the rest', () => {
    expect(safeUrl('https://a.com/x?u=rahul@example.com&p=1234567890')).toBe('https://a.com/x?u=[X]&p=1234567890')
    expect(safeUrl('/x?u=rahul%40example.com')).toBe('/x?u=[X]')
  })
})

describe('protected fields', () => {
  const line = content.match(/const PROTECTED_FIELD_REGEX = (\/.+\/i)/)![1]
  const re = new RegExp(line.slice(1, -2), 'i')

  it.each(['otp', 'otp_code', 'login-otp', 'one-time-code', 'cc-number', 'cc-csc', 'password'])('covers %s', (name) => {
    expect(re.test(name)).toBe(true)
  })
  it.each(['laptop', 'hotpink', 'search', 'message'])('leaves %s alone', (name) => {
    expect(re.test(name)).toBe(false)
  })
})

describe('dismissing an overlay skips the policy gate, so it may only back out', () => {
  const line = content.match(/const DISMISS_NAME_REGEX = (\/.+\/i)/)![1]
  const re = new RegExp(line.slice(1, -2), 'i')

  it.each(['Close', 'Not now', 'Reject all'])('clicks %s', (name) => expect(re.test(name)).toBe(true))
  it.each(['OK', 'Continue', 'I agree', 'Accept all', 'Allow all'])('never clicks %s', (name) => expect(re.test(name)).toBe(false))
})

describe('a screenshot is only taken of the tab its masks were measured on', () => {
  const capture = (shown: number) => {
    const chrome = { tabs: {
      get: async (id: number) => ({ id, windowId: 1 }),
      query: async () => [{ id: shown }],
      captureVisibleTab: async () => { throw new Error('captured') },
    } }
    return new Function('chrome', `${slice(bg, 'async function notShowing(', 'async function scanImageForPii(')}
      ${slice(bg, 'async function captureRedacted(', '// ----')}; return captureRedacted(7, [], null)`)(chrome)
  }

  it('refuses when another tab is showing', async () => {
    expect((await capture(8)).error).toContain('tab not visible')
  })
  it('captures when it is the one showing', async () => {
    expect((await capture(7)).error).toContain('captured')
  })
})
