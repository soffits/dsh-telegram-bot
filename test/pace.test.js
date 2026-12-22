import './setup-home.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPacer } from '../src/pace.js'

function clock() {
  let at = 0
  const pacer = createPacer({ now: () => at, sleep: async (ms) => { at += ms } })
  return { pacer, now: () => at }
}

test('after a short burst a chat gets one call a second', async () => {
  const { pacer, now } = clock()
  for (let i = 0; i < 70; i += 1) await pacer.pace(1, 'editMessageText')
  assert.ok(now() >= 59_000 && now() <= 61_000, `took ${now()} ms`)
  assert.equal(pacer.recent(1).editMessageText, 70)
  await pacer.pace(2, 'sendMessage')
  assert.ok(now() <= 61_000, 'another chat is not held up')
})

test('"typing" leaves the last call for a message, and a refusal slows the chat', async () => {
  const { pacer, now } = clock()
  for (let i = 0; i < 9; i += 1) await pacer.pace(1, 'editMessageText')
  assert.equal(pacer.hasRoom(1), false)
  pacer.slow(1, 30)
  const before = now()
  await pacer.pace(1, 'sendMessage')
  assert.equal(now() - before, 5000)
  for (let i = 0; i < 12; i += 1) pacer.succeeded(1)
  const recovered = now()
  await pacer.pace(1, 'sendMessage')
  await pacer.pace(1, 'sendMessage')
  assert.ok(now() - recovered <= 2000, 'back to one a second, never faster')
})
