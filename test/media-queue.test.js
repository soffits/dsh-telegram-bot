import './setup-home.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { start, wait } from './fakes.js'

/** Resolve when a condition holds, or fail after the timeout. */
async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await wait(10)
  }
}

test('a presented image upload does not hold up the final answer', async () => {
  let started = 0
  let finished = 0
  const run = await start({}, {}, ({ telegram }) => {
    const fake = telegram.fake
    telegram.fake = (options, callback) => {
      const method = String(options.path).split('/').pop()
      const request = fake(options, callback)
      if (method !== 'sendPhoto') return request
      const end = request.end
      request.end = (value = '') => {
        started += 1
        setTimeout(() => {
          end.call(request, value)
          finished += 1
        }, 2000)
      }
      return request
    }
  })
  const dir = await mkdtemp(join(tmpdir(), 'media-queue-'))
  const png = join(dir, 'camel.png')
  await writeFile(png, Buffer.from('png-bytes'))
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(250)
    const agent = run.host.live.get('session-1')
    agent.whenIdle = () => new Promise(() => {})
    run.telegram.push({ message_thread_id: 7001, text: 'long task' })
    await wait(120)
    agent.status = 'running'
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 2 } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'deliverables/presented', data: { turn: 2, callId: 'c1', files: [{ path: png }] } })
    await until(() => started > 0)
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'final answer' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await until(() => run.telegram.calls.some((call) => call.method === 'editMessageText' && String(call.body.text ?? '').trim() === 'final answer'), 1500)
    assert.equal(finished, 0, 'the final answer was sent while the image was still uploading')
    await until(() => finished > 0, 4000)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
