import './setup-home.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { toTelegramMarkdown } from '../src/formatting.js'

test('percent-escapes in links and text arrive as written', () => {
  const url = 'https://example.com/o?redirect_uri=https%3A%2F%2Fx.y%2Fcb&q=%E4%B8%AD+%20'
  for (const markdown of [`[sign in](${url})`, url, `<${url}>`, `\`${url}\``]) {
    const out = toTelegramMarkdown(markdown)
    assert.ok(out.includes(url), out)
    assert.ok(!out.includes('%25'), out)
  }
  assert.ok(toTelegramMarkdown('50%25 done').includes('50%25'))
})
