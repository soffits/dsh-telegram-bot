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

/** Hold every photo upload until `release()`, or refuse the held ones as Telegram does. */
function heldUploads() {
  const held = []
  const uploads = {
    started: 0,
    release() { for (const upload of held.splice(0)) upload.finish() },
    refuse(description) { for (const upload of held.splice(0)) upload.request.emit('error', Object.assign(new Error(description), { telegram: true })) },
    prepare({ telegram }) {
      const fake = telegram.fake
      telegram.fake = (options, callback) => {
        const request = fake(options, callback)
        if (String(options.path).split('/').pop() !== 'sendPhoto') return request
        const end = request.end
        request.end = (value = '') => {
          uploads.started += 1
          held.push({ request, finish: () => end.call(request, value) })
        }
        return request
      }
    },
  }
  return uploads
}

/** One picture in a fresh folder. */
async function picture() {
  const dir = await mkdtemp(join(tmpdir(), 'media-queue-'))
  const png = join(dir, 'camel.png')
  await writeFile(png, Buffer.from('png-bytes'))
  return { dir, png }
}

/** Open topic 7001 on session-1. */
async function openTopic(run) {
  run.telegram.push({ message_thread_id: 1, text: 'hello' })
  await wait(250)
}

/** Start one Telegram turn in topic 7001. */
async function startTurn(run, sessionId, turn) {
  const agent = run.host.live.get(sessionId)
  agent.whenIdle = () => new Promise(() => {})
  run.telegram.push({ message_thread_id: 7001, text: `task ${turn}` })
  await until(() => agent.received.at(-1)?.content.some((block) => block.text === `task ${turn}`))
  await wait(50)
  agent.status = 'running'
  const emit = (type, data) => agent.emit('session/event', { id: sessionId }, { type, data: { turn, ...data } })
  emit('turn/start')
  return {
    present: (path) => emit('deliverables/presented', { callId: `c${turn}`, files: [{ path }] }),
    answer: (text) => {
      agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
      agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } })
      emit('assistant/message', { step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
    },
    end: () => {
      agent.status = 'idle'
      emit('turn/end', { reason: { kind: 'completed' } })
    },
  }
}

const photos = (run) => run.telegram.calls.filter((call) => call.method === 'sendPhoto').length
const shown = (run, text) => run.telegram.calls.filter((call) => String(call.body?.text ?? '').includes(text)).length

test('a presented image upload does not hold up the final answer', async () => {
  const uploads = heldUploads()
  const run = await start({}, {}, uploads.prepare)
  const { dir, png } = await picture()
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
    await until(() => uploads.started > 0)
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'final answer' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await until(() => run.telegram.calls.some((call) => call.method === 'editMessageText' && String(call.body.text ?? '').trim() === 'final answer'), 1500)
    assert.equal(photos(run), 0, 'the final answer was sent while the image was still uploading')
    uploads.release()
    await until(() => photos(run) === 1)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a queued prompt starts while the previous reply image uploads, and a refused upload is reported without stopping the next', async () => {
  const uploads = heldUploads()
  const run = await start({ busyMessages: 'queue' }, {}, uploads.prepare)
  const { dir, png } = await picture()
  try {
    await openTopic(run)
    const agent = run.host.live.get('session-1')
    const first = await startTurn(run, 'session-1', 2)
    run.telegram.push({ message_thread_id: 7001, text: 'queued prompt' })
    await until(() => shown(run, 'Accepted into the session queue') === 1)
    const second = join(dir, 'llama.png')
    await writeFile(second, Buffer.from('png-bytes'))
    first.answer(`look ![camel](${png}) ![llama](${second})`)
    first.end()
    await until(() => uploads.started === 1)
    await until(() => agent.received.at(-1).content.some((block) => block.text === 'queued prompt'))
    assert.equal(photos(run), 0, 'the next prompt ran while the image was still uploading')
    uploads.refuse('Bad Request: IMAGE_PROCESS_FAILED')
    await until(() => uploads.started === 2)
    uploads.release()
    await until(() => photos(run) === 1 && shown(run, 'Could not send') === 1)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a turn that only presents a file posts no "Done" while the file uploads', async () => {
  const uploads = heldUploads()
  const run = await start({}, {}, uploads.prepare)
  const { dir, png } = await picture()
  try {
    await openTopic(run)
    const before = shown(run, 'Done')
    const turn = await startTurn(run, 'session-1', 2)
    turn.present(png)
    await until(() => uploads.started === 1)
    turn.end()
    await wait(200)
    assert.equal(shown(run, 'Done'), before)
    uploads.release()
    await until(() => photos(run) === 1)
    // The late upload of turn 2 does not stand in for an answer in turn 3.
    const next = await startTurn(run, 'session-1', 3)
    next.end()
    await until(() => shown(run, 'Done') === before + 1)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a new session in a topic starts its own turn records', async () => {
  const run = await start()
  const { dir, png } = await picture()
  try {
    await openTopic(run)
    for (const turn of [2, 9]) {
      const old = await startTurn(run, 'session-1', turn)
      old.present(png)
      await until(() => photos(run) === (turn === 2 ? 1 : 2))
      old.end()
      await wait(100)
    }
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await until(() => run.host.live.has('session-2'))
    await wait(150)
    const fresh = await startTurn(run, 'session-2', 2)
    const before = shown(run, 'Done')
    fresh.present(png)
    await until(() => photos(run) === 3)
    fresh.end()
    await wait(200)
    assert.equal(shown(run, 'Done'), before)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a slow download in one topic does not hold up another topic', async () => {
  const held = []
  const run = await start({}, {}, ({ telegram }) => {
    const fake = telegram.fake
    telegram.fake = (options, callback) => {
      const request = fake(options, callback)
      if (!String(options.path).startsWith('/file/')) return request
      const end = request.end
      request.end = (value = '') => held.push(() => end.call(request, value))
      return request
    }
  })
  try {
    await openTopic(run)
    const before = run.telegram.calls.length
    run.telegram.push({ message_thread_id: 7001, document: { file_id: 'big', file_unique_id: 'U-BIG', file_name: 'big.bin' } })
    await until(() => held.length === 1)
    run.telegram.push({ message_thread_id: 8001, text: '/ping' })
    await until(() => run.telegram.calls.slice(before).some((call) => call.body?.text === 'pong'))
    const state = await run.readState()
    assert.equal(Object.values(state.updateLedger).filter((entry) => entry.message?.document !== undefined).length, 1)
    for (const release of held.splice(0)) release()
    await wait(100)
    assert.ok(Object.values((await run.readState()).updateLedger).every((entry) => entry === 'done'))
  } finally {
    run.stop()
  }
})
